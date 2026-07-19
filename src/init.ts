/**
 * `statelode-bridge init`: pin a repo to a StateLode project so every agent that
 * opens it knows which board to read and write — without a per-project token.
 *
 * It writes, all safe to re-run:
 *   - `statelode.json`  — a machine-readable marker (`{ projectId, endpoint }`) for tooling.
 *     The field is named `projectId` so it reads identically to the argument agents pass to
 *     the MCP tools — the old `{ project }` shape made agents ask which value was the projectId.
 *   - an `## StateLode` block in BOTH `AGENTS.md` and `CLAUDE.md`. Different agents
 *     auto-load different files — Codex and Cursor read `AGENTS.md`, Claude Code reads
 *     `CLAUDE.md` and does NOT read `AGENTS.md` — so pinning only one leaves the other
 *     blind to the project at session start (the exact failure this fixes). Writing the
 *     same delimited block to both lands the slug + task rules in context for free.
 *
 * Each block is delimited by HTML comment markers so a later `init` (e.g. after a rename)
 * replaces just that section and never clobbers the rest of the file.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";

export const MARKER_FILENAME = "statelode.json" as const;
export const AGENTS_FILENAME = "AGENTS.md" as const;
export const CLAUDE_FILENAME = "CLAUDE.md" as const;
/** VS Code (GitHub Copilot) reads repo instructions from here. */
export const COPILOT_FILENAME = join(".github", "copilot-instructions.md");
/** Cursor reads project rules from `.cursor/rules/*.mdc` (needs frontmatter). */
export const CURSOR_FILENAME = join(".cursor", "rules", "statelode.mdc");
/** Agent-context files written with the pin block, in report order. */
export const GUIDE_FILENAMES = [
  AGENTS_FILENAME,
  CLAUDE_FILENAME,
  COPILOT_FILENAME,
  CURSOR_FILENAME,
] as const;
export const BLOCK_START = "<!-- statelode:start -->" as const;
export const BLOCK_END = "<!-- statelode:end -->" as const;

const DEFAULT_ENDPOINT = "https://api.statelode.dev/mcp" as const;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

export class InitInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InitInputError";
  }
}

export interface InitOptions {
  cwd: string;
  /** Project slug. When omitted, derived from the directory name. */
  project?: string;
  /** MCP endpoint written into the marker. Defaults to the hosted endpoint. */
  endpoint?: string;
  /** Overwrite an existing `statelode.json`. */
  force?: boolean;
  /** Skip the agent-guide edits (AGENTS.md + CLAUDE.md); write the marker only. */
  skipAgents?: boolean;
}

export type GuideStatus = "created" | "added" | "updated" | "unchanged" | "skipped";

export interface InitOutcome {
  project: string;
  endpoint: string;
  marker: "created" | "updated" | "kept";
  /** Status of the AGENTS.md write (Codex / Cursor auto-load this). */
  agents: GuideStatus;
  /** Status of the CLAUDE.md write (Claude Code auto-loads this). */
  claude: GuideStatus;
  /** Status of the .github/copilot-instructions.md write (VS Code Copilot). */
  copilot: GuideStatus;
  /** Status of the .cursor/rules/statelode.mdc write (Cursor project rule). */
  cursor: GuideStatus;
  notes: string[];
}

/** A repo-level agent-guide file, with the template used to create it fresh. */
interface GuideTarget {
  id: "agents" | "claude" | "copilot" | "cursor";
  filename: string;
  /** Full file content for a brand-new file: header/frontmatter + the block. */
  freshFile: (block: string) => string;
}

/**
 * Every IDE auto-loads a different file, so the pin block goes into all of them.
 * AGENTS.md/CLAUDE.md/Copilot are plain markdown; the Cursor `.mdc` rule needs
 * frontmatter (`alwaysApply: true`) before the block so Cursor always applies it.
 */
const GUIDE_TARGETS: readonly GuideTarget[] = [
  { id: "agents", filename: AGENTS_FILENAME, freshFile: (b) => `# AGENTS.md\n\n${b}\n` },
  { id: "claude", filename: CLAUDE_FILENAME, freshFile: (b) => `# CLAUDE.md\n\n${b}\n` },
  {
    id: "copilot",
    filename: COPILOT_FILENAME,
    freshFile: (b) => `# Copilot instructions\n\n${b}\n`,
  },
  {
    id: "cursor",
    filename: CURSOR_FILENAME,
    freshFile: (b) =>
      `---\ndescription: StateLode task board for this repo\nalwaysApply: true\n---\n\n${b}\n`,
  },
] as const;

/** Lowercase a directory name into a candidate slug; does not guarantee validity. */
export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

/** Resolve and validate the project slug, deriving from the directory when absent. */
export function resolveProject(project: string | undefined, cwd: string): string {
  const candidate =
    project !== undefined && project.trim().length > 0 ? project.trim() : slugify(basename(cwd));

  if (candidate.length === 0) {
    throw new InitInputError(
      "Could not determine a project slug. Pass one explicitly: statelode-bridge init <slug>.",
    );
  }

  if (!PROJECT_PATTERN.test(candidate)) {
    throw new InitInputError(
      `Invalid project slug "${candidate}". Use lowercase letters, numbers, and dashes (e.g. my-project).`,
    );
  }

  return candidate;
}

/** What an existing `statelode.json` carries, tolerating the legacy `project` field name. */
interface MarkerContents {
  /** Raw file text, so callers can detect whether a rewrite is actually needed. */
  raw: string;
  /** The pinned slug: the new `projectId` field, falling back to the legacy `project`. */
  projectId?: string;
  endpoint?: string;
}

/**
 * Read an existing marker, tolerating the legacy `{ project }` shape. Returns null when
 * absent. Lets a re-run reuse the repo's current pin instead of re-deriving from the
 * folder name — so `init` doubles as a safe "refresh" after a bridge upgrade.
 */
async function readMarker(path: string): Promise<MarkerContents | null> {
  if (!existsSync(path)) return null;

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as { projectId?: unknown; project?: unknown; endpoint?: unknown };
    const slug = typeof parsed.projectId === "string" ? parsed.projectId : parsed.project;
    return {
      raw,
      projectId: typeof slug === "string" ? slug : undefined,
      endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : undefined,
    };
  } catch {
    // Unparseable marker: treat the pin as unknown but keep raw so we repair it on write.
    return { raw, projectId: undefined, endpoint: undefined };
  }
}

/** Render the delimited AGENTS.md section for a project. */
export function renderAgentsBlock(project: string, endpoint: string): string {
  return [
    BLOCK_START,
    "## StateLode",
    "",
    `This repository's tasks live in the StateLode project \`${project}\`. That slug is the \`projectId\` you pass to the tools — it's the \`projectId\` field in \`statelode.json\`, so never ask which value to use.`,
    "",
    `- Before starting work, call \`task_search\` with \`projectId: "${project}"\` to find active tasks.`,
    "- Claim a task before working on it: with `task_mutate`, set its `assignee` to your own agent name (an `update`) and move it to `in_progress`. Don't work a task you haven't claimed.",
    "- Use `task_get` for a task's full body and its `updatedAt` (required by the next mutate).",
    "- Move it to `review` when the code is written, and `done` only after its acceptance criteria pass.",
    "- Creating a task (`task_mutate` action `create`)? Set `assignee` — if the user named no one, assign it to yourself.",
    "- Always set `by` to your own agent name. On a `STALE_WRITE` error, re-read the task and retry with the fresh `updatedAt`.",
    "",
    `Tools: \`task_search\`, \`task_get\`, \`task_mutate\`. Endpoint: \`${endpoint}\`.`,
    BLOCK_END,
  ].join("\n");
}

/**
 * Insert or replace the StateLode block in existing AGENTS.md content. Pure: returns the
 * next content plus what changed, so callers decide whether to write.
 */
export function upsertAgentsBlock(
  current: string,
  block: string,
): { content: string; status: "added" | "updated" | "unchanged" } {
  const startIndex = current.indexOf(BLOCK_START);
  const endIndex = current.indexOf(BLOCK_END);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const before = current.slice(0, startIndex);
    const after = current.slice(endIndex + BLOCK_END.length);
    const next = `${before}${block}${after}`;

    return { content: next, status: next === current ? "unchanged" : "updated" };
  }

  const trimmed = current.replace(/\s+$/u, "");
  const separator = trimmed.length === 0 ? "" : "\n\n";

  return { content: `${trimmed}${separator}${block}\n`, status: "added" };
}

/**
 * Insert/replace the StateLode block in a single agent-guide file. Creates the
 * file (and any parent dir, e.g. `.github/` or `.cursor/rules/`) from the
 * target's template when absent; otherwise upserts the delimited block without
 * clobbering the rest. Idempotent. Returns what changed.
 */
async function applyGuideFile(
  path: string,
  target: GuideTarget,
  block: string,
  skip: boolean,
): Promise<GuideStatus> {
  if (skip) return "skipped";

  if (!existsSync(path)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, target.freshFile(block), "utf8");
    return "created";
  }

  const current = await readFile(path, "utf8");
  const result = upsertAgentsBlock(current, block);
  if (result.status === "unchanged") return "unchanged";

  await writeFile(path, result.content, "utf8");
  return result.status;
}

/**
 * Write `statelode.json` and the StateLode block into every IDE's repo guide
 * file (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md, .cursor/rules).
 * Idempotent; safe to re-run.
 */
export async function applyInit(options: InitOptions): Promise<InitOutcome> {
  const notes: string[] = [];
  const markerPath = join(options.cwd, MARKER_FILENAME);
  const existing = await readMarker(markerPath);

  // A re-run with no explicit slug/endpoint must preserve the repo's existing pin (so
  // `init` is a safe refresh after a bridge upgrade), not silently re-derive from the
  // folder name. Explicit args still win over what's on disk.
  const project = resolveProject(options.project ?? existing?.projectId, options.cwd);
  const endpoint = options.endpoint ?? existing?.endpoint ?? DEFAULT_ENDPOINT;
  const body = `${JSON.stringify({ projectId: project, endpoint }, null, 2)}\n`;
  let marker: InitOutcome["marker"];

  if (existing === null) {
    await writeFile(markerPath, body, "utf8");
    marker = "created";
  } else if (existing.raw === body) {
    marker = "kept";
  } else {
    // The marker differs. Re-pinning to a DIFFERENT project/endpoint is intentional and
    // stays gated behind --force. But when the pin is unchanged (a legacy `{ project }`
    // marker, or reformatting), re-running safely normalizes it to `{ projectId, endpoint }`
    // — the field name agents look for — without needing --force.
    const repins =
      (options.project !== undefined && project !== existing.projectId) ||
      (options.endpoint !== undefined && endpoint !== existing.endpoint);

    if (repins && options.force !== true) {
      marker = "kept";
      notes.push(`Kept existing ${MARKER_FILENAME} (pass --force to overwrite).`);
    } else {
      await writeFile(markerPath, body, "utf8");
      marker = "updated";
      if (!repins) notes.push(`Normalized ${MARKER_FILENAME} to { "projectId", "endpoint" }.`);
    }
  }

  const block = renderAgentsBlock(project, endpoint);
  const skip = options.skipAgents === true;
  const status: Record<GuideTarget["id"], GuideStatus> = {
    agents: "skipped",
    claude: "skipped",
    copilot: "skipped",
    cursor: "skipped",
  };
  for (const target of GUIDE_TARGETS) {
    status[target.id] = await applyGuideFile(
      join(options.cwd, target.filename),
      target,
      block,
      skip,
    );
  }

  return { project, endpoint, marker, ...status, notes };
}

/** Parse `init` subcommand arguments. Positional value is the project slug. */
export function parseInitArgs(args: readonly string[]): Omit<InitOptions, "cwd"> | "help" {
  const options: Omit<InitOptions, "cwd"> = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      return "help";
    }

    if (arg === "--force" || arg === "-f") {
      options.force = true;
      continue;
    }

    if (arg === "--no-agents") {
      options.skipAgents = true;
      continue;
    }

    if (arg === "--endpoint" || arg === "--url") {
      const value = args[index + 1];

      if (value === undefined || value.startsWith("-")) {
        throw new InitInputError(`${arg} requires a value.`);
      }

      options.endpoint = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new InitInputError(`Unknown init option: ${arg}`);
    }

    if (options.project !== undefined) {
      throw new InitInputError("Provide at most one project slug.");
    }

    options.project = arg;
  }

  return options;
}

/** CLI handler for `statelode-bridge init`. */
export async function runInit(
  args: readonly string[],
  io: { cwd: string; stdout: Writable },
): Promise<void> {
  const parsed = parseInitArgs(args);

  if (parsed === "help") {
    io.stdout.write(initHelpText());
    return;
  }

  const outcome = await applyInit({ ...parsed, cwd: io.cwd });
  const lines = [
    `StateLode project: ${outcome.project}`,
    `  ${MARKER_FILENAME}: ${outcome.marker}`,
    `  ${AGENTS_FILENAME}: ${outcome.agents}`,
    `  ${CLAUDE_FILENAME}: ${outcome.claude}`,
    `  ${COPILOT_FILENAME}: ${outcome.copilot}`,
    `  ${CURSOR_FILENAME}: ${outcome.cursor}`,
    ...outcome.notes.map((note) => `  note: ${note}`),
    "",
    "Pinned for every IDE: AGENTS.md (Codex/Cursor), CLAUDE.md (Claude Code),",
    ".github/copilot-instructions.md (VS Code), .cursor/rules (Cursor). Each now scopes",
    "task_search to this project at session start.",
    "Re-run `npx statelode-bridge@latest init` after upgrading the bridge to refresh these",
    "files with the latest agent rules (it keeps this repo's pin; @latest skips the npx cache).",
    "Keep your StateLode token in the environment as STATELODE_TOKEN — never in these files.",
    "",
  ];

  io.stdout.write(`${lines.join("\n")}\n`);
}

export function initHelpText(): string {
  return `statelode-bridge init — pin this repo to a StateLode project

Usage:
  statelode-bridge init [project-slug] [options]

Writes statelode.json plus a StateLode section into every IDE's repo guide file
so any agent that opens the repo scopes its tasks to this project:
  AGENTS.md (Codex/Cursor), CLAUDE.md (Claude Code),
  .github/copilot-instructions.md (VS Code), .cursor/rules/statelode.mdc (Cursor).
The project slug defaults to the current directory name (or, on a re-run, the pin
already in statelode.json). Re-run after upgrading the bridge to refresh the guide
files with new agent rules: npx statelode-bridge@latest init.

Options:
  --endpoint <url>   MCP endpoint to record. Defaults to https://api.statelode.dev/mcp.
  --no-agents        Write statelode.json only; leave the IDE guide files untouched.
  -f, --force        Overwrite an existing statelode.json.
  -h, --help         Show this help.
`;
}
