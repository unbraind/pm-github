/** Check deterministic CI file assignment and regeneration from Node timing receipts. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packShards, type Durations } from "../.github/scripts/node26-shards.ts";
import { timingPrefix } from "../.github/scripts/node26-timing-reporter.ts";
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
    const receipts = lines.trimEnd().split("\n").map(line => {
      assert.ok(line.startsWith(timingPrefix));
      return JSON.parse(line.slice(timingPrefix.length)) as [string, number];
    });
    assert.deepEqual(receipts.map(([file]) => file).sort(), ["test/a.test.ts", "test/b.test.ts"]);
    assert.ok(receipts.every(([, ms]) => Number.isSafeInteger(ms) && ms > 0));
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test("the duration refresh refuses one or two shards and accepts all three", async t => {
  const shards = packShards(globSync(pkg.coverageGate.tests, { cwd: root }), durations, 3);
  assert.ok(shards.every(shard => shard.length > 0));
  const measured = Object.fromEntries(shards.flat().sort().map((file, index) => [file, index + 1]));
  const logs = shards.map(shard => shard.map(file =>
    `2026-12-04T00:00:00Z ${timingPrefix}${JSON.stringify([file, measured[file]])}\n`).join(""));
  const refresh = (input: string) => spawnSync(node, [join(scripts, "refresh-node26-durations.ts")], {
    cwd: root, input, encoding: "utf8",
  });

  for (const count of [1, 2]) {
    await t.test(`rejects ${count} of 3 shards`, () => {
      const partial = refresh(logs.slice(0, count).join(""));
      assert.equal(partial.status, 1, `refresh with ${count} of 3 shards must fail`);
      assert.equal(partial.stdout, "");
      assert.match(partial.stderr, /Missing Node 26 file timing receipts/);
      const missing = partial.stderr.match(/^test\/[^\n]+\.test\.ts$/gm);
      assert.deepEqual(missing, shards.slice(count).flat().sort());
    });
  }

  const complete = refresh(logs.join(""));
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(complete.stdout, JSON.stringify(measured, null, 2) + "\n");
  assert.match(refresh(logs.join("") + logs[0]).stderr, /duplicate/);
  const empty = refresh("no receipts");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /timing receipts/);
});
