/** Exercise the real closeout workflow with replayed CLI receipts and a local Git remote. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { create } from "@unbrained/pm-cli/sdk";
import type { CloseoutRow } from "../closeout.ts";
import { bash, branch, finish, fixture, preparePublication, repoRoot, setup, unpublished, type WorkflowFixture } from "./helpers/closeout-workflow.ts";

const reportPath = ".agents/pm/closeout-summary.json";
const reviewPath = ".agents/pm/closeout-review.json";
const publicationStep = "Commit gated closeout changes and open review PR";
const rebuild = "Prepare sync branch from default branch";
const beforePrepare = finish.slice(0, finish.indexOf(preparePublication));
const beforePublication = finish.slice(0, finish.indexOf(publicationStep));

/** Supply a CLI receipt without replacing the gates, tracker, Git or workflow shell. */
function replay(f: WorkflowFixture, plan: CloseoutRow[], closed = 0,
  checks: { pr: number; code: string; rule: string; reason: string }[] = []): void {
  f.env.POST_CLOSEOUT_SCRIPT = "";
  f.env.CLOSEOUT_RECEIPT = join(f.base, "replay.json");
  writeFileSync(f.env.CLOSEOUT_RECEIPT, JSON.stringify({ command: "github closeout", dry_run: false, failed: 0, closed, plan, checks }));
}

/** Include escaped and multibyte evidence in the same shape that the CLI emits. */
function held(item: string, reason: string, candidates = [42, 43]): CloseoutRow {
  return { item, pr: 42, action: "needs_review", code: "needs_review", reason: "Ambiguous delivery",
    candidates, missing_evidence: [{ pr: 43, code: "head_evidence_unavailable", reason }] };
}

/** Require an immutable link to the actual published report and recover its JSON. */
function linkedReport(f: WorkflowFixture, body: string): { plan: Omit<CloseoutRow, "reason">[]; counts: Record<string, number>; skipped: Record<string, number>; skipped_evidence?: unknown[] } {
  const revision = f.git("rev-parse", "refs/remotes/origin/" + branch);
  assert.ok(body.includes("https://github.com/acme/widgets/blob/" + revision + "/" + reportPath));
  assert.ok(body.includes("https://github.com/acme/widgets/blob/" + revision + "/" + reviewPath));
  assert.ok(body.includes("https://github.com/acme/widgets/compare/" + f.git("rev-parse", "trunk") + "..." + revision));
  return JSON.parse(f.git("show", revision + ":" + reportPath)) as ReturnType<typeof linkedReport>;
}

const boundaryCandidates = Array.from({ length: 4600 }, (_, i) => 42 + i);
const escapedReason = 'Pending evidence 🧪, "quoted" and \\ escaped.\nSecond line.';

test("closeout body budget keeps 65,535 rendered UTF-8 bytes inline on create and uses the report at 65,536 on edit", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason, boundaryCandidates)]);
  const sample = await f.run([...setup, ...beforePrepare, preparePublication]);
  assert.equal(sample.code, 0, sample.out);
  const sampleBody = readFileSync(join(f.base, "pm-github-sync-pr.md"));
  const pad = "x".repeat(65535 - sampleBody.length);
  f.git("rm", "-f", "--", reviewPath);

  replay(f, [held(f.id, escapedReason + pad, boundaryCandidates)]);
  const created = await f.run(finish);
  assert.equal(created.code, 0, created.out);
  const inline = readFileSync(f.env.PR_BODY!, "utf8");
  assert.equal(Buffer.byteLength(inline), 65535);
  assert.ok(inline.length < 65535, "the boundary is measured in UTF-8 bytes");
  assert.ok(inline.includes(JSON.stringify(escapedReason + pad)));
  assert.ok(!inline.includes("Complete closeout report"));
  assert.equal(f.git("ls-tree", "--name-only", "HEAD", reportPath), "");

  const row = held(f.id, escapedReason + pad + "x", boundaryCandidates);
  replay(f, [row]);
  const edited = await f.run([rebuild, ...finish]);
  assert.equal(edited.code, 0, edited.out);
  const overflow = readFileSync(f.env.PR_BODY!, "utf8");
  assert.ok(Buffer.byteLength(overflow) < 65536);
  assert.match(overflow, /inline decisions and tracker links exceeded the PR body budget/);
  assert.deepEqual(linkedReport(f, overflow).plan, [{
    item: row.item, pr: row.pr, action: row.action, code: row.code, candidates: row.candidates, missing_evidence: row.missing_evidence,
  }]);
  const receipts = readFileSync(f.env.RECEIPTS!, "utf8");
  assert.equal(receipts.match(/^pr create /gm)?.length, 1);
  assert.equal(receipts.match(/^pr edit 7 /gm)?.length, 1);
}));

test("closeout body budget keeps all 84 review items and retries create and edit on the owned branch", async () => fixture(async f => {
  const ids = [f.id];
  for (let i = 1; i < 84; i++) {
    const { item } = await create({ title: "Review candidate " + i, type: "Task", author: "fixture" }, { pmRoot: f.pmRoot, noExtensions: true });
    ids.push(item.id);
  }
  f.git("add", "--", ".agents/pm");
  f.git("commit", "-qm", "Record review fixture items");
  f.git("push", "origin", "trunk");
  const candidates = Array.from({ length: 60 }, (_, i) => 42 + i);
  const rows = ids.map(id => held(id, escapedReason + " " + id, candidates));
  const gap = { pr: 17, code: "head_evidence_unavailable", reason: "Commit evidence unavailable." } as const;
  const routine: CloseoutRow = { item: f.id, pr: 17, action: "skip", code: "duplicate_selection", reason: "Already selected",
    candidates: [17, 42], missing_evidence: [gap] };
  const checkEvidence = { code: "incomplete_merge", rule: "unavailable", reason: "Missing merge commit SHA." };
  replay(f, [...rows, routine], 0, [{ pr: 17, ...checkEvidence }]);

  f.env.PR_SIZE_DENIED = "true";
  const privateDetail = "internal " + "ghp_" + "A".repeat(36);
  f.env.PR_ERROR_DETAIL = privateDetail;
  const rejected = await f.run([...setup, ...finish]);
  assert.equal(rejected.code, 1, rejected.out);
  assert.match(rejected.out, /GitHub rejected the closeout PR body as too long \(maximum 65,536 characters\)/);
  assert.match(rejected.out, /The closeout branch was pushed\. Rerun closeout/);
  assert.doesNotMatch(rejected.out, /token requires|No branch was published/);
  assert.ok(!rejected.out.includes(privateDetail));
  assert.ok(!existsSync(f.env.PR_STATE!));
  assert.ok(f.git("ls-remote", "origin", "refs/heads/" + branch));

  delete f.env.PR_SIZE_DENIED;
  const created = await f.run([rebuild, ...finish]);
  assert.equal(created.code, 0, created.out);
  const edited = await f.run([rebuild, ...finish]);
  assert.equal(edited.code, 0, edited.out);
  const body = readFileSync(f.env.PR_BODY!, "utf8");
  assert.ok(Buffer.byteLength(body) < 65536);
  assert.match(body, /needs_review 84/);
  assert.match(body, /"duplicate_selection": 1/);
  assert.match(body, /Automatic merge is disabled/);
  const report = linkedReport(f, body);
  assert.deepEqual(report.plan, rows.map(({ item, pr, action, code, candidates, missing_evidence }) =>
    ({ item, pr, action, code, candidates, missing_evidence })));
  assert.deepEqual(report.counts, { close: 0, refuse: 0, skip: 0, needs_review: 84 });
  assert.deepEqual(report.skipped, { duplicate_selection: 1 });
  assert.deepEqual(report.skipped_evidence, [{ item: f.id, pr: 17, action: "skip", code: "duplicate_selection",
    candidates: routine.candidates, missing_evidence: [gap], check_evidence: checkEvidence,
    commit_evidence: { selection: "unreported", recheck: "unavailable" } }]);
  assert.doesNotMatch(body, /"skipped_evidence"/);
  const review = JSON.parse(f.git("show", "HEAD:" + reviewPath)) as { needs_review: unknown[] };
  assert.deepEqual(review.needs_review, [...rows].sort((a, b) => a.item < b.item ? -1 : Number(a.item > b.item))
    .map(({ item, action, candidates, missing_evidence }) => ({ item, action, candidates, missing_evidence })));
  assert.deepEqual(f.git("diff", "--name-only", "trunk", "HEAD", "--", ".agents/pm").split("\n"), [reviewPath, reportPath]);
  const receipts = readFileSync(f.env.RECEIPTS!, "utf8");
  assert.equal(receipts.match(/^pr create /gm)?.length, 2, "one API rejection and one successful create");
  assert.equal(receipts.match(/^pr edit 7 /gm)?.length, 1);
  assert.doesNotMatch(receipts, /--auto --squash/);
}));

test("closeout body budget refuses malformed receipts and a changed staged review report", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  assert.equal((await f.run(setup)).code, 0);
  const good = held(f.id, escapedReason);
  for (const invalid of [{ plan: [{ ...good, candidates: { first: 42 } }] }, {
    plan: [good], checks: [{ pr: 43, code: "incomplete_merge", rule: "unavailable", reason: null }],
  }]) {
    writeFileSync(f.env.CLOSEOUT_RECEIPT!, JSON.stringify({ command: "github closeout", dry_run: false, failed: 0, closed: 0, ...invalid }));
    const malformed = await f.run(["Close delivered tracker items"]);
    assert.equal(malformed.code, 1, malformed.out);
    assert.match(malformed.out, /Malformed closeout receipt/);
    unpublished(f.git);
  }

  replay(f, [held(f.id, escapedReason)]);
  const generated = await f.run(["Close delivered tracker items"]);
  assert.equal(generated.code, 0, generated.out);
  writeFileSync(join(f.root, reviewPath), "{not JSON\n");
  const changed = await f.run(["Gate proposed commit", preparePublication]);
  assert.equal(changed.code, 1, changed.out);
  assert.match(changed.out, /staged closeout review report differs/);
  unpublished(f.git);
  assert.ok(!existsSync(f.env.PR_STATE!));
}));

test("closeout body budget refuses private evidence that only appears in the overflow plan", async () => fixture(async f => {
  const rows = [held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates])];
  const privateDetail = "ghp_" + "A".repeat(36);
  const summaryOnly: CloseoutRow = { ...held(f.id, privateDetail), action: "skip", code: "head_checks_failed", pr: 123 };
  const superseded: CloseoutRow = { item: f.id, action: "skip", code: "duplicate_selection", pr: 123, reason: "Superseded" };
  const corpus = [
    { row: summaryOnly, checks: [] },
    { row: superseded, checks: [{ pr: 123, code: "incomplete_merge", rule: "unavailable", reason: privateDetail }] },
  ];
  for (const [index, cell] of corpus.entries()) {
    replay(f, [...rows, cell.row], 0, cell.checks);
    const result = await f.run([...(index === 0 ? setup : []), ...finish]);
    assert.equal(result.code, 1, result.out);
    assert.ok(!result.out.includes(privateDetail));
    assert.ok(!existsSync(join(f.root, reportPath)));
    unpublished(f.git);
    assert.ok(!existsSync(f.env.PR_STATE!));
  }
}));

test("closeout body budget checks the final body again before the leased push", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  const prepared = await f.run([...setup, ...beforePublication]);
  assert.equal(prepared.code, 0, prepared.out);
  writeFileSync(join(f.base, "pm-github-sync-pr.md"), "x".repeat(65535) + "\n");
  const result = await f.run([publicationStep]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /rendered closeout PR body exceeds its size budget/);
  unpublished(f.git);
  assert.ok(!existsSync(f.env.PR_STATE!));
}));

test("closeout body budget retains the fixed size diagnostic when the extension renderer is unavailable", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  Object.assign(f.env, { PR_SIZE_DENIED: "true", DIAGNOSTIC_UNAVAILABLE: "true", PR_ERROR_DETAIL: "internal response detail" });
  const result = await f.run([...setup, ...finish]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /GitHub rejected the closeout PR body as too long \(maximum 65,536 characters\)/);
  assert.match(result.out, /The closeout branch was pushed\. Rerun closeout/);
  assert.doesNotMatch(result.out, /internal response detail|Failure diagnostic unavailable|token requires/);
  assert.ok(f.git("ls-remote", "origin", "refs/heads/" + branch));
  assert.ok(!existsSync(f.env.PR_STATE!));
}));

/** Install the repository fixture generator used to check indexed tracker inputs against a commit. */
function useBundleGenerator(f: WorkflowFixture, afterGenerate = ""): void {
  const script = "generated-artifact.mts";
  writeFileSync(join(f.root, script), readFileSync(join(repoRoot, "test/fixtures/generated-artifact-consumer.ts")));
  const manifestPath = join(f.root, "tools/oracle/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { scripts: Record<string, string> };
  manifest.scripts["closeout:generate"] = "cd ../.. && node " + script + afterGenerate;
  writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");
  f.git("add", "--", script, "tools/oracle/package.json");
  f.git("commit", "-qm", "Install index-dependent fixture generator");
  f.git("push", "origin", "trunk");
  Object.assign(f.env, { GENERATED_PATHS: "selfhost.bundle", POST_CLOSEOUT_SCRIPT: "closeout:generate" });
}

test("closeout overflow is part of the caller generator snapshot", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates])]);
  useBundleGenerator(f);
  const result = await f.run([...setup, ...finish]);
  assert.equal(result.code, 0, result.out);
  linkedReport(f, readFileSync(f.env.PR_BODY!, "utf8"));
  const accepted = await bash("node generated-artifact.mts --check", f.root, f.env);
  assert.equal(accepted.code, 0, accepted.out);
}));

test("closeout refuses a caller generator that changes the prepared tracker snapshot", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  useBundleGenerator(f, " && (cd tools/oracle && npx --no-install pm update " + f.id + " --title 'Changed tracker input')");
  const result = await f.run([...setup, ...finish]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /caller post-script changed the prepared tracker/);
  unpublished(f.git);
}));

test("closeout preserves caller-owned report paths when publishing overflow and when no evidence is due", async () => fixture(async f => {
  const callerData = { [reviewPath]: '{"owner":"caller","kind":"review"}', [reportPath]: '{"owner":"caller","kind":"summary"}' };
  for (const [path, content] of Object.entries(callerData)) writeFileSync(join(f.root, path), content + "\n");
  f.git("add", "--", reviewPath, reportPath);
  f.git("commit", "-qm", "Reserve caller report paths");
  f.git("push", "origin", "trunk");
  const row = held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates]);
  replay(f, [row]);
  const published = await f.run([...setup, ...finish]);
  assert.equal(published.code, 0, published.out);
  for (const [path, content] of Object.entries(callerData)) assert.equal(f.git("show", "HEAD:" + path), content, path);
  const commit = f.git("rev-parse", "HEAD");
  const body = readFileSync(f.env.PR_BODY!, "utf8");
  const selected: string[] = [];
  for (const [path, key] of [[reportPath, "plan"], [reviewPath, "needs_review"]] as const) {
    const stem = path.slice(0, -5);
    const target = new RegExp(stem.replaceAll(".", "\\.") + "-[0-9a-f]{64}\\.json").exec(body)?.[0];
    assert.ok(target, path);
    assert.ok(body.includes("/blob/" + commit + "/" + target), target);
    const report = JSON.parse(f.git("show", "HEAD:" + target)) as Record<string, { candidates: number[] }[]>;
    assert.deepEqual(report[key]?.[0]?.candidates, row.candidates);
    selected.push(target);
  }

  replay(f, []);
  const idle = await f.run([rebuild, ...finish]);
  assert.equal(idle.code, 0, idle.out);
  for (const [path, content] of Object.entries(callerData)) assert.equal(readFileSync(join(f.root, path), "utf8"), content + "\n");

  for (const target of selected) writeFileSync(join(f.root, target), '{"owner":"caller","kind":"alternate"}\n');
  f.git("add", "--", ...selected);
  f.git("commit", "-qm", "Reserve alternate report paths");
  f.git("push", "origin", "HEAD:trunk");
  replay(f, [row]);
  const refused = await f.run([rebuild, ...finish]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /Cannot reserve the closeout report path/);
  for (const target of selected) assert.equal(readFileSync(join(f.root, target), "utf8"), '{"owner":"caller","kind":"alternate"}\n');
  assert.equal(f.git("ls-remote", "origin", "refs/heads/" + branch).split(/\s/)[0], commit);
}));


for (const [path, key] of [[reportPath, "plan"], [reviewPath, "needs_review"]] as const) {
  const stem = path.slice(0, -5);
  test(`closeout skips ignored destinations for ${path}`, async () => fixture(async f => {
    const ignore = join(f.root, ".gitignore");
    const original = readFileSync(ignore, "utf8");
    writeFileSync(ignore, original + `\n/${path}\n`);
    f.git("add", "--", ".gitignore");
    f.git("commit", "-qm", "Ignore a default closeout report path");
    f.git("push", "origin", "trunk");
    const row = held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates]);
    replay(f, [row]);

    const published = await f.run([...setup, ...finish]);
    assert.equal(published.code, 0, published.out);
    assert.equal(existsSync(join(f.root, path)), false);
    const revision = f.git("rev-parse", "HEAD");
    const body = readFileSync(f.env.PR_BODY!, "utf8");
    const digest = body.split(`/blob/${revision}/${stem}-`)[1]?.split(")")[0];
    assert.match(digest ?? "", /^[0-9a-f]{64}\.json$/);
    const alternate = `${stem}-${digest}`;
    const report = JSON.parse(f.git("show", `${revision}:${alternate}`)) as Record<string, { candidates: number[] }[]>;
    assert.deepEqual(report[key]?.[0]?.candidates, row.candidates);

    f.git("switch", "trunk");
    writeFileSync(ignore, original + `\n/${path}\n/${alternate}\n`);
    f.git("add", "--", ".gitignore");
    f.git("commit", "-qm", "Ignore both closeout report destinations");
    f.git("push", "origin", "trunk");
    const refused = await f.run([rebuild, ...finish]);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /Cannot reserve the closeout report path/);
    for (const blocked of [path, alternate]) assert.equal(existsSync(join(f.root, blocked)), false);
    assert.equal(f.git("ls-remote", "origin", "refs/heads/" + branch).split(/\s/)[0], revision);
  }));
}

test("close-only overflow preserves caller-owned summary with automatic landing enabled", async () => fixture(async f => {
  const callerData = '{"owner":"caller","kind":"summary"}';
  writeFileSync(join(f.root, reportPath), callerData + "\n");
  f.git("add", "--", reportPath);
  f.git("commit", "-qm", "Reserve the standard summary path");
  f.git("push", "origin", "trunk");
  const applied = await f.run([...setup, "Close delivered tracker items"]);
  assert.equal(applied.code, 0, applied.out);
  const receipt = JSON.parse(readFileSync(join(f.base, "pm-github-closeout.json"), "utf8")) as { closed: number; plan: CloseoutRow[] };
  assert.equal(receipt.closed, 1);
  const row = receipt.plan.find(candidate => candidate.action === "close");
  assert.ok(row);
  const candidates = [...boundaryCandidates, ...boundaryCandidates];
  const superseded: CloseoutRow = { item: f.id, action: "skip", code: "duplicate_selection", pr: 43, reason: "Superseded", candidates };
  replay(f, [row, superseded], receipt.closed);
  const result = await f.run(finish);
  assert.equal(result.code, 0, result.out);
  assert.equal(f.git("show", "HEAD:" + reportPath), callerData);
  const body = readFileSync(f.env.PR_BODY!, "utf8");
  const revision = f.git("rev-parse", "HEAD");
  const escapedRevision = revision + "/";
  const target = body.split(escapedRevision + ".agents/pm/closeout-summary-")[1]?.split(")")[0];
  assert.match(target ?? "", /^[0-9a-f]{64}\.json$/);
  const report = JSON.parse(f.git("show", "HEAD:.agents/pm/closeout-summary-" + target)) as {
    plan: CloseoutRow[]; skipped_evidence: CloseoutRow[];
  };
  assert.equal(report.plan[0]?.action, "close");
  assert.deepEqual(report.skipped_evidence[0]?.candidates, candidates);
  assert.doesNotMatch(body, /Automatic merge is disabled|closeout-review\.json|"skipped_evidence"/);
  assert.match(readFileSync(f.env.RECEIPTS!, "utf8"), /pr merge 7 .*--auto --squash/);
}));

test("closeout diagnoses PR refusal causes from evidence beyond the HTTP status", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  const cases = [
    { error: "HTTP 403: You have exceeded a secondary rate limit", advice: /rate-limited the closeout PR operation/, excluded: /token requires/ },
    { error: "HTTP 429: Too Many Requests", advice: /rate-limited the closeout PR operation/, excluded: /token requires/ },
    { error: "HTTP 403: Forbidden", advice: /refused to create or update/, excluded: /token requires|rate-limited/ },
    { error: "HTTP 403: Resource not accessible by integration", advice: /token requires/, excluded: /rate-limited/ },
  ];
  for (const [index, cell] of cases.entries()) {
    f.env.PR_REFUSAL = cell.error + "\nprivate response detail";
    const result = await f.run([...(index === 0 ? setup : [rebuild]), ...finish]);
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, cell.advice);
    assert.doesNotMatch(result.out, cell.excluded);
    assert.doesNotMatch(result.out, /private response detail|No branch was published/);
    assert.ok(!existsSync(f.env.PR_STATE!));
  }
}));
