import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const CI_DIR = resolve(HERE, "../ci");
const CLI = join(CI_DIR, "cli.mjs");
const INDEX = pathToFileURL(join(CI_DIR, "index.mjs")).href;

function fixture(config = {}) {
  const root = mkdtempSync(join(tmpdir(), "cadence-ci-test-"));
  mkdirSync(join(root, "ci"), { recursive: true });
  writeFileSync(
    join(root, "ci", "cadence.config.mjs"),
    `import { defineConfig } from ${JSON.stringify(INDEX)};\nexport default defineConfig(${JSON.stringify(config)});\n`,
  );
  writeFileSync(join(root, "cadence.config.mjs"), `export { default } from "./ci/cadence.config.mjs";\n`);
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [CLI, "--root", root, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI_EVENT: "", CI_CHANGED_FILE: "", CI_BASE_REF: "" },
  });
}

test("runs a dependency DAG, skips dependants of failures and writes a summary", () => {
  const root = fixture({
    name: "fixture",
    halves: {},
    shared: { app: [], pipeline: [] },
    gates: {
      a: { command: "echo a" },
      b: { command: "echo b", needs: ["a"] },
      fail: { command: "echo boom >&2; exit 1" },
      c: { command: "echo c", needs: ["fail"] },
      d: { command: "echo d", needs: ["b"] },
    },
  });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /✅ a /);
  assert.match(result.stdout, /✅ b /);
  assert.match(result.stdout, /✅ d /);
  assert.match(result.stdout, /❌ fail /);
  assert.match(result.stdout, /1 failed · 1 skipped/);
  const summary = JSON.parse(readFileSync(join(root, ".ci-logs", "summary.json"), "utf8"));
  assert.equal(summary.schema, "cadence-ci-v1");
  assert.deepEqual(summary.failed.map((entry) => entry.name), ["fail"]);
  assert.deepEqual(summary.skipped, [{ name: "c", reason: "dependency failed" }]);
});

test("--dry-run prints the plan without running gates", () => {
  const root = fixture({
    name: "fixture",
    halves: {},
    shared: { app: [], pipeline: [] },
    gates: { a: { command: "exit 1" } },
  });
  const result = run(root, ["--dry-run"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /steps: ci:self, a/);
  assert.match(result.stdout, /cadence-ci plan/);
});

test("--self-check rejects orphan dependencies", () => {
  const root = fixture({
    name: "fixture",
    halves: {},
    shared: { app: [], pipeline: [] },
    gates: { a: { command: "true", needs: ["missing"] } },
  });
  const result = run(root, ["--self-check"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs unknown gate missing/);
});

test("disables half-scoped preset overrides when that half is absent", () => {
  const root = fixture({
    name: "fixture",
    shared: { app: [], pipeline: [] },
    gates: { "frontend:build": { command: "false" } },
  });
  const result = run(root, ["--dry-run"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /halves: backend=false frontend=false collab=false/);
  assert.doesNotMatch(result.stdout, /frontend:build/);
});
