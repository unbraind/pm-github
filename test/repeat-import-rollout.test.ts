import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

const checker = fileURLToPath(new URL("./acceptance/repeat-import-rollout.ts", import.meta.url));
const releasePin = "e2935041a74e4b31938504a0e57d207aa1a427bb";
const workflowRepo = "unbraind/pm-github/.github/workflows";

/** Run the checker through its CLI with a fresh environment and no GitHub credentials. */
function runChecker(...args: string[]) {
  return spawnSync(process.execPath, [checker, "pm-rl", ...args], {
    encoding: "utf8",
    env: { PATH: "", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
  });
}

/** Make a caller checkout with the released workflow references and the given exclusions. */
function callerFixture(t: TestContext, exclusions: string[] = [], syncPin = releasePin) {
  const directory = mkdtempSync(join(tmpdir(), "pm-repeat-import-rollout-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, ".github");
  mkdirSync(join(config, "workflows"), { recursive: true });
  for (const [kind, pin] of [["sync", syncPin], ["closeout", releasePin]]) {
    const file = `pm-github-${kind}.yml`;
    writeFileSync(join(config, "workflows", file),
      `jobs:\n  gated-${kind}:\n    uses: ${workflowRepo}/${file}@${pin} # pm-github 2026.11.28\n`);
  }

  writeFileSync(join(config, "dependabot.yml"), stringify({
    version: 2,
    updates: [{
      "package-ecosystem": "github-actions",
      directory: "/",
      groups: {
        "pm-github-workflows": {
          patterns: ["unbraind/pm-github/*"],
          "exclude-patterns": exclusions,
        },
      },
    }],
  }));
  return directory;
}

test("the rollout checker rejects the previous PR head before fetching caller files", () => {
  const result = runChecker("aa1672ea60012a6d7c20f8696f34c914bf4ef385");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /pm-rl must be checked at its recorded rollout commit/);
});

test("the rollout checker rejects a workflow pin for a different release", (t) => {
  const directory = callerFixture(t, [], "3e453a856a0327acf6cc241ad6a15179b5ee9c54");
  const result = runChecker("--local", directory);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /AssertionError.*pm-github-sync\.yml/);
});

for (const exclusion of [
  "unbraind/pm-github/*",
  "Unbraind/*/workflows/*",
  `${workflowRepo}/pm-github-sync.yml`,
  `${workflowRepo}/pm-github-closeout.yml`,
]) {
  test(`the rollout checker rejects a matching Dependabot exclusion ${exclusion}`, (t) => {
    const result = runChecker("--local", callerFixture(t, [exclusion]));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Dependabot must include .* without a matching exclude-pattern/);
  });
}

test("the rollout checker permits unrelated and literal Dependabot exclusions", (t) => {
  const result = runChecker("--local", callerFixture(t, ["actions/*", `${workflowRepo}/pm-github-?ync.yml`]));
  assert.equal(result.status, 0, result.stderr);
});
