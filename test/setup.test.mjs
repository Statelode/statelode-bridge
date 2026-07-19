import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  applySetup,
  fileTargets,
  renderProtocolBlock,
  PASTE_TARGETS,
  BLOCK_START,
} from "../dist/index.js";

async function tempHome() {
  return mkdtemp(join(tmpdir(), "statelode-setup-"));
}

test("renderProtocolBlock is marker-aware and ask-first", () => {
  const block = renderProtocolBlock();
  assert.match(block, /statelode\.json/u);
  assert.match(block, /task_search/u);
  // The defining behavior: offer + only with the user's OK when there's no marker.
  assert.match(block, /want me to run|only run `init` after the user agrees/u);
});

test("renderProtocolBlock guides the agent to self-init an un-pinned repo", () => {
  const block = renderProtocolBlock();
  // Offers the runnable command, defaults the slug to the folder name, and asks
  // for one when the name is ambiguous.
  assert.match(block, /npx statelode-bridge init/u);
  assert.match(block, /folder name/u);
  assert.match(block, /ask the user for a\s+preferred slug/u);
  // The agent may run it itself because init needs no token.
  assert.match(block, /no token required/u);
});

test("renderProtocolBlock teaches claim-first, default-assignee, and projectId clarity", () => {
  const block = renderProtocolBlock();
  // #4 — read the projectId from statelode.json (legacy `project` still works); don't ask.
  assert.match(block, /`projectId` field/u);
  assert.match(block, /don't ask the user which project/u);
  // #1 — claim before working.
  assert.match(block, /Claim a task before working it/u);
  assert.match(block, /never work a task you haven't claimed/u);
  // #2 — creating a task defaults the assignee to the agent.
  assert.match(block, /assign it to yourself/u);
});

test("renderProtocolBlock offers token help instead of failing silently", () => {
  const block = renderProtocolBlock();
  assert.match(block, /fails to authenticate/u);
  assert.match(block, /do not give up silently/u);
  assert.match(block, /STATELODE_TOKEN/u);
});

test("fileTargets points at each IDE's global instruction file", () => {
  const targets = fileTargets("/home/u");
  const byId = Object.fromEntries(targets.map((t) => [t.id, t.path]));
  assert.equal(byId["claude-code"], "/home/u/.claude/CLAUDE.md");
  assert.equal(byId.codex, "/home/u/.codex/AGENTS.md");
  assert.equal(byId.windsurf, "/home/u/.codeium/windsurf/memories/global_rules.md");
});

test("applySetup writes only to installed IDEs and creates the file with the block", async () => {
  const home = await tempHome();
  await mkdir(join(home, ".claude"), { recursive: true }); // Claude Code installed
  await mkdir(join(home, ".codex"), { recursive: true }); // Codex installed
  // Windsurf NOT installed (no ~/.codeium/windsurf)

  const outcome = await applySetup({ home });
  const status = Object.fromEntries(outcome.files.map((f) => [f.id, f.status]));
  assert.equal(status["claude-code"], "created");
  assert.equal(status.codex, "created");
  assert.equal(status.windsurf, "skipped");

  const claude = await readFile(join(home, ".claude", "CLAUDE.md"), "utf8");
  assert.match(claude, /## StateLode task management/u);
  const codex = await readFile(join(home, ".codex", "AGENTS.md"), "utf8");
  assert.match(codex, /statelode\.json/u);

  // Always surfaces paste-in IDEs.
  assert.ok(outcome.paste.length === PASTE_TARGETS.length);

  // Idempotent: a second run changes nothing.
  const again = await applySetup({ home });
  const status2 = Object.fromEntries(again.files.map((f) => [f.id, f.status]));
  assert.equal(status2["claude-code"], "unchanged");
  assert.equal(status2.codex, "unchanged");
});

test("applySetup upserts into an existing global file without clobbering it", async () => {
  const home = await tempHome();
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "CLAUDE.md"), "# CLAUDE.md\n\nMy global prefs.\n", "utf8");

  const outcome = await applySetup({ home });
  const claude = await readFile(join(home, ".claude", "CLAUDE.md"), "utf8");
  assert.match(claude, /My global prefs\./u);
  assert.match(claude, /## StateLode task management/u);
  assert.equal(claude.split(BLOCK_START).length - 1, 1); // exactly one block
  assert.equal(outcome.files.find((f) => f.id === "claude-code").status, "added");
});

test("applySetup --dry-run writes nothing", async () => {
  const home = await tempHome();
  await mkdir(join(home, ".codex"), { recursive: true });

  const outcome = await applySetup({ home, dryRun: true });
  assert.equal(outcome.files.find((f) => f.id === "codex").status, "created");
  await assert.rejects(readFile(join(home, ".codex", "AGENTS.md"), "utf8"));
});
