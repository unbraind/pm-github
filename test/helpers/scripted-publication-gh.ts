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
  title: string; body: string; open: boolean; armed: boolean; comments: { body: string }[];
} : undefined;
const record = (line: string) => appendFileSync(key("calls"), line + "\n");
const count = (name: string) => readFileSync(key("calls"), "utf8").split("\n").filter(line => line === name).length;
const save = (state: unknown) => writeFileSync(key("pr"), JSON.stringify(state));

/** Emit the actual gh debug status/header shape, without real credentials or traffic. */
function fail(status: number, message: string, retryAfter?: number): never {
  process.stderr.write(`* Request at 2026-01-01\n> Authorization: synthetic-private-trace\n< HTTP/2.0 ${status} Error\n`);
  if (retryAfter !== undefined) process.stderr.write(`< Retry-After: ${retryAfter}\n`);
  process.stderr.write(`\n{"message":"synthetic-private-response timeout"}\n* Request took 5ms\n${message}\n`);
  process.exit(1);
}

if (group === "pr") {
  assert.equal(flag("-R"), "acme/widgets");
  assert.ok(action);
  const fields = args.includes("--json") ? flag("--json") : "";
  if (action === "view") {
    assert.equal(args[2], "7");
    assert.ok(state);
    record(action);
    process.stdout.write(JSON.stringify({ number: 7, state: state.open ? "OPEN" : "CLOSED",
      isCrossRepository: false, headRepositoryOwner: { login: "acme" }, headRepository: { name: "widgets" },
      headRefName: branch, headRefOid: remote(), baseRefName: scenario.endsWith("-retargeted") ? "new-base" : base,
      autoMergeRequest: state.armed ? {} : null, comments: state.comments }));
  } else if (action === "list") {
    assert.equal(flag("--head"), branch);
    if (args.includes("--base")) assert.equal(flag("--base"), base);
    const early = !args.includes("--base");
    const lookup = early ? "early" : "list";
    record(lookup);
    const attempt = count(lookup);
    if ((scenario === "first-504" && attempt === 1 && !early) ||
        (scenario === "second-504" && attempt === 2 && !early) ||
        (scenario === "no-op-504" && attempt === 1 && !early) ||
        (scenario === "early-504" && attempt === 1 && early) ||
        (scenario === "exhaust" && !early)) fail(504, "GraphQL: gateway timed out");
    if (scenario === "early-exhaust" && early && attempt <= 4) fail(504, "GraphQL: timeout");
    if (scenario === "early-forbidden" && early) fail(403, "Forbidden");
    if (scenario === "wait-budget" && attempt === 1 && !early) fail(429, "Too Many Requests", 120);
    if (scenario === "rate-message" && attempt === 1 && !early) fail(403, "You have exceeded a secondary rate limit");
    if (scenario === "rate" && attempt === 1 && !early) fail(403, "You have exceeded a secondary rate limit", 7);
    if (scenario === "timeout" && attempt === 2 && !early) {
      process.stderr.write('Post "https://api.github.com/graphql": context deadline exceeded\n');
      process.exit(124);
    }
    const identity = { headRepositoryOwner: { login: "acme" }, headRepository: { name: "widgets" },
      headRefName: branch, headRefOid: (!early && ((scenario === "wrong-final" && attempt === 2) ||
        (scenario === "edit-drift" && attempt === 2))) ? "f".repeat(40) : remote(), baseRefName: base, isCrossRepository: false };
    const decoys = [
      { ...identity, number: 31, isCrossRepository: true },
      { ...identity, number: 32, baseRefName: "other-base", headRefName: "other-head" },
      { ...identity, number: 33, headRepositoryOwner: { login: "different-owner" } },
    ];
    const owned = state?.open ? [{ ...identity, number: scenario === "replaced-final" && attempt === 2 ? 8 : 7, ...state, autoMergeRequest: state.armed ? {} : null }] : [];
    // Like gh, return only the selected fields.
    process.stdout.write(JSON.stringify([...decoys, ...owned].map(pr =>
      Object.fromEntries(Object.entries(pr).filter(([field]) => fields.split(",").includes(field))))));
  } else {
    record(action);
    if (action === "create" || action === "edit") {
      assert.equal(state?.open ?? false, action === "edit", "never duplicate a create or edit an unowned PR");
      if (action === "create") {
        assert.equal(flag("--base"), base);
        assert.equal(flag("--head"), branch);
      } else assert.equal(args[2], "7");
      const first = count(action) === 1;
      if (first && scenario === "edit-504") fail(504, "GraphQL: timeout");
      if (first && scenario === "edit-drift") fail(504, "GraphQL: timeout");
      if (first && scenario === "create-502") fail(502, "GraphQL: bad gateway");
      if (scenario === "create-last-applied" && count("create") < 4) fail(504, "GraphQL: timeout");
      if (scenario === "permission-with-rate") fail(403, "Resource not accessible by integration; rate limit exceeded", 7);
      if (scenario === "forbidden") fail(403, "Forbidden (the operation did not time out)");
      if (scenario === "invalid") fail(422, "Unprocessable Entity: secondary rate limit");
      assert.ok(remote(), "must push before PR mutation");
      save({ title: args.includes("--title") ? flag("--title") : state?.title,
        body: readFileSync(flag("--body-file"), "utf8"), open: true, armed: false, comments: [] });
      if ((first && scenario === `${action}-applied`) || scenario === "create-last-applied") fail(504, "GraphQL: gateway timed out after commit");
      process.stdout.write("https://github.com/acme/widgets/pull/7\n");
    } else if (action === "close") {
      assert.ok(state?.open);
      assert.equal(args[2], "7");
      if (args.includes("--comment")) state.comments.push({ body: flag("--comment") });
      if ((scenario === "close-comment-applied" || scenario === "close-retargeted") && count("close") === 1) {
        save(state);
        fail(504, "GraphQL: gateway timed out after comment commit");
      }
      save({ ...state, open: false });
    } else if (action === "merge") {
      assert.ok(args.includes("--disable-auto"));
      assert.ok(state?.armed);
      assert.equal(args[2], "7");
      if (scenario === "disarm-retargeted") fail(504, "GraphQL: gateway timed out");
      save({ ...state, armed: false });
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
