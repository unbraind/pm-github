/** Check deterministic CI file assignment and regeneration from Node timing receipts. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packShards, type Durations } from "../.github/scripts/node26-shards.ts";
import { nodeToolingExecutable } from "../scripts/main-invocation.ts";

const scripts = fileURLToPath(new URL("../.github/scripts/", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));
const node = nodeToolingExecutable(process.versions);
const durations = JSON.parse(readFileSync(join(scripts, "node26-test-durations.json"), "utf8")) as Durations;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { coverageGate: { tests: string[] } };

test("longest-first packing balances weights and breaks ties deterministically", () => {
  const files = ["c", "a", "new", "d", "b", "a"];
  const known = { a: 10, b: 5, c: 3, d: 1 };
  const expected = [["a"], ["b", "c"], ["new", "d"]];
  // The missing file gets the current upper median (5).
  assert.deepEqual(packShards(files, known, 3), expected);
  assert.deepEqual(packShards([...files].reverse(), known, 3), expected);
  assert.deepEqual(packShards(["c", "b", "a"], {}, 2), [["a", "c"], ["b"]]);
  assert.throws(() => packShards([], {}, 0), /Shard count must be a positive safe integer/);
});

test("all configured files have measured weights or enter the real shards through the fallback", () => {
  const files = [...new Set(globSync(pkg.coverageGate.tests, { cwd: root }))].sort();
  assert.ok(files.length > 3);
  assert.ok(Object.keys(durations).length > 0);
  for (const ms of Object.values(durations)) assert.ok(Number.isSafeInteger(ms) && ms > 0);

  const actual = [1, 2, 3].map(shard => execFileSync(node, [join(scripts, "node26-shards.ts"), String(shard), "3"], {
    cwd: root, encoding: "utf8",
  }).split("\0").slice(0, -1));
  assert.deepEqual(actual, packShards(files, durations, 3));
  assert.deepEqual(actual.flat().sort(), files);

  const added = "test/new-file-without-timing.test.ts";
  assert.equal(Object.hasOwn(durations, added), false);
  assert.deepEqual(packShards([...files, added], durations, 3).flat().sort(), [...files, added].sort());
});

test("the Node reporter yields one reusable receipt per file, including imported tests", () => {
  const fixture = mkdtempSync(join(tmpdir(), "pm-ci-shard-timings-"));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    mkdirSync(join(fixture, "test"));
    writeFileSync(join(fixture, "test/a.test.ts"), 'import "./cases.ts";\n');
    writeFileSync(join(fixture, "test/cases.ts"), 'import test from "node:test";\ntest("a", () => {});\ntest("b", () => {});\n');
    writeFileSync(join(fixture, "test/b.test.ts"), 'import test from "node:test";\ntest("c", () => {});\n');
    const lines = execFileSync(node, [
      "--test", `--test-reporter=${join(scripts, "node26-timing-reporter.ts")}`, "test/b.test.ts", "test/a.test.ts",
    ], { cwd: fixture, encoding: "utf8", env });
    const refresh = (input: string) => spawnSync(node, [join(scripts, "refresh-node26-durations.ts")], { input, encoding: "utf8", env });
    const stamped = lines.trimEnd().split("\n").map(line => `2026-12-04T00:00:00Z ${line}\n`).join("");
    const refreshed = refresh(stamped);
    assert.equal(refreshed.status, 0, refreshed.stderr);
    const table = JSON.parse(refreshed.stdout) as Record<string, number>;
    assert.deepEqual(Object.keys(table), ["test/a.test.ts", "test/b.test.ts"]);
    assert.ok(Object.values(table).every(ms => Number.isSafeInteger(ms) && ms > 0));
    assert.match(refresh(lines + lines).stderr, /duplicate/);
    assert.match(refresh("no receipts").stderr, /No Node 26 file timing receipts/);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
