/** Replay the exact reusable publication and CI handoff steps on a bare remote. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bash, command, repoRoot, shell, sync, workflow } from "./helpers/closeout-workflow.ts";

const helper = join(repoRoot, ".github/scripts/pr-publication.sh");
const publication = (kind: string) => `Commit gated ${kind} changes and open review PR`;
const disarm = "Disarm previous closeout auto-merge";
const cleanup = "Disarm closeout auto-merge on unsuccessful landing";
const sourceFor = { sync, closeout: workflow } as const;

const inlineCleanup = /# BEGIN inline PR cleanup[\s\S]*?# END inline PR cleanup\./;

test("PR retry structural: every publication and closeout revocation uses the pinned shared wrapper", () => {
  for (const [kind, definition] of Object.entries(sourceFor)) {
    const steps = kind === "sync" ? [publication(kind)] : [publication(kind), disarm, cleanup];
    const helperSources = definition.split("\n").filter(line =>
      /^\s*source\s/.test(line) && /publication[_-]library|pr-publication|\/dev\/stdin/.test(line));
    const sharedAliases = definition.split("\n").filter(line => line.trim() === "run: *closeout_disarm");
    assert.deepEqual(helperSources.map(line => line.trim()), steps.slice(sharedAliases.length).map(() => 'source /dev/stdin <<< "${publication_library}"'));
    for (const name of steps) {
      const rawStep = definition.split("      - name: ").find(part => part.startsWith(name + "\n"));
      assert.ok(rawStep, name);
      assert.match(rawStep, /WORKFLOW_SHA: \$\{\{ job.workflow_sha \}\}/);
      const script = shell(name, definition);
      assert.match(script, /raw\.githubusercontent\.com\/unbraind\/pm-github\/\$\{WORKFLOW_SHA\}\/\.github\/scripts\/pr-publication\.sh/);
      const digest = createHash("sha256").update(readFileSync(helper)).digest("hex");
      const lines = script.split("\n");
      const source = lines.indexOf('source /dev/stdin <<< "${publication_library}"');
      assert.ok(source >= 3, name);
      assert.deepEqual(lines.slice(source - 3, source), [
        "publication_digest=\"$(printf '%s\\n' \"${publication_library}\" | command -p sha256sum)\" || helper_cleanup_fallback",
        `[[ "\${publication_digest%% *}" == "${digest}" ]] ||`,
        '  { echo "::error::The PR publication helper did not match its pinned digest."; helper_cleanup_fallback; }',
      ], name);
      // Git setup and the inline emergency path do not publish or edit PRs.
      assert.doesNotMatch(script.replace(inlineCleanup, "").replace(/^gh auth setup-git$/m, ""), /\bgh\b/g, name);
      if (name === publication(kind)) {
        assert.match(script, /publish_owned_pr/);
        assert.match(script, /close_own_open_pr/);
      } else assert.match(script, /disarm_closeout_prs/);
    }
  }
  const shared = readFileSync(helper, "utf8");
  assert.match(shared, /output=.*pr_exec "\$time_left" "\$\{pr_args\[@\]\}"/);
  assert.equal(shared.match(/timeout --signal=KILL (?:15|5|1)s gh "\$@"/g)?.length, 3);
  assert.doesNotMatch(shared, /^\s*[^#\n]*\bgh\s+(pr|api\s+graphql)\b/m);
  for (const operation of [/pr_retry .* api "repos\/\$REPOSITORY\/pulls" --method GET --paginate/, /pr_retry .* pr view/, /pr_retry .* pr "\$pr_action"/, /pr_retry .* pr close/, /pr_retry .* pr merge/]) {
    assert.match(shared, operation);
  }
});

test("PR retry structural: all helper-loading cleanup paths keep a local fallback on download and digest failure", () => {
  const fallbacks = new Set<string>();
  let count = 0;
  for (const [kind, definition] of Object.entries(sourceFor)) {
    const steps = kind === "sync" ? [publication(kind)] : [publication(kind), disarm, cleanup];
    for (const name of steps) {
      const script = shell(name, definition);
      const fallback = inlineCleanup.exec(script)?.[0];
      assert.ok(fallback, name);
      fallbacks.add(fallback.split("\n").filter(Boolean).join("\n"));
      count++;
      assert.doesNotMatch(fallback, /\b(?:curl|wget|source)\b/);
      assert.match(fallback, /cleanup_pr_api "repos\/\$repo\/pulls" --method GET --paginate/);
      assert.match(fallback, /disablePullRequestAutoMerge\(input: \{pullRequestId: \$id\}\)/);
      assert.match(fallback, /closePullRequest\(input: \{pullRequestId: \$id\}\)/);
      assert.match(fallback, /::error title=PR_CLEANUP_DISARM::/);
      assert.equal(fallback.match(/\bgh api\b/g)?.length, 1, name);
      assert.match(script, /helper_cleanup_fallback\(\) \{[\s\S]*?cleanup_owned_prs_inline [^\n]+ disarm[\s\S]*?\n  exit 1\n\}/);
      if (name === publication(kind)) assert.match(script, /cleanup_owned_prs_inline [^\n]+ close "\$DEFAULT_BRANCH" "\$SYNC_LEASE"/);
      assert.match(script, /publication_library="\$\(curl[^\n]*\n[^\n]*\)" \|\|\n\s+\{[^\n]*helper_cleanup_fallback; \}/, name);
      assert.match(script, /publication_digest="\$\(.*\)" \|\| helper_cleanup_fallback\n.*\|\|\n\s+\{[^\n]*helper_cleanup_fallback; \}/, name);
    }
  }
  assert.equal(count, 4);
  assert.equal(fallbacks.size, 1, "inline safety behavior must be identical across the four loading steps");
});

test("PR retry structural: one status and diagnostic classification preserves refusal precedence", async () => {
  const cases: ReadonlyArray<readonly [string, string, string, number, string, string]> = [
    ["408", "", "", 1, "Request Timeout", "transient"],
    ["500", "", "", 1, "", "transient"],
    ["502", "", "", 1, "", "transient"],
    ["503", "", "", 1, "", "transient"],
    ["504", "", "", 1, "", "transient"],
    ["", "", "", 124, "", "transient"],
    ["", "", "", 137, "", "transient"],
    ["", "", "", 1, "context deadline exceeded", "transient"],
    ["", "", "", 1, 'Post "https://api.github.com/graphql": EOF', "transient"],
    ["", "", "", 1, "dial tcp: connect: connection refused", "transient"],
    ["", "", "", 1, "error connecting to api.github.com", "transient"],
    ["", "", "", 1, "lookup api.github.com: no such host", "transient"],
    ["200", "", "", 1, "GraphQL: Internal server error", "transient"],
    ["403", "", "", 1, "You have exceeded a secondary rate limit", "rate"],
    ["403", "7", "", 1, "Forbidden", "rate"],
    ["403", "", "0", 1, "Forbidden", "rate"],
    ["429", "7", "", 1, "", "rate"],
    ["403", "7", "0", 1, "Resource not accessible by integration; rate limit exceeded", "permission"],
    ["403", "7", "0", 1, "GitHub Actions is not permitted to create or approve pull requests", "permission"],
    ["403", "", "", 1, "Forbidden (did not time out)", "refused"],
    ["422", "", "", 1, "Unprocessable Entity: secondary rate limit", "refused"],
    ["200", "", "", 1, "GraphQL: Body is too long", "body"],
    ["", "", "", 1, "unknown diagnostic", "unknown"],
  ];
  const quote = (value: string | number) => "'" + String(value).replaceAll("'", "'\\''") + "'";
  const result = await bash(['source "$PUBLICATION_HELPER"', ...cases.map(c =>
    `pr_failure_class ${c.slice(0, -1).map(quote).join(" ")}; printf '\\n'`)].join("\n"), repoRoot,
  { ...process.env, PUBLICATION_HELPER: helper });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(result.stdout.trim().split("\n"), cases.map(cell => cell[5]));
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
  const noOp = scenario.startsWith("fallback-noop-") || ["no-op-504", "close-comment-applied", "close-retargeted"].includes(scenario);
  const revocation = /^fallback-(early|final|disarm)-/.test(scenario) || ["early-504", "early-forbidden", "early-exhaust", "early-paginated", "early-transport", "early-rate-wait",
    "disarm-applied", "disarm-retargeted", "disarm-multiple", "disarm-multiple-rate", "load-failure"].includes(scenario);
  const existing = noOp || revocation || scenario.startsWith("edit");
  const env = { ...process.env, RUNNER_TEMP: directory, PATH: directory + ":" + process.env.PATH,
    REPLAY_CASE: scenario, PR_CLEANUP_BRANCH: branch, SYNC_BRANCH: branch, REPOSITORY: "acme/widgets", CALLING_REPOSITORY: "acme/widgets",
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
    writeFileSync(join(directory, "pr"), JSON.stringify({ title: "Previous proposal", body: "old", open: true, armed: revocation || scenario.startsWith("fallback-noop-"), comments: [] }));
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
  const downloadedFixture = join(directory, "served-publication-helper");
  writeFileSync(downloadedFixture, readFileSync(helper));
  const loaderEnv = { ...env, HELPER_PATH: downloadedFixture };
  writeFileSync(join(directory, "pm-github-pr-publication.sh"), "# Untrusted stale cache from another step\n");
  for (const [name, script] of Object.entries({
    gh: 'exec "$FIXTURE_NODE" "$FIXTURE_GH" "$@"',
    sleep: 'printf "%s\\n" "$1" >> "$RUNNER_TEMP/sleeps"',
    curl: '[[ "${!#}" == "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/pr-publication.sh" ]] || exit 99\n'
      + 'if [[ "$REPLAY_CASE" == load-failure && ! -f "$RUNNER_TEMP/download" ]]; then touch "$RUNNER_TEMP/download"; exit 22; fi\n'
      + 'if [[ "$REPLAY_CASE" == fallback-* && "$REPLAY_CASE" != *-tampered ]]; then printf "fail\\n" >> "$RUNNER_TEMP/download"; exit 22; fi\n'
      + 'printf "load\\n" >> "$RUNNER_TEMP/download"\n'
      + 'cat -- "$HELPER_PATH"',
  })) {
    const file = join(directory, name);
    writeFileSync(file, "#!/usr/bin/env bash\n" + script + "\n");
    chmodSync(file, 0o755);
  }
  writeFileSync(env.GITHUB_ENV, "");
  if (scenario === "tampered-download" || scenario.endsWith("-tampered")) {
    const earlierStep = await bash('printf "# Modified between steps\\n" >> "$HELPER_PATH"', root, loaderEnv);
    assert.equal(earlierStep.code, 0, earlierStep.out);
  }
  const steps = revocation ? [scenario.startsWith("fallback-final-") ? cleanup : disarm] : [publication(kind), "Dispatch caller CI and report parked runs", "Confirm caller CI registration and summarize handoff"];
  const result = await bash(steps.map(name => `(
set -a
source "$GITHUB_ENV"
set +a
if [[ "${name}" == "${steps[0]}" || "\${SYNC_PUBLISHED:-false}" == true ]]; then
${shell(name, definition)}
fi
)`).join("\n"), root, loaderEnv);
  if ((kind === "closeout" && scenario === "create-wait-budget-applied") || ["early-forbidden", "early-exhaust", "early-rate-wait", "early-transport", "disarm-multiple", "disarm-multiple-rate", "load-failure"].includes(scenario)) {
    const finalizer = await bash('set -a\nsource "$GITHUB_ENV"\nset +a\n' + shell(cleanup, definition), root, loaderEnv);
    assert.equal(finalizer.code, 0, finalizer.out);
  }
  const read = (file: string) => existsSync(join(directory, file)) ? readFileSync(join(directory, file), "utf8").trim() : "";
  const publishedHead = git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  assert.equal(git("ls-remote", "origin", "refs/heads/trunk").split("\t")[0], baseline);
  assert.doesNotMatch(result.out, /synthetic-private/);
  return { ...result, baseline, publishedHead, head: git("rev-parse", "HEAD"), calls: read("calls").split("\n"),
    sleeps: read("sleeps"), downloads: read("download"), handoff: read("outputs"), receipt: read("job-env"),
    otherDisarmed: existsSync(join(directory, "disarmed-other")), pr: read("pr") ? JSON.parse(read("pr")) as { armed: boolean; open: boolean; comments: unknown[] } : undefined };
}

const successes = [
  ["first-504", "list,list,create,list,dispatch"],
  ["first-408", "list,list,create,list,dispatch"],
  ["edit-lag", "list,list,edit,list,dispatch"],
  ["final-lag", "list,create,list,list,dispatch"],
  ["edit-504", "list,edit,list,edit,list,dispatch"],
  ["edit-applied", "list,edit,list,list,dispatch"],
  ["create-applied", "list,create,list,list,dispatch"],
  ["create-duplicate", "list,create,list,create,list,list,dispatch"],
  ["create-last-applied", "list,create,list,create,list,create,list,create,list,list,dispatch"],
  ["create-last-wait-applied", "list,create,list,create,list,create,list,create,list,list,dispatch"],
  ["create-502", "list,create,list,create,list,dispatch"],
  ["second-504", "list,create,list,list,dispatch"],
  ["timeout", "list,create,list,list,dispatch"],
  ["rate", "list,list,create,list,dispatch"],
  ["rate-header", "list,list,create,list,dispatch"],
  ["rate-message", "list,list,create,list,dispatch"],
] as const;
for (const kind of ["sync", "closeout"] as const) {
  for (const [scenario, calls] of successes) test(`PR retry replay: ${kind} ${scenario} hands off the owned pushed PR`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.publishedHead, r.head);
    assert.notEqual(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, calls.split(","));
    assert.equal(r.sleeps, ({ rate: "7", "rate-header": "7", "rate-message": "60", "create-last-applied": "1\n2\n4", "create-last-wait-applied": "1\n2\n4\n11" } as Record<string, string>)[scenario] ?? "1");
    assert.equal(r.downloads, "load");
    assert.match(r.receipt, /SYNC_PR_NUMBER=7\nSYNC_PUBLISHED=true/);
    assert.match(r.handoff, /pr-url=https:\/\/github.com\/acme\/widgets\/pull\/7/);
    assert.match(r.handoff, /ci-confirmation=confirmed/);
    assert.match(r.handoff, /actions\/runs\/99/);
  });
  test(`PR retry replay: ${kind} honors an over-budget Retry-After even when create applied`, async t => {
    const r = await replay(t, kind, "create-wait-budget-applied");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /PR create failed after 1 attempt\(s\).*HTTP 503.*Retry-After/);
    assert.ok(r.out.includes(`Pushed head ${r.head} was left in place.`));
    assert.deepEqual(r.calls, ["list", "create"]);
    assert.equal(r.sleeps, "");
    assert.equal(r.publishedHead, r.head);
    assert.equal(r.pr?.open, true);
    assert.equal(r.handoff, "");
    assert.equal(r.receipt.includes("CLOSEOUT_DISARM_NO_RETRY=true"), kind === "closeout");
  });
  for (const [scenario, calls, error] of [
    ["exhaust", ["list", "list", "list", "list"], /Initial owned PR lookup failed after 4 attempt\(s\).*retry budget exhausted.*HTTP 504/],
    ["wait-budget", ["list"], /Initial owned PR lookup failed after 1 attempt\(s\).*retry budget exhausted.*rate-limited/],
    ["forbidden", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*Correct the refusal before rerunning/],
    ["permission-with-rate", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*token requires/],
    ["invalid", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 422.*Correct the refusal before rerunning/],
    ["numeric-receipt", ["list", "create"], /Cannot verify the created PR receipt/],
    ["create-duplicate-wait", ["list", "create", "list", "create"], /HTTP 422.*Retry-After prevents immediate reconciliation/],
    ["create-duplicate-different", ["list", "create", "list", "create", "list"], /An owned PR exists with different publication metadata/],
    ["replaced-final", ["list", "create", "list"], /Cannot resolve the owned automation PR number/],
    ["wrong-final", ["list", "create", "list", "list", "list", "list"], /Cannot verify the owned automation PR at the expected head/],
    ["edit-drift", ["list", "edit", "list", "list", "list", "list"], /Cannot verify the owned automation PR at the expected head/],
  ] as const) test(`PR retry replay: ${kind} ${scenario} refuses to hand off or alter the pushed branch`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, error);
    assert.ok(r.out.includes(`Pushed head ${r.head} was left in place.`), r.out);
    assert.match(r.out, /[Rr]erun/);
    assert.equal(r.publishedHead, r.head);
    assert.notEqual(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, calls);
    assert.equal(r.sleeps, ({ exhaust: "1\n2\n4", "wrong-final": "1\n2\n4", "edit-drift": "1\n1\n2\n4",
      "create-duplicate-different": "1", "create-duplicate-wait": "1" } as Record<string, string>)[scenario] ?? "");
    const cleanupWait = kind === "closeout" && (scenario === "wait-budget" || scenario === "create-duplicate-wait");
    assert.equal(r.receipt, cleanupWait ? "CLOSEOUT_DISARM_NO_RETRY=true" : "");
    assert.equal(r.handoff, "");
  });
  for (const scenario of ["no-op-504", "close-comment-applied"]) test(`PR retry replay: ${kind} ${scenario} closes once without dispatch`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, scenario === "no-op-504" ? ["list", "list", "close"] : ["list", "close", "view", "close"]);
    assert.equal(r.pr?.open, false);
    assert.equal(r.pr.comments.length, 1);
    assert.equal(r.handoff, "");
  });
}
for (const scenario of ["early-504", "disarm-applied", "early-paginated"]) test(`PR retry replay: closeout ${scenario} revokes the previous request`, async t => {
  const r = await replay(t, "closeout", scenario);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.calls, ({ "early-504": ["early", "early", "merge"], "disarm-applied": ["early", "merge", "view"],
    "early-paginated": ["early", "merge"] } as Record<string, string[]>)[scenario]);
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

for (const scenario of ["early-exhaust", "early-transport", "load-failure"]) test(`PR retry replay: closeout cleanup recovers ${scenario}`, async t => {
  const r = await replay(t, "closeout", scenario);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.calls, scenario === "load-failure" ? ["early", "inline-disarm", "early"] : ["early", "early", "early", "early", "early", "merge"]);
  assert.equal(r.pr?.armed, false);
  assert.equal(r.handoff, "");
});
for (const scenario of ["close-retargeted", "disarm-retargeted"]) test(`PR retry replay: closeout detects ${scenario}`, async t => {
  const r = await replay(t, "closeout", scenario);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /owned PR identity changed during reconciliation/);
  assert.deepEqual(r.calls, scenario === "close-retargeted" ? ["list", "close", "view"] : ["early", "merge", "view"]);
  assert.equal(r.pr?.open, true);
  assert.equal(r.handoff, "");
});
test("PR retry replay: a refused closeout PR does not block or repeat revocation of other PRs", async t => {
  const r = await replay(t, "closeout", "disarm-multiple");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Disarm closeout PR failed after 1 attempt\(s\).*HTTP 403/);
  assert.deepEqual(r.calls, ["early", "merge", "merge-other", "early"]);
  assert.match(r.receipt, /CLOSEOUT_DISARM_REFUSED_PRS=7/);
  assert.doesNotMatch(r.receipt, /CLOSEOUT_DISARM_NO_RETRY/);
  assert.equal(r.pr?.armed, true);
  assert.equal(r.otherDisarmed, true);
});

for (const scenario of ["early-rate-wait", "disarm-multiple-rate"]) test(
  `PR retry replay: ${scenario} globally suppresses remaining and finalizer requests`, async t => {
    const r = await replay(t, "closeout", scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /(?:Closeout open PR lookup|Disarm closeout PR) failed after 1 attempt\(s\).*rate-limited/);
    assert.deepEqual(r.calls, scenario === "early-rate-wait" ? ["early"] : ["early", "merge"]);
    assert.match(r.receipt, /CLOSEOUT_DISARM_NO_RETRY=true/);
    assert.doesNotMatch(r.receipt, /CLOSEOUT_DISARM_REFUSED_PRS/);
    assert.equal(r.otherDisarmed, false);
    assert.equal(r.sleeps, "");
  });

for (const kind of ["sync", "closeout"] as const) test(`PR retry replay: ${kind} refuses a helper modified between steps before push`, async t => {
  const r = await replay(t, kind, "tampered-download");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /helper did not match its pinned digest/);
  assert.equal(r.publishedHead, "");
  assert.equal(r.handoff, "");
  assert.deepEqual(r.calls, ["early"]);
});

for (const scenario of ["fallback-early-download", "fallback-final-download", "fallback-early-tampered", "fallback-final-tampered"]) {
  test(`PR retry replay: closeout ${scenario} disarms without downloading code and still fails`, async t => {
    const r = await replay(t, "closeout", scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Inline cleanup disarmed owned PR #7/);
    assert.equal(r.downloads, scenario.endsWith("-tampered") ? "load" : "fail");
    assert.deepEqual(r.calls, ["early", "inline-disarm"]);
    assert.equal(r.pr?.armed, false);
    assert.equal(r.pr.open, true);
    assert.equal(r.handoff, "");
    assert.equal(r.publishedHead, r.baseline);
  });
}

for (const kind of ["sync", "closeout"] as const) {
  for (const scenario of ["fallback-noop-download", "fallback-noop-tampered"]) {
    test(`PR retry replay: ${kind} ${scenario} disarms and closes the stale owned PR, then fails`, async t => {
      const r = await replay(t, kind, scenario);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /Inline cleanup closed stale owned PR #7/);
      assert.deepEqual(r.calls, ["list", "inline-disarm", "inline-close"]);
      assert.equal(r.pr?.armed, false);
      assert.equal(r.pr.open, false);
      assert.equal(r.handoff, "");
      assert.equal(r.publishedHead, r.baseline);
    });
  }
}

test("PR retry replay: fallback reports a typed revocation failure without leaking the provider response", async t => {
  const r = await replay(t, "closeout", "fallback-disarm-denied");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_DISARM::/);
  assert.deepEqual(r.calls, ["early", "inline-disarm"]);
  assert.match(r.receipt, /CLOSEOUT_DISARM_REFUSED_PRS=7/);
  assert.equal(r.pr?.armed, true);
});

test("PR retry replay: fallback reports a provider wait and suppresses further cleanup requests", async t => {
  const r = await replay(t, "closeout", "fallback-disarm-rate");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_DISARM::/);
  assert.deepEqual(r.calls, ["early", "inline-disarm"]);
  assert.match(r.receipt, /CLOSEOUT_DISARM_NO_RETRY=true/);
  assert.equal(r.pr?.armed, true);
});

test("PR retry replay: stale PR fallback refuses a head outside the publication lease", async t => {
  const r = await replay(t, "sync", "fallback-noop-wrong-head");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_IDENTITY::/);
  assert.deepEqual(r.calls, ["list"]);
  assert.equal(r.pr?.armed, true);
  assert.equal(r.pr.open, true);
});
