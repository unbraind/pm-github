/** Execute the workflow's conflict projection; source/local text never enters the PR body. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { scopeFixtureEnvironment } from "./helpers/workflow-changelog-probe.ts";

test("sync PR includes title/state conflicts from the pre-apply plan without quoting titles", () => {
  const workflow = readFileSync(new URL("../.github/workflows/pm-github-sync.yml", import.meta.url), "utf8");
  const commands = workflow.split("\n").filter(line => line.trim().startsWith("jq -r ") && line.includes("pm-github-import-conflicts.md"));
  assert.ok(commands.length >= 1);
  const command = commands.map(line => line.trim()).join("\n");
  const directory = mkdtempSync(join(tmpdir(), "import-conflicts-"));
  try {
    writeFileSync(join(directory, "pm-github-import.json"), JSON.stringify({ plan: [
      { issue: 1, identity: { title_conflict: true }, title: "Do not publish this text" },
      { issue: 2, identity: { conflict: { local: "open", github: "closed" } } },
      { issue: 3, identity: { title_conflict: true, conflict: {} } },
      { issue: 4, identity: {} },
    ], identity_conflicts: [{ code: "ambiguous_legacy_github_identity", item: "Do not publish this item text", candidates: ["Do not publish source references"] }] }));
    const result = spawnSync("bash", ["-euc", command], { env: { ...process.env, RUNNER_TEMP: directory }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const output = readFileSync(join(directory, "pm-github-import-conflicts.md"), "utf8");
    assert.match(output, /Issue #1: title differs/);
    assert.match(output, /Issue #2: state differs/);
    assert.match(output, /Issue #3: title differs.*state differs/);
    assert.doesNotMatch(output, /Issue #4|Do not publish/);
    assert.match(output, /ambiguous_legacy_github_identity: 1 item\(s\).*preserved/);
    assert.match(workflow, /cat "\$\{RUNNER_TEMP\}\/pm-github-import-conflicts.md"/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("No-diff sync reports safe preview conflicts without a review PR", () => {
  const workflow = parse(readFileSync(new URL("../.github/workflows/pm-github-sync.yml", import.meta.url), "utf8")) as {
    jobs: { sync: { steps: { name: string; run: string }[] } };
  };
  const script = Object.values(workflow.jobs).flatMap(job => job.steps).find(step => step.name === "Commit gated sync changes and open review PR")!.run;
  const directory = mkdtempSync(join(tmpdir(), "import-conflicts-summary-"));
  try {
    writeFileSync(join(directory, "gh"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNNER_TEMP/gh-calls"\n[ "$1 $2" = "api repos/o/r/pulls" ] || exit 99\nprintf "[]"\n', { mode: 0o755 });
    writeFileSync(join(directory, "curl"), '#!/bin/sh\ncat -- "$PR_PUBLISHER"\n', { mode: 0o755 });
    const summary = join(directory, "summary");
    writeFileSync(summary, "");
    writeFileSync(join(directory, "pm-github-sync-scope.sh"), `
tracker_scope=(tracker)
verify_changelog_policy() { :; }
gate_sync_change() { :; }
restore_sync_setup() { :; }
git() { [[ "$*" == "diff --cached --quiet -- tracker" || "$*" == "diff --cached --quiet -- CHANGELOG.md" ]]; }
`);
    const scope = { ...process.env, ...scopeFixtureEnvironment(directory), PATH: directory + ":" + process.env.PATH, WORKFLOW_SHA: "a".repeat(40),
      PR_PUBLISHER: fileURLToPath(new URL("../.github/scripts/pr-publication.sh", import.meta.url)), SYNC_LEASE: "", RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary, REPOSITORY: "o/r", SYNC_BRANCH: "sync", DEFAULT_BRANCH: "main" };
    const conflicts = join(directory, "pm-github-import-conflicts.md");
    for (const text of ["", "- Issue #7: title differs (curated title preserved)\n"]) {
      writeFileSync(conflicts, text);
      const result = spawnSync("bash", ["-euc", script], { env: scope, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no PR is needed/);
      assert.equal(readFileSync(summary, "utf8"), text ? `\n### Import conflicts for review\n\n${text}` : "");
    }
    const calls = readFileSync(join(directory, "gh-calls"), "utf8").trim().split("\n");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.startsWith("api repos/o/r/pulls --method GET --paginate ")));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
