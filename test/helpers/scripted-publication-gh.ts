/** Scripted GitHub CLI for the bare-remote publication failure replay. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { RUNNER_TEMP: directory, REPLAY_CASE: scenario, SYNC_BRANCH: branch, DEFAULT_BRANCH: base } = process.env;
assert.ok(directory && scenario && branch && base);
const args = process.argv.slice(2);
const [group, action] = args;
const key = (name: string) => join(directory, name);
const flag = (name: string) => args[args.indexOf(name) + 1];
const remote = () => execFileSync("git", ["ls-remote", "origin", `refs/heads/${branch}`], { encoding: "utf8" }).split("\t")[0]!;
const state = existsSync(key("pr")) ? JSON.parse(readFileSync(key("pr"), "utf8")) as {
  title: string; body: string; open: boolean; armed: boolean; head?: string; comments: { body: string }[];
} : undefined;
const record = (line: string) => appendFileSync(key("calls"), line + "\n");
const count = (name: string) => readFileSync(key("calls"), "utf8").split("\n").filter(line => line === name).length;
const save = (state: unknown) => writeFileSync(key("pr"), JSON.stringify(state));

/** Emit the actual gh debug status/header shape, without real credentials or traffic. */
function fail(status: number, message: string, retryAfter?: number, exhaustedQuotaReset?: number): never {
  process.stderr.write(`* Request at 2026-01-01\n> Authorization: synthetic-private-trace\n< HTTP/2.0 ${status} Error\n`);
  if (retryAfter !== undefined) process.stderr.write(`< Retry-After: ${retryAfter}\n`);
  if (exhaustedQuotaReset !== undefined) process.stderr.write(`< x-ratelimit-remaining: 0\n< x-ratelimit-reset: ${exhaustedQuotaReset}\n`);
  process.stderr.write(`\n{"message":"synthetic-private-response timeout"}\n* Request took 5ms\n${message}\n`);
  process.exit(1);
}

if (group === "api" && action === "repos/acme/widgets/pulls") {
  assert.equal(flag("--method"), "GET");
  assert.ok(args.includes("--paginate"));
  assert.ok(args.includes(`head=acme:${branch}`));
  assert.ok(args.includes("state=open"));
  const early = !args.includes(`base=${base}`);
  const lookup = early ? "early" : "list";
  record(lookup);
  const attempt = count(lookup);
  if (scenario === "create-last-wait-applied" && !early && attempt === 5) {
    assert.equal(readFileSync(key("sleeps"), "utf8").trim().split("\n").at(-1), "11", "wait before reconciliation");
  }
  if ((scenario === "first-504" && attempt === 1 && !early) ||
      (scenario === "second-504" && attempt === 2 && !early) ||
      (scenario === "no-op-504" && attempt === 1 && !early) ||
      (scenario === "early-504" && attempt === 1 && early) ||
      (scenario === "exhaust" && !early)) fail(504, "GraphQL: gateway timed out");
  if (scenario === "first-408" && attempt === 1 && !early) fail(408, "Request Timeout");
  if (scenario === "early-exhaust" && early && attempt <= 4) fail(504, "GraphQL: timeout");
  if (scenario === "early-forbidden" && early) fail(403, "Forbidden");
  if ((scenario === "early-rate-wait" || scenario === "early-rate-expired" && attempt === 1) && early) fail(403, "Secondary rate limit", 120);
  if (scenario === "early-quota-reset" && early && attempt === 1) fail(403, "API rate limit exceeded", 0, 1800000120);
  if (scenario === "wait-budget" && attempt === 1 && !early) fail(429, "Too Many Requests", 120);
  if (scenario === "rate-message" && attempt === 1 && !early) fail(403, "You have exceeded a secondary rate limit");
  if (scenario === "rate-header" && attempt === 1 && !early) fail(403, "Forbidden", 7);
  if (scenario === "rate" && attempt === 1 && !early) fail(403, "You have exceeded a secondary rate limit", 7);
  if (scenario === "timeout" && attempt === 2 && !early) {
    process.stderr.write('Post "https://api.github.com/graphql": context deadline exceeded\n');
    process.exit(124);
  }
  if (scenario === "early-transport" && early && attempt <= 4) {
    process.stderr.write('Post "https://api.github.com/graphql": EOF\n');
    process.exit(1);
  }
  const stale = scenario === "fallback-noop-wrong-head" || scenario === "wrong-final" && attempt >= 2 || scenario === "edit-drift" && attempt >= 2 ||
    scenario === "edit-lag" && attempt === 1 || scenario === "final-lag" && attempt === 2;
  const repo = { full_name: "acme/widgets" };
  const identity = { head: { repo, ref: branch, sha: stale ? "f".repeat(40) : remote() },
    base: { repo, ref: base }, state: "open", node_id: "PR_fixture7" };
  const decoys = [
    { ...identity, number: 31, head: { ...identity.head, repo: { full_name: "acme/widgets-fork" } } },
    { ...identity, number: 32, base: { ...identity.base, ref: "other-base" }, head: { ...identity.head, ref: "other-head" } },
    { ...identity, number: 33, base: { ...identity.base, repo: { full_name: "other/widgets" } } },
  ];
  const hidesCreated = scenario.startsWith("create-duplicate") && attempt === 2;
  const owned = state?.open && !hidesCreated ? [{ ...state, ...identity, number: scenario === "replaced-final" && attempt === 2 ? 8 : 7,
    auto_merge: state.armed ? {} : null }] : [];
  if ((scenario.startsWith("disarm-multiple") || scenario === "fallback-disarm-rate") && !existsSync(key("disarmed-other"))) {
    owned.push({ ...owned[0]!, number: 8, node_id: "PR_fixture8", base: { ...identity.base, ref: "other-base" } });
  }
  if (scenario === "early-paginated") {
    process.stdout.write(JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ ...decoys[0], number: index + 100 }))));
    process.stdout.write(JSON.stringify([...decoys, ...owned]));
  } else process.stdout.write(JSON.stringify([...decoys, ...owned]));
} else if (group === "api" && action === "repos/acme/widgets/pulls/7") {
  assert.ok(state?.open, "fallback must re-read the open owned PR");
  record("inline-read");
  const repo = { full_name: "acme/widgets" };
  process.stdout.write(JSON.stringify({ number: 7, node_id: "PR_fixture7", state: "open",
    head: { repo, ref: branch, sha: state.head ?? remote() }, base: { repo, ref: base } }));
} else if (group === "api" && action === "graphql") {
  assert.ok(state?.open, "fallback must target the open owned PR");
  const isDisarm = args.some(arg => arg.includes("disablePullRequestAutoMerge"));
  if (isDisarm) {
    record("inline-disarm");
    assert.equal(flag("-f"), "id=PR_fixture7");
    assert.equal(state.armed, true);
    if (scenario === "fallback-disarm-denied") fail(403, "GraphQL: Resource not accessible by integration", 120);
    if (scenario === "fallback-noop-disarm-transient") fail(503, "GraphQL: Service unavailable");
    if (scenario === "fallback-disarm-rate" || scenario === "fallback-disarm-expired") fail(503, "GraphQL: Service unavailable", 120);
    if (scenario === "fallback-disarm-quota-reset") fail(403, "API rate limit exceeded", 0, 1800000120);
    if (scenario === "fallback-disarm-zero-wait") fail(503, "GraphQL: Service unavailable", 0);
    save({ ...state, armed: false, ...(scenario === "fallback-noop-head-advanced" ? { head: "f".repeat(40) } : {}) });
    process.stdout.write(JSON.stringify({ data: { disablePullRequestAutoMerge: { pullRequest: { id: "PR_fixture7", autoMergeRequest: null } } } }));
  } else {
    record("inline-close");
    assert.equal(flag("-f"), "id=PR_fixture7");
    assert.ok(args.some(arg => arg.includes("closePullRequest")));
    assert.equal(state.armed, scenario === "fallback-noop-disarm-transient", "only the scripted disarm failure leaves it armed at close");
    save({ ...state, open: false, armed: false });
    process.stdout.write(JSON.stringify({ data: { closePullRequest: { pullRequest: { id: "PR_fixture7", state: "CLOSED" } } } }));
  }
} else if (group === "pr") {
  assert.equal(flag("-R"), "acme/widgets");
  assert.ok(action);
  if (action === "view") {
    assert.equal(args[2], "7");
    assert.ok(state);
    record(action);
    process.stdout.write(JSON.stringify({ number: 7, state: state.open ? "OPEN" : "CLOSED",
      isCrossRepository: false, headRepositoryOwner: { login: "acme" }, headRepository: { name: "widgets" },
      headRefName: branch, headRefOid: remote(), baseRefName: scenario.endsWith("-retargeted") ? "new-base" : base,
      autoMergeRequest: state.armed ? {} : null, comments: state.comments }));
  } else {
    record(action === "merge" && args[2] === "8" ? "merge-other" : action);
    if (action === "create" || action === "edit") {
      if (scenario.startsWith("create-duplicate") && count("create") === 2) {
        assert.ok(state?.open, "an ambiguous create already applied");
        if (scenario === "create-duplicate-cli") {
          process.stderr.write(`a pull request for branch "${branch}" into branch "${base}" already exists:\nhttps://github.com/acme/widgets/pull/7\n`);
          process.exit(1);
        }
        fail(422, "A pull request already exists for this branch", scenario === "create-duplicate-wait" ? 120 : undefined);
      }
      assert.equal(state?.open ?? false, action === "edit", "never duplicate a create or edit an unowned PR");
      if (action === "create") {
        assert.equal(flag("--base"), base);
        assert.equal(flag("--head"), branch);
      } else assert.equal(args[2], "7");
      const first = count(action) === 1;
      if (first && scenario === "edit-504") fail(504, "GraphQL: timeout");
      if (first && scenario === "edit-drift") fail(504, "GraphQL: timeout");
      if (first && scenario === "create-502") fail(502, "GraphQL: bad gateway");
      if (scenario.startsWith("create-last-") && count("create") < 4) fail(504, "GraphQL: timeout");
      if (scenario === "permission-with-rate") fail(403, "Resource not accessible by integration; rate limit exceeded", 7);
      if (scenario === "mixed-http-refusal") {
        process.stderr.write("pull request create failed: HTTP 403: GraphQL: Internal server error\n");
        process.exit(1);
      }
      if (scenario === "forbidden") fail(403, "Forbidden (the operation did not time out)");
      if (scenario === "invalid") fail(422, "Unprocessable Entity: secondary rate limit");
      assert.ok(remote(), "must push before PR mutation");
      save({ title: args.includes("--title") ? flag("--title") : state?.title,
        body: readFileSync(flag("--body-file"), "utf8"), open: true, armed: false, comments: [] });
      if (scenario === "create-conflicting" || scenario === "create-duplicate-different") save({ ...JSON.parse(readFileSync(key("pr"), "utf8")), title: "Different proposal" });
      if ((first && (scenario === `${action}-applied` || scenario.startsWith("create-duplicate"))) ||
          scenario === "create-last-applied") fail(504, "GraphQL: gateway timed out after commit");
      if (scenario === "create-conflicting") fail(504, "GraphQL: gateway timed out after commit");
      if (scenario === "create-wrapped-applied") fail(200, "pull request create failed: GraphQL: Internal server error");
      if (scenario === "create-wait-budget-applied") fail(503, "Service unavailable after commit", 120);
      if (scenario === "create-last-wait-applied") fail(503, "Service unavailable after commit", 11);
      process.stdout.write(scenario === "numeric-receipt" ? "7\n" : "https://github.com/acme/widgets/pull/7\n");
    } else if (action === "close") {
      assert.ok(state?.open);
      assert.equal(args[2], "7");
      if (args.includes("--comment")) state.comments.push({ body: flag("--comment") });
      if ((scenario === "close-comment-applied" || scenario === "close-wrapped-applied" || scenario === "close-retargeted") && count("close") === 1) {
        save(state);
        if (scenario === "close-wrapped-applied") fail(200, "API call failed: GraphQL: Internal server error");
        fail(504, "GraphQL: gateway timed out after comment commit");
      }
      save({ ...state, open: false });
    } else if (action === "merge") {
      assert.ok(args.includes("--disable-auto"));
      assert.ok(state?.armed);
      if (scenario === "disarm-retargeted") fail(504, "GraphQL: gateway timed out");
      if (scenario === "disarm-multiple-rate") fail(429, "Too Many Requests", 120);
      if (scenario === "disarm-multiple") {
        if (args[2] === "8") writeFileSync(key("disarmed-other"), "");
        else fail(403, "Resource not accessible by integration");
      } else {
        assert.equal(args[2], "7");
        save({ ...state, armed: false });
      }
      if (scenario === "disarm-applied") fail(503, "GraphQL: service unavailable");
    } else assert.fail(`Unexpected PR operation: ${action}`);
  }
} else if (group === "auth" && action === "setup-git") {
  // All Git operations use the bare remote and do not require credentials.
} else if (group === "workflow" && action === "run") {
  assert.equal(flag("--ref"), branch);
  assert.equal(process.env.SYNC_PR_NUMBER, "7");
  assert.equal(remote(), execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  record("dispatch");
} else if (group === "api" && action === "repos/acme/widgets") {
  process.stdout.write("false");
} else if (group === "run" && action === "list") {
  assert.equal(flag("--commit"), remote());
  if (args.includes("--workflow")) process.stdout.write("https://github.com/acme/widgets/actions/runs/99\n");
} else assert.fail(`Unexpected scripted CLI call: ${group} ${action}`);
