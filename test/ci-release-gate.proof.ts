/** Run the pinned composite action against disposable npm and Bun packages. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { parseDocument } from "yaml";

const actionDirectory = process.argv[2];
assert.ok(actionDirectory, "Supply the release-gate directory from the pinned pm-ops commit");
const actionPath = resolve(actionDirectory);
const document = parseDocument(readFileSync(join(actionPath, "action.yml"), "utf8"), { uniqueKeys: true });
assert.deepEqual(document.errors, []);
const action = document.toJS() as {
  inputs: { mode: { default: string } };
  runs: { using: string; steps: { shell: string; run: string }[] };
};
assert.equal(action.runs.using, "composite");
assert.equal(action.runs.steps.length, 1);
const [step] = action.runs.steps;
assert.equal(step.shell, "bash");

const fixture = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { TMPDIR, TMP, TEMP, NPM_CONFIG_CACHE, BUN_INSTALL_CACHE_DIR, GATE_STATUS } = process.env;
for (const path of [TMPDIR, NPM_CONFIG_CACHE, BUN_INSTALL_CACHE_DIR, "dist", "coverage"]) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "witness"), "fixture");
}
writeFileSync("receipt.json", JSON.stringify({ TMPDIR, TMP, TEMP, NPM_CONFIG_CACHE, BUN_INSTALL_CACHE_DIR }));
process.exitCode = Number(GATE_STATUS);
`;

for (const [manager, script] of [
  ["npm", "release:check:before-coverage"],
  ["npm", "release:check:after-coverage"],
  ["npm", "release:check"],
  ["bun", "release:check"],
]) {
  const command = `${manager} run ${script}`;
  for (const exitCode of [0, 42]) {
    test(`${command} reclaims scratch and preserves artifacts on exit ${exitCode}`, t => {
      const root = mkdtempSync(join(tmpdir(), "pm-github-gate-proof-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const checkout = join(root, "checkout");
      const runner = join(root, "runner");
      const inheritedTemp = join(runner, "sibling-temp");
      const inheritedNpm = join(root, "inherited-npm");
      const inheritedBun = join(root, "inherited-bun");
      for (const path of [inheritedTemp, inheritedNpm, inheritedBun]) {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "sentinel"), "keep");
      }
      mkdirSync(join(root, "home"));
      mkdirSync(join(checkout, "dist"), { recursive: true });
      mkdirSync(join(checkout, "coverage", "v8"), { recursive: true });
      writeFileSync(join(checkout, "dist", "previous-build"), "build");
      writeFileSync(join(checkout, "coverage", "v8", "1-receipt.json"), "coverage");
      writeFileSync(join(checkout, "package.json"), JSON.stringify({ scripts: { [script]: "node fixture.mjs" } }));
      writeFileSync(join(checkout, "fixture.mjs"), fixture);

      const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
        cwd: checkout,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          NODE_OPTIONS: process.env.NODE_OPTIONS,
          HOME: join(root, "home"),
          PM_TELEMETRY_DISABLED: "1",
          PM_SENTRY_DISABLED: "1",
          RUNNER_TEMP: runner,
          GITHUB_ACTION_PATH: actionPath,
          PM_RELEASE_GATE_MODE: action.inputs.mode.default,
          PM_RELEASE_GATE_COMMAND: command,
          GATE_STATUS: String(exitCode),
          TMPDIR: inheritedTemp,
          TMP: inheritedTemp,
          TEMP: inheritedTemp,
          NPM_CONFIG_USERCONFIG: devNull,
          NPM_CONFIG_CACHE: inheritedNpm,
          BUN_INSTALL_CACHE_DIR: inheritedBun,
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status, exitCode, result.stderr);
      const receipt = JSON.parse(readFileSync(join(checkout, "receipt.json"), "utf8")) as Record<string, string>;
      const scratch = receipt.TMPDIR;
      assert.equal(dirname(scratch), runner);
      assert.notEqual(scratch, inheritedTemp);
      assert.equal(receipt.TMP, scratch);
      assert.equal(receipt.TEMP, scratch);
      assert.equal(receipt.NPM_CONFIG_CACHE, join(scratch, "npm-cache"));
      assert.equal(receipt.BUN_INSTALL_CACHE_DIR, join(scratch, "bun-cache"));
      assert.deepEqual(readdirSync(runner), ["sibling-temp"]);
      for (const path of [inheritedTemp, inheritedNpm, inheritedBun]) {
        assert.deepEqual(readdirSync(path), ["sentinel"]);
        assert.equal(readFileSync(join(path, "sentinel"), "utf8"), "keep");
      }
      for (const artifact of ["dist", "coverage"]) {
        assert.equal(readFileSync(join(checkout, artifact, "witness"), "utf8"), "fixture");
      }
      assert.equal(readFileSync(join(checkout, "dist", "previous-build"), "utf8"), "build");
      assert.equal(readFileSync(join(checkout, "coverage", "v8", "1-receipt.json"), "utf8"), "coverage");
      const summaries = result.stdout.split("\n").filter(line => line.startsWith("CI release gate storage "));
      assert.equal(summaries.length, 1);
      assert.ok(summaries[0].startsWith(`CI release gate storage ${manager} `));
      assert.match(summaries[0], /scratch_bytes=\d{1,20} scratch_inodes=\d{1,20} free_before_bytes=\d{1,20} free_before_inodes=\d{1,20} free_after_bytes=\d{1,20} free_after_inodes=\d{1,20}$/u);
    });
  }
}
