/** Replay the exact reusable publication and CI handoff steps on a bare remote. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "yaml";
import { scopeFixtureEnvironment, scopeFixtureVerifier } from "./helpers/workflow-changelog-probe.ts";
import { bash, command, repoRoot, shell, sync, workflow } from "./helpers/closeout-workflow.ts";

const helper = join(repoRoot, ".github/scripts/pr-publication.sh");
const publication = (kind: string) => `Commit gated ${kind} changes and open review PR`;
const disarm = "Disarm previous closeout auto-merge";
const cleanup = "Disarm closeout auto-merge on unsuccessful landing";
const sourceFor = { sync, closeout: workflow } as const;

const inlineCleanup = /# BEGIN inline PR cleanup[\s\S]*?# END inline PR cleanup\./;

test("PR scope structure: every executable runner-temp scope use binds the trusted digest and verifier", () => {
  const producer = "Resolve sync commit scope";
  const probe = join(repoRoot, ".github/scripts/changelog-capability.mjs");
  const probeDigest = createHash("sha256").update(readFileSync(probe)).digest("hex");
  const verify = 'verified_scope="$(read_verified_scope "${PM_GITHUB_SCOPE_SHA256:-}" "${RUNNER_TEMP}/pm-github-sync-scope.sh")" || exit 1';
  const verifier = scopeFixtureVerifier();
  const verifierDigest = createHash("sha256").update(verifier + "\n").digest("hex");
  for (const [kind, definition] of Object.entries(sourceFor)) {
    const { jobs } = parse(definition) as { jobs: Record<string, { steps?: Array<{ name?: string; id?: string;
      run?: string; env?: Record<string, string> }> }> };
    let loads = 0;
    for (const { steps = [] } of Object.values(jobs)) for (const step of steps) {
      const lines = (step.run ?? "").split("\n").map(line => line.trim());
      for (const [index, line] of lines.entries()) {
        // A shared file may be data, never a source or executable in a run step.
        assert.doesNotMatch(line, /^(?:exec |builtin |command )?(?:source|\.|bash|sh|node|python3?)\s+["']?\$\{?RUNNER_TEMP/, step.name);
        if (!/^(?:(?:builtin|command)\s+)?(?:source\s|\.\s+["'/$])/.test(line)) continue;
        if (line === 'source /dev/stdin <<< "${publication_library}"') continue; // Independently pinned below.
        if (line === 'source /dev/stdin <<< "${PM_GITHUB_SCOPE_VERIFIER}"') {
          assert.deepEqual(lines.slice(index - 3, index), [
            "verifier_digest=\"$(printf '%s\\n' \"${PM_GITHUB_SCOPE_VERIFIER:-}\" | command -p sha256sum)\"",
            `[[ "\${verifier_digest%% *}" == "${verifierDigest}" ]] ||`,
            '{ echo "::error title=PR_SCOPE_INTEGRITY::The scope verifier did not match its pinned digest."; exit 1; }',
          ], step.name);
          assert.equal(lines[index + 1], verify, step.name);
          continue;
        }
        assert.equal(line, 'source /dev/stdin <<< "${verified_scope}"', step.name);
        assert.equal(lines[index - 1], verify, step.name);
        assert.equal(lines[index - 2], 'source /dev/stdin <<< "${PM_GITHUB_SCOPE_VERIFIER}"', step.name);
        if (step.name === producer) {
          assert.equal(step.id, "sync_scope");
          assert.ok(lines.some(line => line.includes(probeDigest)), "bind the verifier asset to its current content");
          assert.ok(lines.some(line => line.startsWith("printf 'sha256=%s")));
          assert.ok(lines.some(line => line.startsWith("printf 'verifier<<SCOPE_VERIFIER")));
        } else {
          assert.equal(step.env?.PM_GITHUB_SCOPE_SHA256, "${{ steps.sync_scope.outputs.sha256 }}", step.name);
          assert.equal(step.env?.PM_GITHUB_SCOPE_VERIFIER, "${{ steps.sync_scope.outputs.verifier }}", step.name);
        }
        loads++;
      }
    }
    assert.ok(loads >= 10, `${kind} must exercise the scope loader in both processing and publication steps`);
  }
});

test("PR retry structural: every publication and closeout revocation uses the pinned shared wrapper", () => {
  for (const [kind, definition] of Object.entries(sourceFor)) {
    const steps = kind === "sync" ? [publication(kind)] : [publication(kind), disarm, cleanup];
    const helperSources = definition.split("\n").filter(line =>
      /^\s*source\s/.test(line) && /publication[_-]library|pr-publication/.test(line));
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

test("PR retry structural: one diagnostic table handles the supported GitHub CLI envelopes", async () => {
  // All three tags emit these envelopes in pkg/cmd/pr/{create,close} and api.
  // Distinguish the CLI wrapper from the provider message and HTTP evidence.
  const versions = ["2.45.0", "2.105.0", "2.106.0"];
  const wrappers = ["", "pull request create failed: ", "API call failed: "];
  const provider: ReadonlyArray<readonly [string, string, string, string, string]> = [
    ["200", "", "", "GraphQL: Internal server error", "transient"],
    ["", "", "", "HTTP 502: Bad Gateway", "transient"],
    ["503", "0", "", "HTTP 503: Service Unavailable", "transient"],
    ["200", "", "", "GraphQL: You have exceeded a secondary rate limit", "rate"],
    ["403", "7", "", "GraphQL: You have exceeded a secondary rate limit", "rate"],
    ["403", "0", "0", "GraphQL: API rate limit exceeded", "rate"],
    ["200", "7", "", "GraphQL: Resource not accessible by integration", "permission"],
    ["403", "7", "0", "GraphQL: Resource not accessible by personal access token", "permission"],
    ["422", "", "", "Validation Failed (HTTP 422)", "refused"],
    ["200", "", "", "GraphQL: No commits between trunk and automation", "refused"],
    ["200", "", "", "GraphQL: Body is too long", "body"],
  ];
  const cases = versions.flatMap(version => wrappers.flatMap(wrapper => provider.map(([http, after, remaining, detail, classification]) => ({
    label: `gh ${version}: ${wrapper}${detail}${after ? ` / Retry-After ${after}` : ""}`,
    exit: 1,
    trace: http ? [
      "* Request at fixture",
      "> Authorization: synthetic-private-trace",
      `< HTTP/2.0 ${http} Error`,
      ...(after ? [`< Retry-After: ${after}`] : []),
      ...(remaining ? [`< X-RateLimit-Remaining: ${remaining}`, "< X-RateLimit-Reset: 9000000000"] : []),
      "", '{"message":"permission denied, secondarily rate limited"}', "* Request took 5ms",
      `${wrapper ? "" : "gh: "}${wrapper}${detail}`,
    ].join("\n") : `${wrapper}${detail}`,
    expected: `${classification}|${http || "502"}|${classification !== "rate" && after === "0" ? "" : after}|${remaining}|${remaining ? "9000000000" : ""}`,
  }))));
  for (const [label, exit, expected] of [
    ["GraphQL: HTTP 408", 1, "transient|408|||"],
    ["gh: API call failed: HTTP 504", 1, "transient|504|||"],
    ["gh: unexpected HTTP 502 for GET https://api.github.com/repos/acme/widgets/pulls", 1, "transient|502|||"],
    ["gh: Forbidden (HTTP 403)", 1, "refused|403|||"],
    ["gh: Forbidden (HTTP 403)\n", 1, "refused|403|||"],
    ["GraphQL: Unprocessable Entity: secondary rate limit (HTTP 422)", 1, "refused|422|||"],
    ["API call failed: Forbidden (HTTP 403)", 1, "refused|403|||"],
    ["API call failed: HTTP 403: GraphQL: Internal server error", 1, "refused|403|||"],
    ["gh: API call failed: GraphQL: HTTP 403: Internal server error", 1, "refused|403|||"],
    ['Post "https://api.github.com/graphql": EOF', 1, "transient||||"],
    ["dial tcp: connect: connection refused", 1, "transient||||"],
    ["error connecting to api.github.com", 1, "transient||||"],
    ["lookup api.github.com: no such host", 1, "transient||||"],
    ["context deadline exceeded", 1, "transient||||"],
    ["unknown diagnostic", 1, "unknown||||"],
    ["", 124, "transient||||"],
    ["", 137, "transient||||"],
  ] as const) cases.push({ label, exit, trace: label, expected });
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const result = await bash(['source "$PUBLICATION_HELPER"', ...cases.map(cell =>
    `pr_failure_class /dev/stdin ${cell.exit} <<< ${quote(cell.trace)}`)].join("\n"), repoRoot,
  { ...process.env, PUBLICATION_HELPER: helper });
  assert.equal(result.code, 0, result.out);
  const receipts = result.stdout.trim().split("\n");
  assert.equal(receipts.length, cases.length);
  for (const [index, cell] of cases.entries()) assert.equal(receipts[index], cell.expected, cell.label);
  assert.doesNotMatch(result.stdout, /permission denied|synthetic-private/);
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
  const noOp = scenario.startsWith("fallback-noop-") || ["no-op-504", "close-comment-applied", "close-wrapped-applied", "close-retargeted"].includes(scenario);
  const revocation = /^fallback-(early|final|disarm)-/.test(scenario) || ["early-504", "early-forbidden", "early-exhaust", "early-paginated", "early-transport", "early-rate-wait", "early-rate-expired", "early-quota-reset",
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
sync_review_byte_limit=65536
verify_changelog_policy() { :; }
gate_sync_change() { :; }
gate_closeout_text() { :; }
gate_sync_review_text() { :; }
restore_sync_setup() { :; }
check_sync_scope() { :; }
`);
  writeFileSync(join(directory, "pm-github-sync-commit-paths"), item + "\0");
  writeFileSync(join(directory, "pm-github-closeout-title"), "Fixture closeout title\n");
  writeFileSync(join(directory, "pm-github-sync-pr.md"), `Fixture ${kind} body\n`);
  writeFileSync(join(directory, "pm-github-sync-review-report"), "\n");
  const downloadedFixture = join(directory, "served-publication-helper");
  writeFileSync(downloadedFixture, readFileSync(helper));
  Object.assign(env, { REPLAY_REAL_GIT: command(root, "sh", ["-c", "command -v git"], env),
    REPLAY_REAL_DATE: command(root, "sh", ["-c", "command -v date"], env) });
  const loaderEnv = { ...env, ...scopeFixtureEnvironment(directory), HELPER_PATH: downloadedFixture };
  writeFileSync(join(directory, "clock"), "1800000000\n");
  writeFileSync(join(directory, "pm-github-pr-publication.sh"), "# Untrusted stale cache from another step\n");
  for (const [name, script] of Object.entries({
    gh: 'exec "$FIXTURE_NODE" "$FIXTURE_GH" "$@"',
    date: 'if [[ "$*" == "+%s" ]]; then cat "$RUNNER_TEMP/clock"; else exec "$REPLAY_REAL_DATE" "$@"; fi',
    git: `if [[ "$REPLAY_CASE" == post-push-read-* && "$1" == ls-remote && ( "$2" == --refs || "$2" == --exit-code ) && "\${!#}" == "refs/heads/$SYNC_BRANCH" ]]; then
  first=false
  [[ -f "$RUNNER_TEMP/branch-reads" ]] || first=true
  printf 'read\n' >> "$RUNNER_TEMP/branch-reads"
  if [[ "$REPLAY_CASE" == post-push-read-mismatch ]]; then
    printf '%040d\t%s\n' 0 "\${!#}"
    exit 0
  fi
  if [[ "$first" == true || "$REPLAY_CASE" == post-push-read-exhausted ]]; then
    case "$REPLAY_CASE" in
      post-push-read-dns) printf 'fatal: Could not resolve host: example.test\n' >&2 ;;
      post-push-read-http) printf 'fatal: The requested URL returned error: 503\n' >&2 ;;
      post-push-read-rpc) printf 'error: RPC failed; HTTP 502 curl 22\n' >&2 ;;
      post-push-read-forbidden) printf 'fatal: The requested URL returned error: 403\n' >&2 ;;
      *) printf 'fatal: Connection reset by peer\n' >&2 ;;
    esac
    exit 128
  fi
fi
exec "$REPLAY_REAL_GIT" "$@"`,
    sleep: 'printf "%s\\n" "$1" >> "$RUNNER_TEMP/sleeps"',
    curl: '[[ "${!#}" == "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/pr-publication.sh" ]] || exit 99\n'
      + 'if [[ ( "$REPLAY_CASE" == load-failure || "$REPLAY_CASE" == fallback-disarm-zero-wait || "$REPLAY_CASE" == fallback-disarm-expired || "$REPLAY_CASE" == fallback-disarm-quota-reset ) && ! -f "$RUNNER_TEMP/download" ]]; then touch "$RUNNER_TEMP/download"; exit 22; fi\n'
      + 'if [[ "$REPLAY_CASE" == fallback-* && "$REPLAY_CASE" != *-tampered && "$REPLAY_CASE" != fallback-disarm-zero-wait && "$REPLAY_CASE" != fallback-disarm-expired && "$REPLAY_CASE" != fallback-disarm-quota-reset ]]; then printf "fail\\n" >> "$RUNNER_TEMP/download"; exit 22; fi\n'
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
  if (scenario === "scope-modified") {
    const earlierStep = await bash('printf "# Changed between steps\\n" >> "$RUNNER_TEMP/pm-github-sync-scope.sh"', root, loaderEnv);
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
  const read = (file: string) => existsSync(join(directory, file)) ? readFileSync(join(directory, file), "utf8").trim() : "";
  const earlyCalls = read("calls").split("\n").filter(Boolean);
  let finalizerCode: number | null | undefined;
  if ((kind === "closeout" && scenario === "create-wait-budget-applied") || ["early-forbidden", "early-exhaust", "early-rate-wait", "early-transport",
      "disarm-multiple", "disarm-multiple-rate", "load-failure", "fallback-disarm-rate", "fallback-disarm-zero-wait",
      "early-rate-expired", "fallback-disarm-expired", "early-quota-reset", "fallback-disarm-quota-reset"].includes(scenario)) {
    if (scenario.endsWith("-expired")) writeFileSync(join(directory, "clock"), "1800000121\n");
    const finalizer = await bash('set -a\nsource "$GITHUB_ENV"\nset +a\n' + shell(cleanup, definition), root, loaderEnv);
    finalizerCode = finalizer.code;
    assert.equal(finalizer.code, 0, finalizer.out);
  }
  const finalizerCalls = read("calls").split("\n").filter(Boolean).slice(earlyCalls.length);
  const publishedHead = git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  assert.equal(git("ls-remote", "origin", "refs/heads/trunk").split("\t")[0], baseline);
  assert.doesNotMatch(result.out, /synthetic-private/);
  return { ...result, finalizerCode, finalizerCalls, baseline, publishedHead, head: git("rev-parse", "HEAD"), calls: read("calls").split("\n"),
    sleeps: read("sleeps"), downloads: read("download"), handoff: read("outputs"), receipt: read("job-env"),
    summary: read("summary"), branchReads: read("branch-reads"), otherDisarmed: existsSync(join(directory, "disarmed-other")),
    pr: read("pr") ? JSON.parse(read("pr")) as { armed: boolean; open: boolean; head?: string; comments: unknown[] } : undefined };
}

const successes = [
  ["first-504", "list,list,create,list,dispatch"],
  ["first-408", "list,list,create,list,dispatch"],
  ["edit-lag", "list,list,edit,list,dispatch"],
  ["final-lag", "list,create,list,list,dispatch"],
  ["edit-504", "list,edit,list,edit,list,dispatch"],
  ["edit-applied", "list,edit,list,list,dispatch"],
  ["create-applied", "list,create,list,list,dispatch"],
  ["create-wrapped-applied", "list,create,list,list,dispatch"],
  ["create-duplicate", "list,create,list,create,list,list,dispatch"],
  ["create-duplicate-cli", "list,create,list,create,list,list,dispatch"],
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
    assert.equal(r.receipt.includes("CLOSEOUT_DISARM_WAIT_UNTIL=1800000120"), kind === "closeout");
  });
  for (const [scenario, calls, error] of [
    ["exhaust", ["list", "list", "list", "list"], /Initial owned PR lookup failed after 4 attempt\(s\).*retry budget exhausted.*HTTP 504/],
    ["wait-budget", ["list"], /Initial owned PR lookup failed after 1 attempt\(s\).*retry budget exhausted.*rate-limited/],
    ["forbidden", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*Correct the refusal before rerunning/],
    ["mixed-http-refusal", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*Correct the refusal before rerunning/],
    ["permission-with-rate", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 403.*token requires/],
    ["invalid", ["list", "create"], /PR create failed after 1 attempt\(s\).*HTTP 422.*Correct the refusal before rerunning/],
    ["numeric-receipt", ["list", "create"], /Cannot verify the created PR receipt/],
    ["create-duplicate-wait", ["list", "create", "list", "create"], /HTTP 422.*Retry-After prevents immediate reconciliation/],
    ["create-conflicting", ["list", "create", "list"], /An owned PR exists with different publication metadata/],
    ["create-duplicate-different", ["list", "create", "list", "create", "list"], /An owned PR exists with different publication metadata/],
    ["replaced-final", ["list", "create", "list"], /Cannot resolve the owned automation PR number/],
    ["wrong-final", ["list", "create", "list", "list", "list", "list"], /Cannot verify the owned automation PR at the expected head/],
    ["edit-drift", ["list", "edit", "list", "list", "list", "list"], /Cannot verify the owned automation PR at the expected head/],
  ] as const) test(`PR retry replay: ${kind} ${scenario} refuses to hand off or alter the pushed branch`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 1, r.out);
    if (scenario === "create-conflicting" || scenario === "create-duplicate-different" || scenario === "edit-drift") {
      const expected = scenario === "edit-drift" ? "PR edit failed after 1 attempt(s) (reconciliation failed)" :
        `PR create failed after ${scenario === "create-conflicting" ? 1 : 2} attempt(s) (reconciliation failed)`;
      assert.ok(r.out.includes(`${expected}. Pushed head ${r.head} was left in place.`), r.out);
    }
    assert.match(r.out, error);
    assert.ok(r.out.includes(`Pushed head ${r.head} was left in place.`), r.out);
    assert.match(r.out, /[Rr]erun/);
    assert.equal(r.publishedHead, r.head);
    assert.notEqual(r.publishedHead, r.baseline);
    assert.deepEqual(r.calls, calls);
    assert.equal(r.sleeps, ({ exhaust: "1\n2\n4", "wrong-final": "1\n2\n4", "edit-drift": "1\n1\n2\n4",
      "create-conflicting": "1", "create-duplicate-different": "1", "create-duplicate-wait": "1" } as Record<string, string>)[scenario] ?? "");
    const cleanupWait = kind === "closeout" && (scenario === "wait-budget" || scenario === "create-duplicate-wait");
    assert.equal(r.receipt, cleanupWait ? "CLOSEOUT_DISARM_WAIT_UNTIL=1800000120" : "");
    assert.equal(r.handoff, "");
  });
  for (const scenario of ["no-op-504", "close-comment-applied", "close-wrapped-applied"]) test(`PR retry replay: ${kind} ${scenario} closes once without dispatch`, async t => {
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
  assert.doesNotMatch(r.receipt, /CLOSEOUT_DISARM_WAIT_UNTIL/);
  assert.equal(r.pr?.armed, true);
  assert.equal(r.otherDisarmed, true);
});

for (const scenario of ["early-rate-wait", "disarm-multiple-rate"]) test(
  `PR retry replay: ${scenario} globally suppresses remaining and finalizer requests`, async t => {
    const r = await replay(t, "closeout", scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /(?:Closeout open PR lookup|Disarm closeout PR) failed after 1 attempt\(s\).*rate-limited/);
    assert.deepEqual(r.calls, scenario === "early-rate-wait" ? ["early"] : ["early", "merge"]);
    assert.match(r.receipt, /CLOSEOUT_DISARM_WAIT_UNTIL=1800000120/);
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
      assert.deepEqual(r.calls, ["list", "inline-disarm", "inline-read", "inline-close"]);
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

test("PR retry replay: fallback provider wait stops the next PR and the actual finalizer", async t => {
  const r = await replay(t, "closeout", "fallback-disarm-rate");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_DISARM::/);
  assert.deepEqual(r.calls, ["early", "inline-disarm"]);
  assert.match(r.receipt, /CLOSEOUT_DISARM_WAIT_UNTIL=1800000120/);
  assert.equal(r.finalizerCode, 0, "execute the finalizer with the early step's persisted environment");
  assert.deepEqual(r.finalizerCalls, []);
  assert.equal(r.otherDisarmed, false);
  assert.equal(r.pr?.armed, true);
});

for (const scenario of ["early-quota-reset", "fallback-disarm-quota-reset"]) test(
  `PR retry replay: ${scenario} honors an exhausted quota reset despite Retry-After zero`, async t => {
    const r = await replay(t, "closeout", scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.receipt, /^CLOSEOUT_DISARM_WAIT_UNTIL=1800000120$/m);
    assert.deepEqual(r.calls, scenario.startsWith("early") ? ["early"] : ["early", "inline-disarm"]);
    assert.equal(r.sleeps, "");
    assert.equal(r.finalizerCode, 0);
    assert.deepEqual(r.finalizerCalls, [], "the finalizer must not make any requests before the reset");
    assert.equal(r.pr?.armed, true);
  });

test("PR retry replay: a transient 503 with Retry-After zero leaves finalizer revocation available", async t => {
  const r = await replay(t, "closeout", "fallback-disarm-zero-wait");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_DISARM::/);
  assert.deepEqual(r.calls, ["early", "inline-disarm", "early", "merge"]);
  assert.doesNotMatch(r.receipt, /CLOSEOUT_DISARM_WAIT_UNTIL/);
  assert.equal(r.finalizerCode, 0);
  assert.deepEqual(r.finalizerCalls, ["early", "merge"]);
  assert.equal(r.pr?.armed, false);
});

for (const kind of ["sync", "closeout"] as const) {
  test(`PR retry replay: ${kind} refuses a scope helper changed between steps`, async t => {
    const r = await replay(t, kind, "scope-modified");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /::error title=PR_SCOPE_INTEGRITY::/);
    assert.deepEqual(r.calls.filter(Boolean), []);
    assert.equal(r.handoff, "");
    assert.equal(r.publishedHead, "");
  });

  test(`PR retry replay: ${kind} fallback refuses an advanced head immediately before close`, async t => {
    const r = await replay(t, kind, "fallback-noop-head-advanced");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /::error title=PR_CLEANUP_HEAD_CHANGED::/);
    assert.match(r.summary, /PR_CLEANUP_HEAD_CHANGED.*#7/);
    assert.deepEqual(r.calls, ["list", "inline-disarm", "inline-read"]);
    assert.equal(r.pr?.head, "f".repeat(40));
    assert.equal(r.pr.open, true);
    assert.equal(r.handoff, "");
  });
}

test("PR retry replay: stale PR fallback refuses a head outside the publication lease", async t => {
  const r = await replay(t, "sync", "fallback-noop-wrong-head");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=PR_CLEANUP_IDENTITY::/);
  assert.deepEqual(r.calls, ["list"]);
  assert.equal(r.pr?.armed, true);
  assert.equal(r.pr.open, true);
});

for (const scenario of ["early-rate-expired", "fallback-disarm-expired"]) {
  test(`PR retry follow-up: ${scenario} allows finalizer revocation after the provider deadline`, async t => {
    const r = await replay(t, "closeout", scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.receipt, /CLOSEOUT_DISARM_WAIT_UNTIL=1800000120/);
    assert.deepEqual(r.finalizerCalls, ["early", "merge"]);
    assert.equal(r.pr?.armed, false);
  });
}

for (const kind of ["sync", "closeout"] as const) {
  test(`PR retry follow-up: ${kind} retries a reset while reading the pushed branch`, async t => {
    const r = await replay(t, kind, "post-push-read-reset");
    assert.equal(r.code, 0, r.out);
    assert.equal(r.branchReads, "read\nread");
    assert.deepEqual(r.calls, ["list", "create", "list", "dispatch"]);
    assert.equal(r.publishedHead, r.head);
  });

  for (const [scenario, trace] of [
    ["post-push-read-dns", "DNS"], ["post-push-read-http", "HTTP 503"], ["post-push-read-rpc", "RPC HTTP 502"],
  ] as const) test(`PR retry follow-up: ${kind} retries a Git ${trace} branch-read failure`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.branchReads, "read\nread");
    assert.deepEqual(r.calls, ["list", "create", "list", "dispatch"]);
  });

  for (const [scenario, reads, diagnostic] of [
    ["post-push-read-forbidden", 1, /HTTP 403\. GitHub CLI refused the operation/],
    ["post-push-read-exhausted", 4, /Cannot read the automation branch head/],
    ["post-push-read-mismatch", 1, /Automation branch head differs from the pushed head/],
  ] as const) test(`PR retry follow-up: ${kind} distinguishes ${scenario} from a successful read`, async t => {
    const r = await replay(t, kind, scenario);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, diagnostic);
    assert.deepEqual(r.branchReads.split("\n"), Array(reads).fill("read"));
    assert.deepEqual(r.calls, ["list"]);
    assert.equal(r.handoff, "");
  });

  test(`PR retry follow-up: ${kind} fallback closes a stale PR after a transient disarm failure`, async t => {
    const r = await replay(t, kind, "fallback-noop-disarm-transient");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /PR_CLEANUP_DISARM/);
    assert.match(r.out, /Inline cleanup closed stale owned PR #7/);
    assert.equal(r.pr?.open, false);
    assert.equal(r.pr.armed, false);
    assert.equal(r.handoff, "");
  });
}
