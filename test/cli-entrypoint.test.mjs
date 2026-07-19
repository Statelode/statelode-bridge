import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bin = resolve(here, "..", "dist", "index.js");

/**
 * Regression guard for the isMainModule symlink bug: npm/npx invoke the CLI via
 * the `node_modules/.bin/statelode-bridge` SYMLINK, so `process.argv[1]` is the
 * link while `import.meta.url` is the realpath. If the entrypoint check compares
 * them without resolving symlinks, `main()` silently never runs and every
 * `npx statelode-bridge ...` is a no-op (this shipped in 0.1.0/0.1.1).
 */
test("main() runs when launched via a .bin-style symlink (the npx path)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-bin-"));
  const link = join(dir, "statelode-bridge");
  symlinkSync(bin, link);

  const res = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8" });

  assert.equal(res.status, 0, res.stderr);
  assert.match(
    res.stdout,
    /statelode-bridge \d+\.\d+\.\d+/u,
    "version printed → main() executed through the symlink",
  );
});

test("init writes its files when launched via a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-bin-"));
  const link = join(dir, "statelode-bridge");
  symlinkSync(bin, link);
  const work = mkdtempSync(join(tmpdir(), "sl-init-"));

  const res = spawnSync(process.execPath, [link, "init", "rushd"], { cwd: work, encoding: "utf8" });

  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /StateLode project: rushd/u);
});
