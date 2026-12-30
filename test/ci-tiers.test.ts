/** Exercise the required CI jobs, including the scope detector and shard receipt guard. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { nodeToolingExecutable } from "../scripts/main-invocation.ts";
import { workflowCorpus } from "./support/corpus.ts";

type Step = {
  id?: string; name?: string; uses?: string; if?: string; run?: string;
  "continue-on-error"?: boolean;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number>;
};
type Job = {
  name?: string; needs?: string | string[]; if?: string; outputs?: Record<string, string>;
  strategy?: { matrix: { shard: number[] } }; steps: Step[];
};
type Workflow = { jobs: Record<"scope" | "test" | "coverage" | "release", Job> };
const quickSource = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const deepSource = readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8");
const workflow = parse(quickSource) as Workflow;
const deep = parse(deepSource) as {
  on: Record<string, unknown>;
  jobs: { deep: Job & { strategy: { matrix: { "node-version": number[]; runner: string[] } } } };
};
const detector = workflow.jobs.scope.steps.find(step => step.id === "changes")!.run!;

test("PR detector keeps docs cheap and source deletions, renames and unusual names gated", () => {
  const root = mkdtempSync(join(tmpdir(), "pm-ci-changes-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const write = (file: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), "fixture\n"); };
  try {
    git("init", "-q");
    write("source.ts");
    git("add", "source.ts");
    git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-qm", "Fixture");
    const base = git("rev-parse", "HEAD");
    for (const [name, paths, remove, expected, event] of [
      ["docs", ["README.md", "docs/nested/spec.json", ".agents/pm/tasks/a.toon", "LICENSE"], false, false, "pull_request"],
      ["code", ["test/new.test.ts"], false, true, "pull_request"],
      ["tracker-script", [".agents/pm/scripts/check.ts"], false, true, "pull_request"],
      ["tracker-shell", [".agents/pm/scripts/check.sh"], false, true, "pull_request"],
      ["lock", ["package-lock.json"], false, true, "pull_request"],
      ["workflow", [".github/workflows/ci.yml"], false, true, "pull_request"],
      ["unusual", ["docs/a\nb.md", "source\nfile.ts"], false, true, "pull_request"],
      ["delete", [], true, true, "pull_request"],
      ["source-to-docs", ["docs/source.md"], true, true, "pull_request"],
      ["dispatch", ["README.md"], false, true, "workflow_dispatch"],
    ] as const) {
      if (process.platform === "win32" && paths.some(path => /[\r\n]/.test(path))) continue;
      git("reset", "--hard", base);
      git("clean", "-fdq");
      for (const file of paths) write(file);
      if (remove) rmSync(join(root, "source.ts"));
      git("add", ".");
      git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-qm", name);
      const output = join(root, "output");
      const result = spawnSync("bash", ["-c", detector], { cwd: root, encoding: "utf8", env: { ...process.env,
        GITHUB_EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: git("rev-parse", "HEAD"), RUNNER_TEMP: root, GITHUB_OUTPUT: output } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, "utf8").trim(), `code=${expected}`, name);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the actual Node 22 shell supplies local CLI tools; removing PATH setup fails the fixture", { skip: process.platform === "win32" && "The workflow shell runs in Ubuntu Bash" }, () => {
  const root = mkdtempSync(join(tmpdir(), "pm-ci-path-"));
  try {
    const tools = join(root, "tools");
    mkdirSync(tools);
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(root, "test"));
    const node = execFileSync(nodeToolingExecutable(process.versions), ["-p", "process.execPath"], { encoding: "utf8" }).trim();
    symlinkSync(node, join(tools, "node"));
    writeFileSync(join(tools, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(root, "node_modules/.bin/pm"), "#!/bin/sh\necho fixture-pm\n", { mode: 0o755 });
    writeFileSync(join(root, "test/probe.test.ts"), `import assert from 'node:assert/strict';
import test from 'node:test'; import { spawnSync } from 'node:child_process';
test('local CLI lookup', () => assert.equal(spawnSync('pm', [], { encoding: 'utf8' }).stdout?.trim(), 'fixture-pm'));
`);
    const script = workflow.jobs.test.steps.find(step => step.name === "Engines floor build and tests")!.run!;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${tools}:/usr/bin:/bin` };
    delete env.NODE_TEST_CONTEXT;
    const run = (shell: string) => spawnSync("/bin/bash", ["-c", shell], { cwd: root, env, encoding: "utf8" });
    const positive = run(script);
    assert.equal(positive.status, 0, positive.stdout + positive.stderr);
    const negative = run(script.replace('export PATH="$PWD/node_modules/.bin:$PATH"', ""));
    assert.equal(negative.status, 1, "Without npm's local-bin environment, real child CLI lookup must fail.");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("workflow corpora preserve the default set and quick prefix with original callbacks and options", () => {
  const previous = process.env.PM_TEST_DEPTH;
  try {
    for (const [depth, count] of [[undefined, 50], ["quick", 25], ["unknown", 50]] as const) {
      if (depth === undefined) delete process.env.PM_TEST_DEPTH;
      else process.env.PM_TEST_DEPTH = depth;
      const calls: unknown[][] = [];
      const record = ((...args: unknown[]) => { calls.push(args); }) as typeof test;
      const corpus = workflowCorpus(record, "fixture");
      const callbacks = Array.from({ length: 50 }, () => () => undefined);
      const options = { timeout: 12345 };
      for (let index = 0; index < callbacks.length; index++) corpus.test(`case ${index}`, options, callbacks[index]!);
      assert.equal(calls.length, 0, "Registration is deferred until the corpus is complete.");
      corpus.register();
      assert.deepEqual(calls.map(args => args[0]), Array.from({ length: count }, (_, index) => `case ${index}`));
      for (let index = 0; index < calls.length; index++) {
        assert.equal(calls[index]![1], options, "Keep the exact original test options.");
        assert.equal(calls[index]![2], callbacks[index], "Keep the exact original assertion callback.");
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PM_TEST_DEPTH;
    else process.env.PM_TEST_DEPTH = previous;
  }
});


test("docs and tracker changes retain privacy without running product tests", () => {
  const { test: floor, coverage, release } = workflow.jobs;
  for (const job of [floor, release]) {
    const privacy = job.steps.find(step => step.run === "npm run privacy");
    assert.equal(privacy?.if, "needs.scope.outputs.code != 'true'");
  }
  assert.equal(floor.name, "test (22)");
  assert.equal(release.name, "test (26)");
  assert.equal(release.if, "${{ !cancelled() }}");
  assert.deepEqual(release.needs, ["scope", "coverage"]);
  assert.equal(coverage.if, "needs.scope.outputs.code == 'true'");
  assert.deepEqual(coverage.strategy?.matrix.shard, [1, 2, 3]);
  assert.match(floor.steps.find(step => step.name === "Engines floor build and tests")!.if!, /code == 'true'/);
  for (const name of [
    "Download V8 receipts", "Require all shard receipts", "Start Quick npm release gate summary",
    "Quick npm release gate before coverage", "Merge V8 shard coverage", "Quick npm release gate after coverage",
    "Finish Quick npm release gate summary", "Bun install and bunx smoke",
  ]) {
    assert.match(release.steps.find(step => step.name === name)!.if!, /code == 'true'/);
  }

  const requireCollection = release.steps.find(step => step.name === "Require successful test collection for code changes")!.run!;
  for (const [scope, code, collection, expected] of [
    ["success", "true", "success", 0], ["success", "true", "failure", 1],
    ["success", "true", "skipped", 1], ["success", "false", "skipped", 0],
    ["failure", "", "skipped", 1], ["success", "", "skipped", 1],
  ] as const) {
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", requireCollection], {
      env: { ...process.env, SCOPE_RESULT: scope, CODE_CHANGED: code, COVERAGE_RESULT: collection },
    });
    assert.equal(result.status, expected, JSON.stringify({ scope, code, collection }));
  }
});

test("every Node 26 setup uses the exact scope output", () => {
  const { scope } = workflow.jobs;
  assert.equal(scope.outputs?.node26, "${{ steps.node26.outputs.version }}");
  const selectors = Object.fromEntries(Object.entries(workflow.jobs).map(([id, job]) => [
    id, job.steps.filter(step => step.uses?.startsWith("actions/setup-node@")).map(step => step.with?.["node-version"]),
  ]));
  assert.deepEqual(selectors, {
    scope: [], test: ["22"], coverage: ["${{ needs.scope.outputs.node26 }}"], release: ["${{ needs.scope.outputs.node26 }}"],
  });

  const resolver = scope.steps.find(step => step.id === "node26")!.run!;
  const root = mkdtempSync(join(tmpdir(), "pm-ci-node-version-"));
  try {
    const output = join(root, "output");
    const run = (versions: string[], curlStatus = 0) => spawnSync("bash", ["-eo", "pipefail", "-c",
      'curl() { printf "%s" "$RELEASE_INDEX"; return "$CURL_STATUS"; }\n' + resolver], {
      env: { ...process.env, GITHUB_OUTPUT: output, CURL_STATUS: String(curlStatus), RELEASE_INDEX: JSON.stringify(versions.map(version => ({ version }))) },
      encoding: "utf8",
    });
    const exact = run(["v27.0.0", "v26.14.0-rc.1", "v26.13.2", "v26.13.1"]);
    assert.equal(exact.status, 0, exact.stderr);
    assert.equal(readFileSync(output, "utf8"), "version=26.13.2\n");
    for (const [versions, status] of [[["v26.14.0-rc.1", "v24.20.0"], 0], [[], 28]] as const) {
      writeFileSync(output, "");
      const fallback = run([...versions], status);
      assert.equal(fallback.status, 0, fallback.stderr);
      assert.match(fallback.stdout, /Using pinned Node 26\./);
      assert.match(readFileSync(output, "utf8"), /^version=26\.[0-9]+\.[0-9]+\n$/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("shard receipts cover the 30-day retry window", () => {
  const upload = workflow.jobs.coverage.steps.find(step => step.name === "Upload V8 receipts");
  assert.ok(Number(upload?.with?.["retention-days"]) >= 30);
});

test("the release job fails before checkout when shard receipts are unavailable", () => {
  const { steps } = workflow.jobs.release;
  const download = steps.find(step => step.name === "Download V8 receipts")!;
  const requireReceipts = steps.find(step => step.name === "Require all shard receipts")!;
  assert.ok(requireReceipts?.run);
  assert.equal(download["continue-on-error"], true);
  assert.equal(download.id, "receipts");
  assert.equal(requireReceipts.env?.DOWNLOAD_OUTCOME, "${{ steps.receipts.outcome }}");
  assert.equal(steps.indexOf(requireReceipts), steps.indexOf(download) + 1);
  assert.ok(steps.indexOf(requireReceipts) < steps.findIndex(step => step.name === "Checkout"));

  const root = mkdtempSync(join(tmpdir(), "pm-ci-shard-retry-"));
  try {
    const run = (outcome: string) => spawnSync("bash", ["-eo", "pipefail", "-c", requireReceipts.run!], {
      env: { ...process.env, RUNNER_TEMP: root, DOWNLOAD_OUTCOME: outcome }, encoding: "utf8",
    });
    const receipts = [1, 2, 3].map(shard => {
      const dir = join(root, "node26-coverage", `node26-coverage-${shard}`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "coverage.tar.gz");
      writeFileSync(file, "fixture");
      return file;
    });
    for (const file of receipts) {
      rmSync(file);
      const missing = run("success");
      assert.equal(missing.status, 1);
      assert.match(missing.stdout, /missing, expired.*rerun all jobs/i);
      writeFileSync(file, "fixture");
    }
    const expired = run("failure");
    assert.equal(expired.status, 1);
    assert.match(expired.stdout, /expired.*rerun all jobs/i);
    assert.equal(run("success").status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CI runs the duration-packed file list and records per-file timings", () => {
  const collect = workflow.jobs.coverage.steps.find(step => step.name === "Build once and collect coverage")!.run!;
  assert.match(collect, /node \.github\/scripts\/node26-shards\.ts "\$SHARD" "\$SHARD_TOTAL"/);
  assert.match(collect, /--test-reporter=\.\/\.github\/scripts\/node26-timing-reporter\.ts/);
  assert.doesNotMatch(collect, /--test-shard/);
});

const action = "unbraind/pm-ops/.github/actions/release-gate@601ada0ad65556fd0ae4d74d71f5cc43d84f9d35";
const codeChanged = "needs.scope.outputs.code == 'true'";

/** Count both isolated and direct gates so an extra direct invocation fails the wiring test. */
function releaseGates(jobs: Record<string, Job>): Step[] {
  return Object.values(jobs).flatMap(job => job.steps.filter(step =>
    step.uses?.startsWith("unbraind/pm-ops/.github/actions/release-gate@") ||
    /\b(?:npm|bun) run release:check\b/u.test(step.run ?? "")));
}

/** Require the exact pilot pin, original command and a preceding unconditional Node setup. */
function assertIsolatedGate(steps: Step[], gate: Step, condition: string, command: string): void {
  assert.ok(steps.includes(gate), `${command} belongs to the release job`);
  assert.equal(gate.uses, action);
  assert.equal(gate.run, undefined);
  assert.equal(gate.if, condition);
  assert.equal(gate["continue-on-error"], undefined);
  assert.deepEqual(gate.with, { command });
  const node = steps.find(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(node && steps.indexOf(node) < steps.indexOf(gate), `Node setup precedes ${command}`);
  assert.equal(node.if, undefined);
}

test("Quick CI isolates both original npm halves on either side of the report-only shard merge", () => {
  const { steps } = workflow.jobs.release;
  const gates = releaseGates(workflow.jobs);
  assert.equal(gates.length, 2);
  assert.equal(quickSource.split(`${action} # pm-ops main #466`).length - 1, 2);
  const [before, after] = gates;
  assertIsolatedGate(steps, before, codeChanged, "npm run release:check:before-coverage");
  assertIsolatedGate(steps, after, codeChanged, "npm run release:check:after-coverage");
  const start = steps.findIndex(step => step.id === "quick-start");
  const merge = steps.findIndex(step => step.id === "merge-coverage");
  const finish = steps.findIndex(step => step.name === "Finish Quick npm release gate summary");
  assert.ok(start >= 0);
  assert.equal(steps.indexOf(before), start + 1);
  assert.equal(merge, start + 2);
  assert.equal(steps.indexOf(after), start + 3);
  assert.equal(finish, start + 4);
  assert.match(steps[start].run ?? "", /### Quick npm release gate \(Node 26\)/u);
  assert.match(steps[start].run ?? "", />> "\$GITHUB_OUTPUT"/u);
  assert.equal(steps[merge].env?.GATE_STARTED, "${{ steps.quick-start.outputs.started }}");
  assert.equal(steps[finish].env?.GATE_STARTED, "${{ steps.merge-coverage.outputs.started }}");
  assert.match(steps[finish].run ?? "", /Production audit, pack, changelog and publish attestation:.*\$GITHUB_STEP_SUMMARY/u);
});

test("Deep CI isolates both original release commands after Node setup, and the native Bun suite in legs of its own", () => {
  const { steps, strategy } = deep.jobs.deep;
  assert.deepEqual(strategy.matrix, { "node-version": [22, 26], runner: ["npm", "bun", "native"] });
  assert.deepEqual(deep.on, { push: { branches: ["main"] }, schedule: [{ cron: "11 14 * * *" }], workflow_dispatch: null });
  assert.equal(steps.find(step => step.uses?.startsWith("actions/setup-node@"))?.with?.["node-version"], "${{ matrix.node-version }}");
  const gates = releaseGates(deep.jobs);
  assert.equal(gates.length, 2);
  assert.equal(deepSource.split(`${action} # pm-ops main #466`).length - 1, 2);
  for (const [index, manager] of ["npm", "bun"].entries()) {
    assertIsolatedGate(steps, gates[index], `matrix.runner == '${manager}'`, `${manager} run release:check`);
  }
  const native = steps.filter(step => step.if === "matrix.runner == 'native'").map(step => step.run ?? "");
  assert.deepEqual(native.slice(0, 2), ["npm run build && npm run build:test", "bun install --no-save"]);
  assert.match(native[2] ?? "", /for test_file in test\/\*\.test\.ts; do\n +bun test /u);
  assert.equal(native.length, 3);
});

test("the npm legs of Deep CI run at full depth and the Bun legs at quick depth", () => {
  const { matrix } = deep.jobs.deep.strategy;
  const [, name, quick] = /^ {6}PM_TEST_DEPTH: \$\{\{ matrix\.([\w-]+) == '(\w+)' && 'quick' \|\| 'full' \}\}$/m.exec(deepSource) ?? [];
  // GitHub reads an unknown matrix name as empty, and every leg would keep the full depth.
  assert.ok(Object.hasOwn(matrix, String(name)), `the matrix has no list named ${name}`);
  assert.equal(name, "runner");
  assert.deepEqual(matrix.runner.filter(runner => runner === quick), ["bun"]);
});

test("release gates retain four exact 100 percent thresholds across the complete source inventory", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    coverageGate: Record<string, unknown>;
  };
  assert.deepEqual(manifest.coverageGate, {
    sources: ["."],
    tests: ["test/*.test.ts"],
    thresholds: { lines: 100, statements: 100, branches: 100, functions: 100 },
    ignore: [],
  });
});

test("Quick coverage merge consumes all three archived receipts and keeps the timing summary", {
  skip: process.platform === "win32" && "The workflow shell runs in Ubuntu Bash",
}, t => {
  const merge = workflow.jobs.release.steps.find(step => step.id === "merge-coverage");
  assert.equal(merge?.shell, "bash");
  assert.ok(merge?.run);
  for (const scenario of ["success", "coverage failure", "context mismatch"] as const) {
    const root = mkdtempSync(join(tmpdir(), "pm-ci-merge-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const context = ["fixture-head", execFileSync("pwd", ["-P"], { cwd: root, encoding: "utf8" }).trim(), "v26.14.0"];
    const summary = join(root, "summary");
    const output = join(root, "output");
    mkdirSync(join(root, "coverage"));
    for (const shard of [1, 2, 3]) {
      const fixture = join(root, `fixture-${shard}`);
      const download = join(root, "node26-coverage", `node26-coverage-${shard}`);
      mkdirSync(fixture);
      mkdirSync(download, { recursive: true });
      const receipt = scenario === "context mismatch" && shard === 3 ? ["wrong-head", ...context.slice(1)] : context;
      writeFileSync(join(fixture, "context"), receipt.join("\n") + "\n");
      writeFileSync(join(fixture, "test-count"), `${shard}\n`);
      writeFileSync(join(fixture, "v8.json"), `shard ${shard}\n`);
      execFileSync("tar", ["-czf", join(download, "coverage.tar.gz"), "-C", fixture, "."]);
    }
    const stubs = `
      git() { [[ "$*" == "rev-parse HEAD" ]] && echo fixture-head; }
      node() {
        case "$*" in
          --version) echo v26.14.0 ;;
          'scripts/coverage-gate.ts --report-only') echo report-only > coverage/report; return "$COVERAGE_STATUS" ;;
          *) return 99 ;;
        esac
      }
    `;
    const result: SpawnSyncReturns<string> = spawnSync("bash", ["-eo", "pipefail", "-c", stubs + merge.run], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output,
        GATE_STARTED: String(Math.floor(Date.now() / 1000)), COVERAGE_STATUS: scenario === "coverage failure" ? "42" : "0",
      },
    });
    if (scenario === "context mismatch") {
      assert.equal(result.status, 1, result.stderr);
      assert.doesNotMatch(result.stdout, /coverage collected/u);
      continue;
    }
    assert.equal(result.status, scenario === "success" ? 0 : 42, result.stderr);
    assert.match(result.stdout, /coverage collected from 6 tests across all three shards/u);
    for (const shard of [1, 2, 3]) {
      assert.equal(readFileSync(join(root, "coverage/v8", `${shard}-v8.json`), "utf8"), `shard ${shard}\n`);
    }
    assert.equal(readFileSync(join(root, "coverage/report"), "utf8"), "report-only\n");
    const timings = readFileSync(summary, "utf8");
    assert.match(timings, /Typecheck, build, docstrings, lint, duplication and privacy: \d+s/u);
    assert.match(timings, /Unpack receipts from 6 tests: \d+s/u);
    if (scenario === "success") {
      assert.match(timings, /Exact all-source coverage merge: \d+s/u);
      assert.match(readFileSync(output, "utf8"), /^started=\d+\n$/u);
    } else {
      assert.doesNotMatch(timings, /Exact all-source coverage merge/u);
    }
  }
});
