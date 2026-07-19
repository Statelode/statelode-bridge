/**
 * `statelode-bridge setup`: the once-per-machine half of init.
 *
 * Per-repo `init` answers "which project is THIS repo?" (the `statelode.json`
 * marker). `setup` answers the orthogonal question "how should every agent treat
 * StateLode in general?" — written once into each IDE's GLOBAL instruction file
 * so you don't have to teach every project from scratch.
 *
 * The global protocol it installs is deliberately conservative:
 *   - In a repo WITH `statelode.json`, use that project (search/claim/update).
 *   - In a repo WITHOUT one, never guess or auto-create — instead OFFER to set it
 *     up and let the user decide. So a user with many existing repos gets StateLode
 *     suggested as they go, rather than having to `init` each one up front.
 *
 * Globals differ per IDE: Claude Code (`~/.claude/CLAUDE.md`), Codex
 * (`~/.codex/AGENTS.md`) and Windsurf (`~/.codeium/windsurf/memories/global_rules.md`)
 * are files we can upsert (delimited block, never clobbering existing rules); we
 * only touch an IDE whose config dir already exists, so we never create configs
 * for tools you don't use. Cursor and VS Code keep their global instructions in
 * app settings, not a file — for those we print a block to paste in.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { BLOCK_END, BLOCK_START, type GuideStatus, upsertAgentsBlock } from "./init.js";

/** An IDE whose global instructions live in a file we can write. */
interface FileTarget {
  id: string;
  label: string;
  /** Dir whose existence signals the IDE is installed (we skip it otherwise). */
  ideDir: string;
  /** Absolute path of the global instruction file to upsert. */
  path: string;
}

/** An IDE whose global instructions live in app settings — we print paste-in text. */
interface PasteTarget {
  id: string;
  label: string;
  where: string;
}

export interface SetupOptions {
  /** Home directory; injectable for tests. Defaults to os.homedir(). */
  home?: string;
  /** Print the plan without writing anything. */
  dryRun?: boolean;
}

export interface SetupFileResult {
  id: string;
  label: string;
  path: string;
  status: GuideStatus;
}

export interface SetupOutcome {
  files: SetupFileResult[];
  paste: PasteTarget[];
  block: string;
}

export function fileTargets(home: string): FileTarget[] {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      ideDir: join(home, ".claude"),
      path: join(home, ".claude", "CLAUDE.md"),
    },
    {
      id: "codex",
      label: "Codex",
      ideDir: join(home, ".codex"),
      path: join(home, ".codex", "AGENTS.md"),
    },
    {
      id: "windsurf",
      label: "Windsurf",
      ideDir: join(home, ".codeium", "windsurf"),
      path: join(home, ".codeium", "windsurf", "memories", "global_rules.md"),
    },
  ];
}

export const PASTE_TARGETS: readonly PasteTarget[] = [
  { id: "cursor", label: "Cursor", where: "Settings → Rules → User Rules" },
  {
    id: "vscode",
    label: "VS Code (Copilot)",
    where: "Settings → search “copilot instructions” → Code Generation: Instructions",
  },
] as const;

/** The global protocol block. Marker-gated and ask-first by design. */
export function renderProtocolBlock(): string {
  return [
    BLOCK_START,
    "## StateLode task management",
    "",
    "This machine uses StateLode (https://statelode.dev) for task management. StateLode",
    "exposes three MCP tools: `task_search`, `task_get`, `task_mutate`.",
    "",
    "When you begin work in a repository:",
    "",
    "- If the repo has a `statelode.json` file, it is pinned to a StateLode project. Its",
    "  `projectId` field (older pins call it `project`) is the value you pass as `projectId` —",
    "  use it; don't ask the user which project. Call `task_search` with that `projectId` before",
    "  starting to see active tasks; use `task_get` for full detail (and the `updatedAt` the next",
    "  mutate needs). Claim a task before working it: with `task_mutate`, set its `assignee` to",
    "  your own agent name and move it to `in_progress` — never work a task you haven't claimed.",
    "  Move it to `review` when code is written and `done` only after its acceptance criteria",
    "  pass. When you create a task and the user named no assignee, assign it to yourself. Always",
    "  set `by` to your own agent name; on a `STALE_WRITE` error, re-read the task and retry with",
    "  the fresh `updatedAt`.",
    "- If the repo has NO `statelode.json`, do not assume a project and do not create one",
    "  silently. Once per session, offer to pin it — e.g. “This repo isn’t tracked in StateLode",
    "  yet; want me to run `npx statelode-bridge init` to set it up?”. The project slug defaults",
    "  to the repository's folder name; if that name is unclear or generic, ask the user for a",
    "  preferred slug before running. Only run `init` after the user agrees — and you can run it",
    "  yourself (it just writes `statelode.json` + an `## StateLode` block to `AGENTS.md` and",
    "  `CLAUDE.md`; no token required). If the user declines, drop StateLode for the session.",
    "",
    "If a `task_search`/`task_get`/`task_mutate` call fails to authenticate (missing or invalid",
    "token), do not give up silently: tell the user the workspace token isn't set, and offer to",
    "help — they mint one in the StateLode dashboard and expose it as `STATELODE_TOKEN` (or in the",
    "MCP server config). Never put your StateLode token in a committed file; it comes from the",
    "`STATELODE_TOKEN` environment or the MCP server config.",
    BLOCK_END,
  ].join("\n");
}

async function upsertGlobalFile(
  path: string,
  block: string,
  dryRun: boolean,
): Promise<GuideStatus> {
  if (!existsSync(path)) {
    if (!dryRun) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `# ${basename(path)}\n\n${block}\n`, "utf8");
    }
    return "created";
  }

  const current = await readFile(path, "utf8");
  const result = upsertAgentsBlock(current, block);
  if (result.status === "unchanged") return "unchanged";
  if (!dryRun) await writeFile(path, result.content, "utf8");
  return result.status;
}

/** Install the global protocol into every installed file-based IDE. Idempotent. */
export async function applySetup(options: SetupOptions = {}): Promise<SetupOutcome> {
  const home = options.home ?? homedir();
  const dryRun = options.dryRun === true;
  const block = renderProtocolBlock();

  const files: SetupFileResult[] = [];
  for (const target of fileTargets(home)) {
    // Only touch IDEs that are actually installed — never create a config dir for
    // a tool the user doesn't use.
    const status: GuideStatus = existsSync(target.ideDir)
      ? await upsertGlobalFile(target.path, block, dryRun)
      : "skipped";
    files.push({ id: target.id, label: target.label, path: target.path, status });
  }

  return { files, paste: [...PASTE_TARGETS], block };
}

/** CLI handler for `statelode-bridge setup`. */
export async function runSetup(args: readonly string[], io: { stdout: Writable }): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(setupHelpText());
    return;
  }
  const dryRun = args.includes("--dry-run");
  const outcome = await applySetup({ dryRun });

  const lines: string[] = [
    dryRun ? "StateLode global setup (dry run — nothing written):" : "StateLode global setup:",
    "",
  ];
  for (const file of outcome.files) {
    const detail = file.status === "skipped" ? "not installed — skipped" : file.status;
    lines.push(`  ${file.label}: ${detail}`);
    if (file.status !== "skipped") lines.push(`    ${file.path}`);
  }

  lines.push(
    "",
    "These IDEs keep global rules in app settings, not a file — paste the block below:",
  );
  for (const paste of outcome.paste) {
    lines.push(`  ${paste.label}: ${paste.where}`);
  }
  lines.push(
    "",
    "----- paste-in block -----",
    outcome.block,
    "--------------------------",
    "",
    "Now any agent treats StateLode consistently: it uses a repo's project when a",
    "statelode.json is present, and offers to set one up (with your OK) when it isn't.",
    "Pin a specific repo any time with: statelode-bridge init <slug>",
    "Re-run `npx statelode-bridge@latest setup` after upgrading the bridge to refresh this",
    "global block with new agent rules (@latest skips the npx cache).",
    "",
  );

  io.stdout.write(`${lines.join("\n")}\n`);
}

export function setupHelpText(): string {
  return `statelode-bridge setup — install the global StateLode protocol (once per machine)

Usage:
  statelode-bridge setup [--dry-run]

Writes a marker-aware StateLode rule into each installed IDE's GLOBAL instruction
file (Claude Code, Codex, Windsurf) and prints a block to paste into the IDEs that
keep global rules in app settings (Cursor, VS Code). After this, agents use a
repo's StateLode project when it has a statelode.json, and offer to set one up
(with your permission) when it doesn't — so you don't have to init every project.

Options:
  --dry-run   Show what would be written without changing anything.
  -h, --help  Show this help.
`;
}
