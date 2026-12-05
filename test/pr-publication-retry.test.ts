/** Replay the exact reusable publication and CI handoff steps on a bare remote. */
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bash, command, repoRoot, shell, sync, workflow } from "./helpers/closeout-workflow.ts";

const helper = join(repoRoot, ".github/scripts/pr-publication.sh");
const publication = (kind: string) => `Commit gated ${kind} changes and open review PR`;
const disarm = "Disarm previous closeout auto-merge";
const cleanup = "Disarm closeout auto-merge on unsuccessful landing";
const sourceFor = { sync, closeout: workflow } as const;

test("PR retry structural: every publication and closeout revocation uses the pinned shared wrapper", () => {
  for (const [kind, definition] of Object.entries(sourceFor)) {
    const load = kind === "sync" ? "Load PR publication helper" : disarm;
    const steps = kind === "sync" ? [publication(kind)] : [publication(kind), disarm, cleanup];
    const rawStep = definition.split("      - name: ").find(part => part.startsWith(load + "\n"));
    assert.ok(rawStep, `${kind} must load one shared helper`);
    assert.match(rawStep, /WORKFLOW_SHA: \$\{\{ job.workflow_sha \}\}/);
    assert.match(shell(load, definition), /raw\.githubusercontent\.com\/unbraind\/pm-github\/\$\{WORKFLOW_SHA\}\/\.github\/scripts\/pr-publication\.sh/);
    for (const name of steps) {
      const script = shell(name, definition);
      assert.match(script, /source "\$\{RUNNER_TEMP\}\/pm-github-pr-publication\.sh"/, name);
      // The sole direct gh call allowed in these steps configures Git, not PRs.
      assert.doesNotMatch(script.replace(/^gh auth setup-git$/m, ""), /\bgh\b/g, name);
      if (name === publication(kind)) {
        assert.match(script, /publish_owned_pr/);
        assert.match(script, /close_own_open_pr/);
      } else assert.match(script, /disarm_closeout_prs/);
    }
  }
  const shared = readFileSync(helper, "utf8");
  assert.equal(shared.match(/\bgh "\$\{pr_args\[@\]\}"/g)?.length, 1);
  assert.doesNotMatch(shared, /^\s*[^#\n]*\bgh\s+(pr|api\s+graphql)\b/m);
  for (const operation of [/pr_retry .* pr list/, /pr_retry .* pr "\$pr_action"/, /pr_retry .* pr close/, /pr_retry .* pr merge/]) {
    assert.match(shared, operation);
  }
});

/** Stage a gated proposal, then allow only local Git and the scripted provider. */
async function replay(t: TestContext, kind: keyof typeof sourceFor, scenario: string) {
  const definition = sourceFor[kind];
  const directory = mkdtempSync(join(tmpdir(), "pr-publication-replay-"));
  const root = join(directory, "caller");
  const remote = join(directory, "remote.git");
  mkdirSync(root);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const branch = kind === "sync" ? "automation/pm-github-sync" : "pm-github/closeout";
  const noOp = ["no-op-504", "close-comment-applied"].includes(scenario);
  const revocation = ["early-504", "early-forbidden", "disarm-applied"].includes(scenario);
  const existing = /^(edit|close-comment|no-op|early|disarm)/.test(scenario);
  const env = { ...process.env, RUNNER_TEMP: directory, PATH: directory + ":" + process.env.PATH,
    REPLAY_CASE: scenario, SYNC_BRANCH: branch, REPOSITORY: "acme/widgets", CALLING_REPOSITORY: "acme/widgets",
    DEFAULT_BRANCH: "trunk", SYNC_LEASE: "", PM_SYNC_TRACKER: "tracker", CLOSEOUT_CLOSED: noOp ? "0" : "1",
    CI_WORKFLOWS: "ci.yml", GITHUB_ENV: join(directory, "job-env"), GITHUB_OUTPUT: join(directory, "outputs"),
    GITHUB_STEP_SUMMARY: join(directory, "summary"), WORKFLOW_SHA: "a".repeat(40), HELPER_PATH: helper,
    FIXTURE_NODE: process.execPath, FIXTURE_GH: join(import.meta.dirname, "helpers/scripted-publication-gh.ts"),
    PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" };
  const git = (...args: string[]) => command(root, "git", args, env);
  git("init", "--bare", remote);
  git("init", "-b", "trunk");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(root, "tracker/items"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  const item = "tracker/items/item.toon";
  writeFileSync(join(root, item), "before\n");
  writeFileSync(join(root, ".github/workflows/ci.yml"), "on: workflow_dispatch\n");
  git("add", "--", item, ".github/workflows/ci.yml");
  git("commit", "-qm", "Caller baseline");
  git("remote", "add", "origin", remote);
  git("push", "origin", "trunk");
  const baseline = git("rev-parse", "HEAD");
  if (existing) {
    git("push", "origin", `HEAD:refs/heads/${branch}`);
    env.SYNC_LEASE = baseline;
    writeFileSync(join(directory, "pr"), JSON.stringify({ title: "Previous proposal", body: "old", open: true, armed: revocation, comments: [] }));
  }
  if (!noOp && !revocation) {
    writeFileSync(join(root, item), "after\n");
    git("add", "--", item);
  }
  writeFileSync(join(directory, "pm-github-sync-scope.sh"), `
tracker_scope=(tracker)
sync_scope=(tracker)
verify_changelog_policy() { :; }
gate_sync_change() { :; }
gate_closeout_text() { :; }
restore_sync_setup() { :; }
check_sync_scope() { :; }
`);
  writeFileSync(join(directory, "pm-github-sync-commit-paths"), item + "\0");
  writeFileSync(join(directory, "pm-github-closeout-title"), "Fixture closeout title\n");
  writeFileSync(join(directory, "pm-github-sync-pr.md"), "Fixture closeout body\n");
  if (existsSync(helper)) copyFileSync(helper, join(directory, "pm-github-pr-publication.sh"));
  for (const [name, script] of Object.entries({
    gh: 'exec "$FIXTURE_NODE" "$FIXTURE_GH" "$@"',
    sleep: 'printf "%s\\n" "$1" >> "$RUNNER_TEMP/sleeps"',
    curl: '[[ "${!#}" == "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/pr-publication.sh" ]] && cp -- "$HELPER_PATH" "$RUNNER_TEMP/pm-github-pr-publication.sh"',
  })) {
    const file = join(directory, name);
    writeFileSync(file, "#!/usr/bin/env bash\n" + script + "\n");
    chmodSync(file, 0o755);
  }
  writeFileSync(env.GITHUB_ENV, "");
  const steps = revocation ? [disarm] : [publication(kind), "Dispatch caller CI and report parked runs", "Confirm caller CI registration and summarize handoff"];
  const result = await bash(steps.map(name => `(
set -a
source "$GITHUB_ENV"
set +a
if [[ "${name}" == "${steps[0]}" || "\${SYNC_PUBLISHED:-false}" == true ]]; then
${shell(name, definition)}
fi
)`).join("\n"), root, env);
  if (scenario === "early-forbidden") {
    const finalizer = await bash('set -a\nsource "$GITHUB_ENV"\nset +a\n' + shell(cleanup, definition), root, env);
    assert.equal(finalizer.code, 0, finalizer.out);
  }
  const read = (file: string) => existsSync(join(directory, file)) ? readFileSync(join(directory, file), "utf8").trim() : "";
  const publishedHead = git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  assert.equal(git("ls-remote", "origin", "refs/heads/trunk").split("\t")[0], baseline);
  assert.doesNotMatch(result.out, /synthetic-private/);
  return { ...result, baseline, publishedHead, head: git("rev-parse", "HEAD"), calls: read("calls").split("\n"),
    sleeps: read("sleeps"), handoff: read("outputs"), receipt: read("job-env"),
    pr: read("pr") ? JSON.parse(read("pr")) as { armed: boolean; open: boolean; comments: unknown[] } : undefined };
}

const successes = [
  ["first-504", "list,list,create,list,dispatch"],
  ["edit-504", "list,edit,list,edit,list,dispatch"],
  ["edit-applied", "list,edit,list,list,dispatch"],
  ["create-applied", "list,create,list,list,dispatch"],
  ["create-502", "list,create,list,create,list,dispatch"],
  ["second-504", "list,create,list,list,dispatch"],
  ["timeout", "list,create,list,list,dispatch"],
  ["rate", "list,list,create,list,dispatch"],
] as const;
for (const kind of ["sync", "closeout"] as const) {
  for (const [scenario, calls] of successes) test(`PR retry replay: ${kind} ${scenario} hands off the owned pushed PR`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.publishedHead, r.head);
    assert.notEqual(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, calls.split(","));
    assert.equal(r.sleeps, scenario === "rate" ? "7" : "1");
    assert.match(r.receipt, /SYNC_PR_NUMBER=7\nSYNC_PUBLISHED=true/);
    assert.match(r.handoff, /pr-url=https:\/\/github.com\/acme\/widgets\/pull\/7/);
    assert.match(r.handoff, /ci-confirmation=confirmed/);
    assert.match(r.handoff, /actions\/runs\/99/);
  });
  for (const [scenario, calls, error] of [
    ["exhaust", ["list", "list", "list", "list"], /Initial owned PR lookup failed after 4 attempt\(s\).*retry budget exhausted.*HTTP 504/],
    ["wait-budget", ["list"], /Initial owned PR lookup failed after 1 attempt\(s\).*retry budget exhausted.*rate-limited/],
    ["forbidden", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*Correct the refusal before rerunning/],
    ["invalid", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 422.*Correct the refusal before rerunning/],
    ["replaced-final", ["list", "create", "list"], /Cannot resolve the owned automation PR number/],
    ["wrong-final", ["list", "create", "list"], /Cannot verify the owned automation PR at the expected head/],
    ["edit-drift", ["list", "edit", "list"], /Cannot verify the owned automation PR at the expected head/],
  ] as const) test(`PR retry replay: ${kind} ${scenario} refuses to hand off or alter the pushed branch`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, error);
    assert.ok(r.out.includes(`Pushed head ${r.head} was left in place.`), r.out);
    assert.match(r.out, /[Rr]erun/);
    assert.equal(r.publishedHead, r.head);
    assert.notEqual(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, calls);
    assert.equal(r.sleeps, scenario === "exhaust" ? "1\n2\n4" : scenario === "edit-drift" ? "1" : "");
    assert.equal(r.receipt, "");
    assert.equal(r.handoff, "");
  });
  for (const scenario of ["no-op-504", "close-comment-applied"]) test(`PR retry replay: ${kind} ${scenario} closes once without dispatch`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, scenario === "no-op-504" ? ["list", "list", "close"] : ["list", "close", "list", "close"]);
    assert.equal(r.pr?.open, false);
    assert.equal(r.pr.comments.length, 1);
    assert.equal(r.handoff, "");
  });
}
for (const scenario of ["early-504", "disarm-applied"]) test(`PR retry replay: closeout ${scenario} revokes the previous request`, async t => {
  const r = await replay(t, "closeout", scenario);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.calls, scenario === "early-504" ? ["early", "early", "merge"] : ["early", "merge", "list"]);
  assert.equal(r.pr?.armed, false);
  assert.equal(r.publishedHead, r.baseline);
});

test("PR retry replay: closeout definitive early refusal is not retried by cleanup", async t => {
  const r = await replay(t, "closeout", "early-forbidden");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Closeout open PR lookup failed after 1 attempt\(s\).*HTTP 403/);
  assert.deepEqual(r.calls, ["early"]);
  assert.equal(r.pr?.armed, true);
  assert.equal(r.publishedHead, r.baseline);
});
