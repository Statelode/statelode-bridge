import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  applyInit,
  parseInitArgs,
  resolveProject,
  slugify,
  upsertAgentsBlock,
  renderAgentsBlock,
  BLOCK_START,
  BLOCK_END,
} from "../dist/index.js";

async function tempDir(name) {
  const base = await mkdtemp(join(tmpdir(), "statelode-init-"));
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

test("slugify normalizes directory names", () => {
  assert.equal(slugify("My Project!"), "my-project");
  assert.equal(slugify("  Glia_Workflow  "), "glia-workflow");
});

test("resolveProject derives from cwd and validates", () => {
  assert.equal(resolveProject(undefined, "/tmp/My App"), "my-app");
  assert.equal(resolveProject("statelode", "/tmp/whatever"), "statelode");
  assert.throws(() => resolveProject("Bad Slug", "/tmp/x"), /Invalid project slug/u);
});

test("parseInitArgs reads slug, endpoint, and flags", () => {
  assert.deepEqual(parseInitArgs(["statelode"]), { project: "statelode" });
  assert.deepEqual(parseInitArgs(["--no-agents"]), { skipAgents: true });
  assert.deepEqual(parseInitArgs(["x", "--endpoint", "https://h/mcp", "-f"]), {
    project: "x",
    endpoint: "https://h/mcp",
    force: true,
  });
  assert.equal(parseInitArgs(["--help"]), "help");
  assert.throws(() => parseInitArgs(["a", "b"]), /at most one project slug/u);
});

test("upsertAgentsBlock appends when no block exists", () => {
  const block = renderAgentsBlock("statelode", "https://api.statelode.dev/mcp");
  const result = upsertAgentsBlock("# AGENTS.md\n\nExisting rules.\n", block);
  assert.equal(result.status, "added");
  assert.match(result.content, /Existing rules\./u);
  assert.match(result.content, /## StateLode/u);
});

test("upsertAgentsBlock replaces only the delimited region on re-run", () => {
  const first = renderAgentsBlock("old-slug", "https://api.statelode.dev/mcp");
  const seeded = upsertAgentsBlock("# AGENTS.md\n\nKeep me.\n", first).content;

  const second = renderAgentsBlock("new-slug", "https://api.statelode.dev/mcp");
  const result = upsertAgentsBlock(seeded, second);

  assert.equal(result.status, "updated");
  assert.match(result.content, /Keep me\./u);
  assert.match(result.content, /new-slug/u);
  assert.doesNotMatch(result.content, /old-slug/u);
  // Exactly one block remains.
  assert.equal(result.content.split(BLOCK_START).length - 1, 1);
  assert.equal(result.content.split(BLOCK_END).length - 1, 1);
});

test("upsertAgentsBlock is idempotent for identical content", () => {
  const block = renderAgentsBlock("statelode", "https://api.statelode.dev/mcp");
  const seeded = upsertAgentsBlock("", block).content;
  assert.equal(upsertAgentsBlock(seeded, block).status, "unchanged");
});

test("applyInit creates marker, AGENTS.md, and CLAUDE.md when absent", async () => {
  const cwd = await tempDir("my-service");
  const outcome = await applyInit({ cwd });

  assert.equal(outcome.project, "my-service");
  assert.equal(outcome.marker, "created");
  assert.equal(outcome.agents, "created");
  assert.equal(outcome.claude, "created");

  const marker = JSON.parse(await readFile(join(cwd, "statelode.json"), "utf8"));
  // The field is `projectId` (not `project`) so it reads like the tool argument.
  assert.equal(marker.projectId, "my-service");
  assert.equal(marker.endpoint, "https://api.statelode.dev/mcp");

  const agents = await readFile(join(cwd, "AGENTS.md"), "utf8");
  assert.match(agents, /## StateLode/u);
  assert.match(agents, /projectId: "my-service"/u);

  // Claude Code reads CLAUDE.md, not AGENTS.md — it must carry the same pin.
  const claude = await readFile(join(cwd, "CLAUDE.md"), "utf8");
  assert.match(claude, /^# CLAUDE\.md/u);
  assert.match(claude, /## StateLode/u);
  assert.match(claude, /projectId: "my-service"/u);

  // VS Code (Copilot) reads .github/copilot-instructions.md.
  assert.equal(outcome.copilot, "created");
  const copilot = await readFile(join(cwd, ".github", "copilot-instructions.md"), "utf8");
  assert.match(copilot, /projectId: "my-service"/u);

  // Cursor reads .cursor/rules/*.mdc — must carry frontmatter so it always applies.
  assert.equal(outcome.cursor, "created");
  const cursor = await readFile(join(cwd, ".cursor", "rules", "statelode.mdc"), "utf8");
  assert.match(cursor, /^---\n/u);
  assert.match(cursor, /alwaysApply: true/u);
  assert.match(cursor, /projectId: "my-service"/u);
});

test("applyInit upserts the block into an existing CLAUDE.md without clobbering it", async () => {
  const cwd = await tempDir("repo-with-claude");
  await writeFile(join(cwd, "CLAUDE.md"), "# CLAUDE.md\n\nProject memory.\n", "utf8");

  const outcome = await applyInit({ cwd, project: "statelode" });
  assert.equal(outcome.claude, "added");

  const claude = await readFile(join(cwd, "CLAUDE.md"), "utf8");
  assert.match(claude, /Project memory\./u);
  assert.match(claude, /projectId: "statelode"/u);
});

test("applyInit preserves an existing AGENTS.md and keeps the marker unless forced", async () => {
  const cwd = await tempDir("repo");
  await writeFile(join(cwd, "AGENTS.md"), "# AGENTS.md\n\nHouse rules.\n", "utf8");
  await writeFile(join(cwd, "statelode.json"), '{"project":"manual"}\n', "utf8");

  const outcome = await applyInit({ cwd, project: "statelode" });

  assert.equal(outcome.marker, "kept");
  assert.equal(outcome.agents, "added");
  assert.match(outcome.notes.join(" "), /--force/u);

  const agents = await readFile(join(cwd, "AGENTS.md"), "utf8");
  assert.match(agents, /House rules\./u);
  assert.match(agents, /projectId: "statelode"/u);

  // Marker untouched without --force.
  assert.equal(JSON.parse(await readFile(join(cwd, "statelode.json"), "utf8")).project, "manual");

  const forced = await applyInit({ cwd, project: "statelode", force: true });
  assert.equal(forced.marker, "updated");
  assert.equal(
    JSON.parse(await readFile(join(cwd, "statelode.json"), "utf8")).projectId,
    "statelode",
  );
});

test("applyInit re-run reuses the existing pin and migrates a legacy marker", async () => {
  const cwd = await tempDir("some-folder-name");
  // A legacy pin whose slug differs from the folder name.
  await writeFile(join(cwd, "statelode.json"), '{"project":"my-pin"}\n', "utf8");

  // Re-run with NO slug: must keep the pin (not re-derive "some-folder-name") and
  // normalize the marker to the projectId shape — no --force needed.
  const outcome = await applyInit({ cwd });
  assert.equal(outcome.project, "my-pin");
  assert.equal(outcome.marker, "updated");
  assert.match(outcome.notes.join(" "), /Normalized/u);

  const marker = JSON.parse(await readFile(join(cwd, "statelode.json"), "utf8"));
  assert.equal(marker.projectId, "my-pin");
  assert.equal(marker.project, undefined);
  assert.equal(marker.endpoint, "https://api.statelode.dev/mcp");

  // The guide blocks carry the preserved pin, not the folder name.
  const agents = await readFile(join(cwd, "AGENTS.md"), "utf8");
  assert.match(agents, /projectId: "my-pin"/u);
  assert.doesNotMatch(agents, /some-folder-name/u);

  // A second re-run is now a no-op on the marker.
  const again = await applyInit({ cwd });
  assert.equal(again.marker, "kept");
});

test("renderAgentsBlock teaches claim-first, default-assignee, and projectId clarity", () => {
  const block = renderAgentsBlock("statelode", "https://api.statelode.dev/mcp");
  // #4 — the slug is the projectId, sourced from statelode.json; don't ask.
  assert.match(block, /`projectId` field in `statelode\.json`/u);
  assert.match(block, /projectId: "statelode"/u);
  // #1 — claim before working.
  assert.match(block, /Claim a task before working on it/u);
  assert.match(block, /in_progress/u);
  // #2 — creating a task defaults the assignee to the agent.
  assert.match(block, /assign it to yourself/u);
});

test("applyInit --no-agents writes only the marker", async () => {
  const cwd = await tempDir("marker-only");
  const outcome = await applyInit({ cwd, project: "statelode", skipAgents: true });
  assert.equal(outcome.agents, "skipped");
  assert.equal(outcome.claude, "skipped");
  assert.equal(outcome.copilot, "skipped");
  assert.equal(outcome.cursor, "skipped");
  assert.equal(outcome.marker, "created");
  await assert.rejects(readFile(join(cwd, "AGENTS.md"), "utf8"));
  await assert.rejects(readFile(join(cwd, "CLAUDE.md"), "utf8"));
  await assert.rejects(readFile(join(cwd, ".github", "copilot-instructions.md"), "utf8"));
  await assert.rejects(readFile(join(cwd, ".cursor", "rules", "statelode.mdc"), "utf8"));
});
