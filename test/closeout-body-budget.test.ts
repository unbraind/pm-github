/** Exercise the real closeout workflow with replayed CLI receipts and a local Git remote. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { create } from "@unbrained/pm-cli/sdk";
import type { CloseoutRow } from "../closeout.ts";
import { branch, finish, fixture, preparePublication, setup, unpublished, type WorkflowFixture } from "./helpers/closeout-workflow.ts";

const reportPath = ".agents/pm/closeout-summary.json";
const reviewPath = ".agents/pm/closeout-review.json";
const publicationStep = "Commit gated closeout changes and open review PR";
const rebuild = "Prepare sync branch from default branch";
const beforePrepare = finish.slice(0, finish.indexOf(preparePublication));
const beforePublication = finish.slice(0, finish.indexOf(publicationStep));

/** Supply a CLI receipt without replacing the gates, tracker, Git or workflow shell. */
function replay(f: WorkflowFixture, plan: CloseoutRow[]): void {
  f.env.POST_CLOSEOUT_SCRIPT = "";
  f.env.CLOSEOUT_RECEIPT = join(f.base, "replay.json");
  writeFileSync(f.env.CLOSEOUT_RECEIPT, JSON.stringify({ command: "github closeout", dry_run: false, failed: 0, closed: 0, plan }));
}

/** Include escaped and multibyte evidence in the same shape that the CLI emits. */
function held(item: string, reason: string, candidates = [42, 43]): CloseoutRow {
  return { item, pr: 42, action: "needs_review", code: "needs_review", reason: "Ambiguous delivery",
    candidates, missing_evidence: [{ pr: 43, code: "head_evidence_unavailable", reason }] };
}

/** Require an immutable link to the actual published report and recover its JSON. */
function linkedReport(f: WorkflowFixture, body: string): { plan: Omit<CloseoutRow, "reason">[]; counts: Record<string, number>; skipped: Record<string, number> } {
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
  const routine: CloseoutRow = { item: f.id, pr: 17, action: "skip", code: "duplicate_selection", reason: "Already selected" };
  replay(f, [...rows, routine]);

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
  writeFileSync(f.env.CLOSEOUT_RECEIPT!, JSON.stringify({ command: "github closeout", dry_run: false, failed: 0, closed: 0,
    plan: [{ ...held(f.id, escapedReason), candidates: { first: 42 } }] }));
  const malformed = await f.run(["Close delivered tracker items"]);
  assert.equal(malformed.code, 1, malformed.out);
  assert.match(malformed.out, /Malformed closeout receipt/);
  unpublished(f.git);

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
  replay(f, [...rows, summaryOnly]);
  const result = await f.run([...setup, ...finish]);
  assert.equal(result.code, 1, result.out);
  assert.ok(!result.out.includes(privateDetail));
  assert.ok(!existsSync(join(f.root, reportPath)));
  unpublished(f.git);
  assert.ok(!existsSync(f.env.PR_STATE!));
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
