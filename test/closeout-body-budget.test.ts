/** Exercise the real closeout workflow with replayed CLI receipts and a local Git remote. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create, update } from "@unbrained/pm-cli/sdk";
import type { CloseoutRow } from "../closeout.ts";
import { bash, branch, finish, fixture, preparePublication, repoRoot, setup, unpublished, workflow, type WorkflowFixture } from "./helpers/closeout-workflow.ts";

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
function linkedReport(f: WorkflowFixture, body: string): {
  plan: (Omit<CloseoutRow, "reason"> & { reason?: string })[];
  counts: Record<string, number>; skipped: Record<string, number>; skipped_evidence?: unknown[];
} {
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
    item: row.item, pr: row.pr, action: row.action, code: row.code, candidates: row.candidates, missing_evidence: row.missing_evidence, reason: row.reason,
  }]);
  const receipts = readFileSync(f.env.RECEIPTS!, "utf8");
  assert.equal(receipts.match(/^pr create /gm)?.length, 1);
  assert.equal(receipts.match(/^pr edit 7 /gm)?.length, 1);
}));

test("closeout body budget keeps all 84 review items and retries create before editing the owned PR", async t => fixture(async f => {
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
  assert.deepEqual(report.plan, rows);
  assert.deepEqual(report.counts, { close: 0, refuse: 0, skip: 0, needs_review: 84 });
  assert.deepEqual(report.skipped, { duplicate_selection: 1 });
  assert.deepEqual(report.skipped_evidence, [{ item: f.id, pr: 17, action: "skip", code: "duplicate_selection",
    candidates: routine.candidates, missing_evidence: [gap], check_evidence: checkEvidence,
    commit_evidence: { selection: "unreported", recheck: "unavailable" } }]);
  assert.doesNotMatch(body, /"skipped_evidence"/);
  const review = JSON.parse(f.git("show", "HEAD:" + reviewPath)) as { needs_review: unknown[] };
  assert.deepEqual(review.needs_review, [...rows].sort((a, b) => a.item < b.item ? -1 : Number(a.item > b.item))
    .map(({ item, action, candidates, missing_evidence, reason }) => ({ item, action, candidates, missing_evidence, reason })));
  assert.deepEqual(f.git("diff", "--name-only", "trunk", "HEAD", "--", ".agents/pm").split("\n"), [reviewPath, reportPath]);
  const receipts = readFileSync(f.env.RECEIPTS!, "utf8");
  assert.equal(receipts.match(/^pr create /gm)?.length, 2, "one API rejection and one successful create");
  assert.equal(receipts.match(/^pr edit 7 /gm)?.length, 1);
  const attempts = [...receipts.matchAll(/^pr (create|edit) /gm)].map(match => match[1]);
  assert.deepEqual(attempts, ["create", "create", "edit"]);
  const namedRetries = /\bretries (create|edit)(?: and (create|edit))?\b/.exec(t.name)?.slice(1).filter(Boolean);
  assert.deepEqual(namedRetries, [...new Set(attempts.filter((operation, index) => attempts.indexOf(operation) < index))]);
  assert.doesNotMatch(receipts, /--auto --squash/);
}));

test("closeout body budget refuses malformed receipts and a changed staged review report", async () => fixture(async f => {
  replay(f, [held(f.id, escapedReason)]);
  assert.equal((await f.run(setup)).code, 0);
  const good = held(f.id, escapedReason);
  for (const invalid of [{ plan: [{ ...good, candidates: { first: 42 } }] }, {
    plan: [good], checks: [{ pr: 43, code: "incomplete_merge", rule: "unavailable", reason: null }],
  }, {
    // A dependent hold is valid only while it carries its blocker evidence; a review
    // row with neither candidates nor missing evidence loses every recoverable fact.
    plan: [{ item: f.id, pr: 42, action: "needs_review", code: "needs_review", reason: "Unattributable hold" }],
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

test("closeout publishes dependent holds that carry blocker evidence without candidates", async () => fixture(async f => {
  // The automatic unblock decision emits a needs_review row whose evidence is the blocker
  // itself: no delivery candidates, only missing_evidence. The receipt validation accepts
  // that evidence-bearing shape and the review report keeps the hold visible.
  const hold: CloseoutRow = { item: f.id, pr: 42, action: "needs_review", code: "needs_review",
    reason: "The dependent changed while its blocker closed",
    missing_evidence: [{ pr: 42, code: "needs_review", reason: "The dependent changed while its blocker closed" }] };
  replay(f, [hold]);
  const published = await f.run([...setup, ...finish]);
  assert.equal(published.code, 0, published.out);
  const review = JSON.parse(f.git("show", "HEAD:" + reviewPath)) as { needs_review: CloseoutRow[] };
  assert.deepEqual(review.needs_review, [{ item: hold.item, action: "needs_review", reason: hold.reason, missing_evidence: hold.missing_evidence }]);
  const body = readFileSync(f.env.PR_BODY!, "utf8");
  assert.match(body, /needs_review 1/);
  assert.match(body, /Automatic merge is disabled/);
  assert.ok(Buffer.byteLength(body) < 65536);
}));

test("closeout body budget refuses private evidence that only appears in the overflow plan", async () => fixture(async f => {
  const rows = [held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates])];
  const privateDetail = "ghp_" + "A".repeat(36);
  const summaryOnly: CloseoutRow = { ...held(f.id, privateDetail), action: "skip", code: "head_checks_failed", pr: 123 };
  const superseded: CloseoutRow = { item: f.id, action: "skip", code: "duplicate_selection", pr: 123, reason: "Superseded" };
  const corpus = [
    { row: summaryOnly, checks: [] },
    { row: superseded, checks: [{ pr: 123, code: "incomplete_merge", rule: "unavailable", reason: privateDetail }] },
    { row: { ...held(f.id, escapedReason), reason: privateDetail }, checks: [] },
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

test("closeout report reservation refuses clean filters that would rewrite the bytes", async () => fixture(async f => {
  // The privacy gate scans the generated bytes, so Git must stage exactly those bytes. A caller
  // clean filter that rewrites the report would commit unscanned content: the filtered destination
  // is refused, the digest-named alternate carries the exact bytes while it stays unfiltered, and
  // publication stops once every destination would change the bytes. Hashing the filtered worktree
  // bytes or the index directly, instead of the unfiltered report, would stage the rewrite.
  const contents = '{"owner":"caller","probe":"report"}\n';
  const input = join(f.base, "filtered-report.json");
  writeFileSync(input, contents);
  f.git("config", "filter.closeoutprobe.clean", "sed s/caller/rewritten-by-filter/");
  const attributes = join(f.root, ".agents/pm/.gitattributes");
  writeFileSync(attributes, "closeout-summary.json filter=closeoutprobe\n");
  f.git("add", "--", attributes);
  f.git("commit", "-qm", "Filter the standard summary destination");
  f.git("push", "origin", "trunk");
  const ready = await f.run(setup);
  assert.equal(ready.code, 0, ready.out);
  assert.notEqual(f.git("hash-object", "--path=.agents/pm/closeout-summary.json", "--", input),
    f.git("hash-object", "--no-filters", "--", input), "the probe filter must rewrite the bytes");

  const reserve = 'source "$RUNNER_TEMP/pm-github-sync-scope.sh"\nreserve_closeout_report "$REPORT_INPUT" "$REPORT_TARGET"';
  const reserved = await bash(reserve, f.root,
    { ...f.env, PM_SYNC_TRACKER: ".agents/pm", REPORT_INPUT: input, REPORT_TARGET: reportPath });
  assert.equal(reserved.code, 0, reserved.out);
  const alternate = reserved.stdout.trim();
  assert.match(alternate, /^\.agents\/pm\/closeout-summary-[0-9a-f]{64}\.json$/);
  assert.equal(readFileSync(join(f.root, alternate), "utf8"), contents, "the alternate carries the exact scanned bytes");
  assert.equal(existsSync(join(f.root, reportPath)), false, "the filtered destination stays unused");

  writeFileSync(attributes, "closeout-summary*.json filter=closeoutprobe\n");
  f.git("add", "--", attributes);
  const refused = await bash(reserve, f.root,
    { ...f.env, PM_SYNC_TRACKER: ".agents/pm", REPORT_INPUT: input, REPORT_TARGET: reportPath });
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /Cannot reserve the closeout report path/);
  assert.equal(readFileSync(join(f.root, alternate), "utf8"), contents, "no staged content changes");
}));

test("closeout reuses both committed reports over three CRLF checkouts", async () => fixture(async f => {
  const attributes = ".agents/pm/.gitattributes";
  writeFileSync(join(f.root, attributes), "*.json text eol=crlf\n");
  f.git("add", "--", attributes);
  f.git("commit", "-qm", "Check out tracker JSON with CRLF");
  f.git("push", "origin", "trunk");
  replay(f, [held(f.id, escapedReason, [...boundaryCandidates, ...boundaryCandidates])]);

  const rounds: { code: number | null; paths: string[]; diagnostic?: string }[] = [];
  const originalBlobs = new Map<string, string>();
  for (let round = 1; round <= 3; round++) {
    const prepared = await f.run(round === 1 ? setup : [rebuild]);
    assert.equal(prepared.code, 0, prepared.out);
    for (const [path, oid] of originalBlobs) {
      // Force materialization even if a branch switch would retain the same files.
      unlinkSync(join(f.root, path));
      f.git("restore", "--worktree", "--", path);
      assert.match(readFileSync(join(f.root, path), "utf8"), /\r\n/);
      assert.equal(f.git("rev-parse", ":" + path), oid);
    }
    await update(f.id, { title: "Caller tracker update " + round }, { pmRoot: f.pmRoot, noExtensions: true });
    const run = await f.run(finish);
    const paths = f.git("ls-tree", "-r", "--name-only", "HEAD", "--", ".agents/pm")
      .split("\n").filter(path => /^\.agents\/pm\/closeout-(review|summary).*\.json$/.test(path));
    rounds.push({ code: run.code, paths,
      ...(run.code !== 0 ? { diagnostic: run.out.split("\n").find(line => line.includes("::error::")) } : {}) });
    if (run.code !== 0) break;
    for (const path of paths) {
      const oid = f.git("rev-parse", "HEAD:" + path);
      assert.equal(f.git("show", "HEAD:" + path).includes("\r\n"), false);
      if (originalBlobs.has(path)) assert.equal(originalBlobs.get(path), oid);
      else originalBlobs.set(path, oid);
    }
    f.git("push", "origin", "HEAD:trunk");
  }
  assert.deepEqual(rounds, Array.from({ length: 3 }, () => ({ code: 0, paths: [reviewPath, reportPath] })));
}));

test("closeout report reservation preserves staged caller edits and deletions", async () => fixture(async f => {
  const contents = '{"workflow":"fixture"}\n';
  const base = '{"owner":"caller"}\n';
  const staged = '{"owner":"caller with staged edits"}\n';
  for (const path of [reviewPath, reportPath]) writeFileSync(join(f.root, path), base);
  f.git("add", "--", reviewPath, reportPath);
  f.git("commit", "-qm", "Reserve caller report paths");
  f.git("push", "origin", "trunk");
  const ready = await f.run(setup);
  assert.equal(ready.code, 0, ready.out);

  writeFileSync(join(f.root, reviewPath), staged);
  f.git("add", "--", reviewPath);
  f.git("rm", "--cached", "--", reportPath);
  const input = join(f.base, "rendered.json");
  writeFileSync(input, contents);
  for (const path of [reviewPath, reportPath]) {
    writeFileSync(join(f.root, path), contents);
    const reserved = await bash('source "$RUNNER_TEMP/pm-github-sync-scope.sh"\nreserve_closeout_report "$REPORT_INPUT" "$REPORT_TARGET"',
      f.root, { ...f.env, PM_SYNC_TRACKER: ".agents/pm", REPORT_INPUT: input, REPORT_TARGET: path });
    assert.equal(reserved.code, 0, reserved.out);
    const alternate = reserved.stdout.trim();
    const prefix = path.slice(0, -5) + "-";
    assert.ok(alternate.startsWith(prefix), path);
    assert.match(alternate.slice(prefix.length), /^[0-9a-f]{64}\.json$/);
    assert.equal(readFileSync(join(f.root, alternate), "utf8"), contents);
    assert.equal(readFileSync(join(f.root, path), "utf8"), contents);
  }
  assert.equal(f.git("show", ":" + reviewPath), staged.trim());
  assert.equal(f.git("ls-files", "--", reportPath), "");
}));

test("closeout replays keep V8 coverage receipts out of workflow children", async () => {
  // The coverage gate merges every child receipt before excluding non-authored paths, and Node
  // re-injects a removed coverage variable into each spawned environment, so the replay environment
  // pins the variable empty instead: children then write no receipts while the test processes keep
  // covering the authored sources. Set the variable before the fixture copies the environment.
  const receipts = mkdtempSync(join(tmpdir(), "closeout-v8-"));
  const saved = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = receipts;
  try {
    await fixture(async f => {
      assert.equal(f.env.NODE_V8_COVERAGE, "", "the replay environment must pin the coverage directory empty");
      const probe = await bash("node -e 0", f.root, f.env);
      assert.equal(probe.code, 0, probe.out);
      assert.deepEqual(readdirSync(receipts), [], "workflow children must not write coverage receipts");
    });
  } finally {
    if (saved === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = saved;
    rmSync(receipts, { recursive: true, force: true });
  }
});

for (const layout of ["inline", "overflow"] as const) {
  test(`closeout preserves distinct review reasons in the ${layout} plan and review report`, async () => fixture(async f => {
    const attribution = "Delivery attribution or chosen PR evidence is unresolved.";
    const revision = "Item revision changed again after one delivery re-selection; hold for review.";
    const candidates = layout === "inline" ? [42] : [...boundaryCandidates, ...boundaryCandidates];
    const row: CloseoutRow = { item: f.id, pr: 42, action: "needs_review", code: "needs_review", candidates, reason: attribution };
    replay(f, [row, { ...row, reason: revision }, row]);

    const result = await f.run([...setup, ...finish]);
    assert.equal(result.code, 0, result.out);
    const body = readFileSync(f.env.PR_BODY!, "utf8");
    const plan = layout === "inline"
      ? (JSON.parse(/```json\n([\s\S]*?)\n```/.exec(body)![1]!) as { plan: CloseoutRow[] }).plan
      : linkedReport(f, body).plan;
    const review = JSON.parse(f.git("show", "HEAD:" + reviewPath)) as { needs_review: { reason?: string }[] };
    assert.deepEqual({
      plan: plan.map(row => row.reason),
      review: review.needs_review.map(row => row.reason).sort(),
    }, { plan: [attribution, revision, attribution], review: [attribution, revision] });
    assert.match(body, /Automatic merge is disabled/);
    assert.ok(Buffer.byteLength(body) < 65536);
  }));
}

test("closeout bounds both Git reports and reconstructs every byte from the linked parts", async () => fixture(async f => {
  const limit = 8192;
  const boundedWorkflow = workflow.replace("closeout_report_blob_limit=16777216", `closeout_report_blob_limit=${limit}`);
  const candidates = Array.from({ length: 64 }, (_, index) => 42 + index);
  const row = { ...held(f.id, escapedReason, candidates), missing_evidence: candidates.map(pr => ({
    pr, code: "head_evidence_unavailable" as const,
    reason: (pr === 42 ? " ".repeat(2 * limit) : "") + escapedReason.repeat(pr === 42 ? 480 : 18) + `Candidate ${pr}`,
  })) };
  replay(f, [row]);
  useBundleGenerator(f);
  const occupiedIndex = ".agents/pm/closeout-review-parts.md";
  writeFileSync(join(f.root, occupiedIndex), "Caller-owned report index\n");
  f.git("add", "--", occupiedIndex);
  f.git("commit", "-qm", "Reserve the caller review index");
  f.git("push", "origin", "trunk");

  const published = await f.run([...setup, ...finish], boundedWorkflow);
  assert.equal(published.code, 0, published.out);
  const revision = f.git("rev-parse", "refs/remotes/origin/" + branch);
  const blobs = f.git("ls-tree", "-r", "-l", revision, "--", ".agents/pm").split("\n")
    .map(line => /\bblob [0-9a-f]+\s+(\d+)\t(\.agents\/pm\/closeout-.*)$/.exec(line))
    .filter(match => match !== null);
  assert.deepEqual(blobs.filter(match => Number(match[1]) > limit).map(match => match[2]), [],
    "neither generated report may exceed the blob budget");
  assert.equal(f.git("show", `${revision}:${occupiedIndex}`), "Caller-owned report index");
  const body = readFileSync(f.env.PR_BODY!, "utf8");
  assert.ok(Buffer.byteLength(body) < 65536);
  assert.match(body, /Automatic merge is disabled/);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const trailer = Buffer.from("-- end of closeout part --\n");
  const kinds = [
    ["summary", /closeout-summary-parts\.md/],
    ["review", /closeout-review-parts-[0-9a-f]{64}\.md/],
  ] as const;
  for (const [kind, indexName] of kinds) {
    const index = blobs.map(match => match[2]!).find(path => indexName.test(path));
    assert.ok(index, `${kind} has a bounded index`);
    assert.ok(body.includes(`/blob/${revision}/${index}`), `${kind} index is linked at the proposed revision`);
    const manifest = f.git("show", `${revision}:${index}`);
    assert.match(manifest, /Remove the final `-- end of closeout part --` marker/);
    const parts = [...manifest.matchAll(/^- \[Part \d+\]\(([a-z0-9.-]+)\)$/gm)].map(match => match[1]!);
    assert.ok(parts.length > 1, `${kind} spans multiple files`);
    assert.equal(new Set(parts).size, parts.length);
    const restored = Buffer.concat(parts.map(part => {
      const data = execFileSync("git", ["show", `${revision}:.agents/pm/${part}`], { cwd: f.root, env: f.env });
      decoder.decode(data);
      assert.ok(data.length > trailer.length && data.length <= limit, part);
      assert.deepEqual(data.subarray(-trailer.length), trailer);
      return data.subarray(0, -trailer.length);
    }));
    const expected = readFileSync(join(f.base, `pm-github-closeout-${kind}.json`));
    assert.ok(restored.equals(expected), `${kind} reconstructs the exact generated JSON`);
    // The digest also names every part file, so only the labeled declaration line verifies
    // the manifest's own SHA-256 metadata; an unlabeled inclusion would pass a mismatched label.
    assert.match(manifest, new RegExp("^SHA-256: `" + createHash("sha256").update(expected).digest("hex") + "`$", "m"));
    const report = JSON.parse(restored.toString("utf8")) as { needs_review?: CloseoutRow[]; plan?: CloseoutRow[] };
    const decision = (report.needs_review ?? report.plan)?.[0];
    assert.deepEqual(decision?.candidates, candidates);
    assert.deepEqual(decision?.missing_evidence, row.missing_evidence);
  }
  const accepted = await bash("node generated-artifact.mts --check", f.root, f.env);
  assert.equal(accepted.code, 0, accepted.out);
}));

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
  writeFileSync(join(f.base, "commands/sleep"), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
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
