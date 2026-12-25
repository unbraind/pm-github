/** Schedule peer edits at read/write boundaries while retaining all real SDK persistence. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { PmClient, create, get, update, close, comments, docs, deleteItem, mutateItem, readSettings, getItemPath, getHistoryPath, runWithActiveExtensions, setActiveExtensionServices, runWithReproducibleProcessEnvironment, PmCliError } from "@unbrained/pm-cli/sdk";
import { checkCloseoutHead, runCloseout, compactCloseoutReport, type CloseoutApi, type CloseoutObserver } from "../closeout.ts";

const repo = "fixture/project";
const prUrl = (number: number) => `https://github.com/${repo}/pull/${number}`;
const boundaries = ["snapshot", ...[1, 2].flatMap(n => ["pull", "protection", "rules", "checks", "statuses", "commits"].map(step => `${n}:${step}`)), "history", "selection", "before_close", "locked"];
const edits = ["retag", "criteria", "second_claim", "peer_close", "comment", "links"] as const;

/** Initialize one non-git tracker and inject edits at an observed real operation boundary. */
async function interleave(boundary: string, edit: typeof edits[number] | "withdrawn" | "aba", twice = false, extraItems = false, changingSelection = false) {
  const root = mkdtempSync(join(tmpdir(), "closeout-revision-"));
  const sdk = { pmRoot: root, noExtensions: true };
  try {
    const initialized = spawnSync(join(import.meta.dirname, "../node_modules/.bin/pm"), ["--pm-path", root, "init", "fixture"], {
      cwd: root, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) },
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    assert.equal(existsSync(join(root, ".git")), false);
    const item = (await create({ title: "Revision-bound delivery", type: "Issue", author: "fixture", acceptanceCriteria: "Original criteria" }, sdk)).item;
    const clock = { PM_CLOCK: "2090-01-01T00:00:00Z", PM_SEED: "revision-aba" };
    const setCriteria = (value: string) => runWithReproducibleProcessEnvironment(clock, () => update(item.id, { acceptanceCriteria: value }, sdk));
    const selectFirst = () => update(item.id, { status: "in_progress", tags: `delivery-pr:${prUrl(1)}` }, sdk);
    if (edit === "aba") await runWithReproducibleProcessEnvironment(clock, selectFirst);
    else await selectFirst();
    const others: string[] = [];
    if (extraItems) for (let n = 0; n < 2; n++) {
      const extra = (await create({ title: `Independent item ${n}`, type: "Issue", author: "fixture" }, sdk)).item;
      await update(extra.id, { status: "in_progress", tags: n === 0 ? `delivery-pr:${prUrl(1)}` : undefined }, sdk);
      others.push(extra.id);
    }
    let independentClosed = false;
    let injected = 0;
    let lockedRefusals = 0;
    let lockedVisits = 0;
    let fetches = 0;
    /** A genuine peer operation; lock contention must refuse it before any persistence. */
    const peer = async () => {
      if (edit === "aba") {
        const client = new PmClient(sdk);
        const original = await client.readItemRevision(item.id);
        await setCriteria("Temporary peer criteria");
        await setCriteria("Original criteria");
        assert.deepEqual(await client.readItemRevision(item.id), original);
      } else if (edit === "peer_close") await close(item.id, "Peer closure", { author: "peer", resolution: "Peer", expectedResult: "Peer", actualResult: "Peer" }, sdk);
      else if (edit === "comment") await comments(item.id, { add: "Peer annotation", author: "peer" }, sdk);
      else if (edit === "links") await docs(item.id, { add: ["README.md"], author: "peer" }, sdk);
      else await update(item.id, edit === "retag" ? { tags: `delivery-pr:${prUrl(2)}` }
        : edit === "withdrawn" ? { tags: "fixture-withdrawn" }
        : edit === "second_claim" ? { addTags: [`delivery-pr:${prUrl(2)}`] }
        : { acceptanceCriteria: `Peer criteria ${injected}` }, sdk);
    };
    const observe = async (point: string) => {
      if (point === "locked") lockedVisits++;
      if (point === "locked" && extraItems && !independentClosed) {
        independentClosed = true;
        await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
          await update(others[1]!, { title: "Independent peer update" }, sdk);
          await close(others[1]!, "Independent peer closure", { resolution: "Peer", expectedResult: "Peer", actualResult: "Peer" }, sdk);
        });
      }
      if (point !== boundary || injected >= (twice ? 2 : 1)) return;
      injected++;
      if (point === "locked") {
        await assert.rejects(peer, (error: unknown) => error instanceof PmCliError && error.code === "lock_conflict");
        lockedRefusals++;
      } else await peer();
    };
    const observer: CloseoutObserver = observe;
    let currentPr = 1;
    const api: CloseoutApi = { base: "https://api.github.com", next: () => undefined, get: async endpoint => {
      fetches++;
      if (endpoint.includes("/pulls?")) {
        return { body: JSON.stringify((injected ? [1, 2] : [1]).map(number => ({
          number, merged_at: "2099-10-08T00:00:00Z", updated_at: "2099-10-08T00:00:00Z",
        }))) };
      }
      const number = Number(/\/pulls\/(\d+)/.exec(endpoint)?.[1]);
      const kind = endpoint.includes("/commits?") ? "commits" : endpoint.includes("/pulls/") ? "pull"
        : endpoint.includes("/protection/") ? "protection" : endpoint.includes("/rules/") ? "rules"
        : endpoint.includes("/check-runs") ? "checks" : "statuses";
      if (kind === "pull") currentPr = number;
      const head = currentPr.toString().repeat(40);
      const value = kind === "pull" ? { number, body: edit === "withdrawn" && injected ? "" : `Closes ${item.id}${extraItems ? `\nCloses ${others[0]}` : ""}`, merged: true, commits: 0,
        merged_at: "2099-10-08T00:00:00Z", merge_commit_sha: "b".repeat(40), html_url: prUrl(number),
        head: { sha: head }, base: { ref: "main", repo: { full_name: repo } } }
        : kind === "protection" ? { contexts: ["CI"], checks: [] }
        : kind === "checks" ? { total_count: 1, check_runs: [{ name: "CI", head_sha: head, status: "completed", conclusion: "success", app: { id: 7 } }] } : [];
      await observe(`${currentPr}:${kind}`);
      return { body: JSON.stringify(value) };
    } };
    const selector = changingSelection ? { since: "2099-01-01" } : { pr: ["1", "2"] };
    const report = await runCloseout(root, repo, { ...selector, apply: true }, api, observer);
    const final = (await get(item.id, { depth: "full" }, sdk)).item;
    const history = readFileSync(join(root, "history", `${item.id}.jsonl`), "utf8").trim().split("\n").map(line => JSON.parse(line) as { op: string; author: string; before_hash: string; after_hash: string });
    assert.equal(injected, twice ? 2 : 1);
    assert.equal(report.failed, 0);
    if (extraItems) {
      assert.equal((await get(others[0]!, {}, sdk)).item.status, "closed");
      const otherHistory = readFileSync(join(root, "history", `${others[0]}.jsonl`), "utf8");
      assert.equal(otherHistory.split('"op":"close"').length - 1, 1);
      assert.equal((await get(others[1]!, {}, sdk)).item.close_reason, "Independent peer closure");
    }
    if (boundary === "locked") {
      assert.equal(lockedRefusals, 1);
      assert.equal(report.closed, extraItems ? 2 : 1);
    } else if (edit === "peer_close") {
      assert.equal(report.closed, 0);
      assert.equal(final.close_reason, "Peer closure");
      assert.ok(report.plan.every(row => row.code === "already_terminal"));
    } else if (edit === "withdrawn") {
      assert.equal(report.closed, 0);
      assert.equal(final.status, "in_progress");
      assert.deepEqual(report.plan.map(row => ({ action: row.action, candidates: row.candidates })), [{ action: "needs_review", candidates: [1] }]);
      assert.match(report.plan[0]!.reason, /fresh selection found no delivery evidence/);
    } else if (edit === "second_claim" || twice) {
      assert.equal(report.closed, 0);
      assert.equal(final.status, "in_progress");
      assert.ok(report.plan.every(row => row.action === "needs_review"));
      if (twice) {
        if (edit === "criteria") assert.equal(lockedVisits, 0, "native expectHash refuses both edits before the mutation hook");
        assert.match(report.plan[0]!.reason, /changed again/);
        for (const projection of [report, compactCloseoutReport(report)]) {
          assert.ok(projection.plan.every(row => row.missing_evidence?.some(gap => gap.code === "item_revision_conflict")));
        }
      }
    } else assert.equal(report.closed, extraItems ? 2 : 1);
    if (report.closed) {
      const chosen = (JSON.parse(final.close_reason!) as { pr: number }).pr;
      assert.equal(chosen, boundary !== "locked" && edit === "retag" ? 2 : 1);
      assert.deepEqual(final.tags, [`delivery-pr:${prUrl(chosen)}`]);
      assert.equal(final.expected_result, final.acceptance_criteria);
      assert.match(final.resolution!, new RegExp(`pull/${chosen} `));
      const eventIndex = history.findIndex(event => event.op === "close" && event.author === "pm-github");
      assert.equal(history[eventIndex]!.before_hash, history[eventIndex - 1]!.after_hash);
      assert.equal(history.filter(event => event.op === "close" && event.author === "pm-github").length, 1);
    } else assert.equal(history.filter(event => event.op === "close" && event.author === "pm-github").length, 0);
    assert.ok(fetches <= 24, "at most one re-selection");
    return report;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const boundary of boundaries) for (const edit of edits) {
  test(`revision-bound closeout: ${edit} at ${boundary}`, async () => { await interleave(boundary, edit); });
}
test("revision-bound closeout holds a second concurrent change after one re-selection", async () => { await interleave("before_close", "criteria", true); });

test("revision-bound closeout holds when direct delivery evidence disappears on retry", async () => {
  await interleave("before_close", "withdrawn");
});

test("revision-bound closeout holds same-hash ABA edits across both attempts", async () => {
  await interleave("before_close", "aba", true);
});

test("revision-bound closeout retries only its item and isolates its guard from other writes", async () => {
  await interleave("1:pull", "retag", false, true);
});

test("revision-bound since retry retains attribution for both initial and newly selected PRs", async () => {
  const report = await interleave("before_close", "retag", false, false, true);
  assert.deepEqual(report.attribution.map(evidence => evidence.pr), [1, 2]);
  assert.ok(report.plan.some(row => row.pr === 2 && row.action === "close"));
  assert.ok(report.checks.some(gate => gate.pr === 2 && gate.ok));
});

test("closeout refuses a removed authoritative snapshot before fetching or mutating", async () => {
  const root = mkdtempSync(join(tmpdir(), "closeout-removed-"));
  try {
    const sdk = { pmRoot: root, noExtensions: true };
    const initialized = spawnSync(join(import.meta.dirname, "../node_modules/.bin/pm"), ["--pm-path", root, "init", "fixture"], { cwd: root, encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    const item = (await create({ title: "Removed peer item", type: "Issue", author: "fixture" }, sdk)).item;
    const api: CloseoutApi = { base: "https://api.github.com", next: () => undefined, get: async () => { throw new Error("Must not fetch"); } };
    await assert.rejects(() => runCloseout(root, repo, { pr: "1", apply: true }, api, async point => {
      if (point === "listed") await deleteItem(item.id, { author: "peer" }, sdk);
    }), /snapshot unavailable/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** Exercise implicit SDK unblocking, including refused side effects during a re-selection. */
async function dependentScenario(mode: "stable" | "new_dependent" | "changed" | "retry_changed" | "edited" | "retry_edited" | "retry_handled" | "retry_separate_pr" | "handled" | "foreign" | "foreign_race" | "competing_owner" | "revision_then_foreign" | "owner_corrected" | "owner_still_foreign") {
  const root = mkdtempSync(join(tmpdir(), "closeout-dependent-"));
  const sdk = { pmRoot: root, noExtensions: true };
  try {
    const initialized = spawnSync(join(import.meta.dirname, "../node_modules/.bin/pm"), ["--pm-path", root, "init", "fixture"], { cwd: root, encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    const blocker = (await create({ title: "Blocker delivery", type: "Issue", author: "fixture" }, sdk)).item.id;
    const dependent = "fixture-dependent";
    const addDependent = async () => {
      await create({ id: dependent, title: "Dependent delivery", type: "Issue", author: "fixture" }, sdk);
      await update(dependent, { status: "blocked", blockedBy: blocker }, sdk);
    };
    const other = (await create({ title: "Peer prerequisite", type: "Issue", author: "fixture" }, sdk)).item.id;
    await update(blocker, { status: "in_progress" }, sdk);
    if (mode !== "new_dependent") await addDependent();
    /** Apply a real peer ownership edit without changing the dependent’s blocker. */
    const setOwner = async (repo: string, id = dependent) => mutateItem({
      pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update",
      mutate: document => {
        document.metadata.github_url = `https://github.com/${repo}/issues/7`;
        return { changedFields: ["github_url"] };
      },
    });
    if (mode === "foreign") await setOwner("other/project");
    if (mode === "competing_owner") await setOwner(repo);
    const files = [getItemPath(root, "Issue", dependent), getHistoryPath(root, dependent)];
    let before = mode === "new_dependent" ? [] : files.map(file => readFileSync(file, "utf8"));
    const ownerCorrected = mode === "owner_corrected";
    const directAfterRefusal = ownerCorrected || mode === "owner_still_foreign";
    const separatePr = mode === "retry_separate_pr";
    const revisionThenForeign = mode === "revision_then_foreign";
    const separatelyAuthorized = mode === "handled" || mode === "retry_handled" || separatePr || ownerCorrected;
    const peerEdit = mode === "edited" || mode === "retry_edited";
    const retryBlocker = mode === "retry_changed" || mode === "retry_edited" || mode === "retry_handled" || separatePr;
    let locks = 0;
    let attempts = 0;
    const api: CloseoutApi = { base: "https://api.github.com", next: () => undefined, get: async endpoint => {
      const head = "a".repeat(40);
      const number = Number(/\/pulls\/(\d+)/.exec(endpoint)?.[1]);
      const link = (id: string) => `Closes https://github.com/${repo}/blob/main/.agents/pm/issues/${id}.toon`;
      const body = number === 3 ? link(dependent) : number === 2 ? link(revisionThenForeign || directAfterRefusal ? other : dependent)
        : [link(blocker), ...(!separatePr && !directAfterRefusal && (separatelyAuthorized || mode === "foreign_race" || mode === "competing_owner") ? [link(dependent)] : [])].join("\n");
      const value = endpoint.includes("/commits?") ? [] : endpoint.includes("/pulls/") ? { number,
        body, merged: true, commits: 0,
        merged_at: "2099-10-08T00:00:00Z", merge_commit_sha: "b".repeat(40), html_url: prUrl(number),
        head: { sha: head }, base: { ref: "main", repo: { full_name: repo } } }
        : endpoint.includes("/protection/") ? { contexts: ["CI"], checks: [] }
        : endpoint.includes("/check-runs") ? { total_count: 1, check_runs: [{ name: "CI", head_sha: head, status: "completed", conclusion: "success", app: { id: 7 } }] } : [];
      return { body: JSON.stringify(value) };
    } };
    const report = await runCloseout(root, repo, { pr: directAfterRefusal ? ["1", "2", "3"] : separatePr || revisionThenForeign ? ["1", "2"] : ["1"], apply: true }, api, async point => {
      if (point === "selection" && (mode === "foreign_race" || directAfterRefusal && attempts === 0)) {
        await setOwner("other/project");
        before = files.map(file => readFileSync(file, "utf8"));
      }
      if (point === "selection" && mode === "competing_owner") {
        // The target hash still matches. Both the unblock and the direct close must
        // detect the new competing item at the ownership hook and retain its receipt.
        await setOwner(repo, other);
      }
      if (point === "before_close") {
        attempts++;
        if (mode === "new_dependent" && attempts === 1) {
          await addDependent();
          before = files.map(file => readFileSync(file, "utf8"));
        }
        if (attempts === 2 && ownerCorrected) {
          const prior = (await get(dependent, {}, sdk)).item;
          assert.equal(prior.status, "blocked");
          assert.equal(prior.github_url, "https://github.com/other/project/issues/7");
          await setOwner(repo);
        }
        if (attempts === 1 && retryBlocker) await update(blocker, { title: "Peer edit before lock" }, sdk);
        if (attempts === 2 && revisionThenForeign) {
          await setOwner("other/project");
          before = files.map(file => readFileSync(file, "utf8"));
        }
      }
      if (point !== "locked") return;
      locks++;
      if ((mode === "changed" || mode === "edited" || mode === "handled" || revisionThenForeign) && locks === 1 || retryBlocker && attempts === 2 && locks === 1) {
        await runWithActiveExtensions({ path: root, noExtensions: true }, () => update(dependent, peerEdit || mode === "handled" ? { title: "Peer edit of the dependent" } : { blockedBy: other }, sdk));
      }
    });
    const item = (await get(dependent, { depth: "full" }, sdk)).item;
    assert.equal(report.failed, 0);
    assert.equal(report.closed, ownerCorrected ? 3 : separatelyAuthorized || revisionThenForeign || directAfterRefusal ? 2 : 1);
    assert.equal(item.status, mode === "stable" ? "open" : separatelyAuthorized ? "closed" : "blocked");
    if (separatelyAuthorized) {
      const decisions = report.plan.filter(row => row.item === dependent);
      assert.deepEqual(decisions.map(row => [row.action, row.pr]), [["close", ownerCorrected ? 3 : separatePr ? 2 : 1]]);
      const audit = readFileSync(files[1]!, "utf8").trim().split("\n").map(line => JSON.parse(line) as { op: string; author: string });
      assert.equal(audit.filter(event => event.op === "close" && event.author === "pm-github").length, 1);
    }
    if (mode === "new_dependent") {
      assert.equal(item.blocked_by, blocker);
      assert.equal(report.plan.find(row => row.item === dependent)?.action, "needs_review");
      assert.deepEqual(files.map(file => readFileSync(file, "utf8")), before);
    }
    if (mode === "owner_still_foreign") {
      const decisions = compactCloseoutReport(report).plan.filter(row => row.item === dependent);
      assert.deepEqual(decisions.map(row => [row.action, row.pr, row.code]), [["refuse", 3, "github_import_owner_conflict"]]);
      assert.deepEqual(files.map(file => readFileSync(file, "utf8")), before);
    }
    if (mode === "changed" || mode === "retry_changed") {
      assert.equal(item.blocked_by, other);
      // Since pm CLI 2026.12.25 the SDK itself judges the locked dependent, so a new blocker leaves nothing to refuse or review.
      assert.equal(report.plan.some(row => row.item === dependent), false);
    }
    if (peerEdit) {
      assert.equal(item.blocked_by, blocker);
      const held = report.plan.find(row => row.item === dependent)!;
      assert.equal(held.action, "needs_review");
      assert.match(held.reason, mode === "edited" ? /no delivery evidence/ : /automatic unblock held/);
      assert.equal(held.candidates, undefined);
      assert.deepEqual(held.missing_evidence, [{ pr: 1, code: mode === "retry_edited" ? "item_revision_conflict" : "needs_review", reason: held.reason }]);
    }
    if (mode === "foreign" || mode === "foreign_race" || mode === "competing_owner" || revisionThenForeign) {
      const triggerPr = revisionThenForeign ? 2 : 1;
      const compact = compactCloseoutReport(report);
      const rows = compact.plan.filter(entry => entry.item === dependent);
      assert.equal(rows.length, 1, "the dependent has one authoritative decision");
      const row = rows[0];
      assert.equal(row?.code, "github_import_owner_conflict");
      assert.equal(row?.action, "refuse");
      assert.equal(row?.pr, triggerPr);
      assert.match(row.reason, /Automatic unblock refused/);
      assert.equal(row.candidates, undefined);
      const workflow = readFileSync(new URL("../.github/workflows/pm-github-closeout.yml", import.meta.url), "utf8");
      // The closeout workflow projects the review report in one self-contained jq
      // invocation before the privacy gate and report reservation take over, so run
      // exactly that projection against the compact receipt.
      const distinct = workflow.indexOf("def distinct_decisions:");
      const start = workflow.lastIndexOf("jq '", distinct);
      const redirect = '> "${RUNNER_TEMP}/pm-github-closeout-review.json"';
      const end = workflow.indexOf(redirect, distinct) + redirect.length;
      assert.ok(distinct >= 0 && start >= 0 && end > start);
      writeFileSync(join(root, "pm-github-closeout.json"), JSON.stringify(compact));
      const published = spawnSync("bash", ["-ec", workflow.slice(start, end)], {
        encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "", RUNNER_TEMP: root, PM_SYNC_TRACKER: root },
      });
      assert.equal(published.status, 0, published.stderr);
      const artifact = JSON.parse(readFileSync(join(root, "pm-github-closeout-review.json"), "utf8"));
      assert.deepEqual(artifact, { needs_review: [], refused: [{
        item: dependent, action: "refuse", pr: triggerPr, reason: row.reason,
        missing_evidence: [{ pr: triggerPr, code: "github_import_owner_conflict", reason: row.reason }],
      }] });
      assert.deepEqual(files.map(file => readFileSync(file, "utf8")), before);
    }
    assert.equal(report.plan.filter(row => row.action === "close").length, report.closed);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const mode of ["stable", "new_dependent", "changed", "retry_changed", "edited", "retry_edited", "retry_handled", "retry_separate_pr", "handled", "foreign", "foreign_race", "competing_owner", "revision_then_foreign", "owner_corrected", "owner_still_foreign"] as const) test(`revision-bound SDK dependent update: ${mode}`, async () => {
  await dependentScenario(mode);
});


/** Pause the real SDK between its item write and history append, without replacing either write. */
test("closeout binds acceptance history to the same authoritative document revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "closeout-history-revision-"));
  const sdk = { pmRoot: root, noExtensions: true };
  let releasePeer = () => {};
  let peer: Promise<unknown> | undefined;
  try {
    const initialized = spawnSync(join(import.meta.dirname, "../node_modules/.bin/pm"), ["--pm-path", root, "init", "fixture"], { cwd: root, encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr);
    const id = await runWithReproducibleProcessEnvironment({ PM_CLOCK: "2026-10-01T00:00:00Z", PM_SEED: "history-revision", PM_CLOCK_TICK_MS: "1" }, async () => {
      const item = (await create({ title: "Acceptance history revision", type: "Issue", acceptanceCriteria: "Original criteria", author: "fixture" }, sdk)).item;
      await update(item.id, { status: "in_progress" }, sdk);
      return item.id;
    });
    let signalWritten = () => {};
    const written = new Promise<void>(resolve => { signalWritten = resolve; });
    const resume = new Promise<void>(resolve => { releasePeer = resolve; });
    peer = runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionServices({ overrides: [{ layer: "project", name: "history-append-barrier", service: "history_append", run: async () => {
        signalWritten();
        await resume;
        return { handled: false };
      } }] });
      await runWithReproducibleProcessEnvironment({ PM_CLOCK: "2026-10-20T00:00:00Z", PM_SEED: "peer-history" }, () =>
        PmClient.forActiveExtensionHost(sdk).update(id, { acceptanceCriteria: "Peer criteria after the merge" }));
    });
    await written;
    assert.equal((await get(id, {}, sdk)).item.acceptance_criteria, "Peer criteria after the merge");
    const head = "a".repeat(40);
    const api: CloseoutApi = { base: "https://api.github.com", next: () => undefined, get: async endpoint => {
      const value = endpoint.includes("/commits?") ? [] : endpoint.includes("/pulls/") ? { number: 1, body: `Closes ${id}`, merged: true, commits: 0,
        merged_at: "2026-10-08T00:00:00Z", merge_commit_sha: "b".repeat(40), html_url: prUrl(1), head: { sha: head }, base: { ref: "main", repo: { full_name: repo } } }
        : endpoint.includes("/protection/") ? { contexts: ["CI"], checks: [] }
        : endpoint.includes("/check-runs") ? { total_count: 1, check_runs: [{ name: "CI", head_sha: head, status: "completed", conclusion: "success", app: { id: 7 } }] } : [];
      return { body: JSON.stringify(value) };
    } };
    const report = await runCloseout(root, repo, { pr: "1", apply: true }, api, async point => {
      if (point === "selection") { releasePeer(); await peer; }
    });
    assert.equal(report.closed, 0);
    assert.equal(report.plan[0]!.action, "needs_review");
    assert.equal((await get(id, {}, sdk)).item.status, "in_progress");
    assert.ok(!readFileSync(join(root, "history", `${id}.jsonl`), "utf8").includes('"op":"close"'));
  } finally {
    releasePeer();
    await peer;
    rmSync(root, { recursive: true, force: true });
  }
});

test("closeout verifies the raw evidence page endpoint before URL normalization", async () => {
  const base = "https://api.github.com";
  const head = "a".repeat(40);
  const path = `/repos/${repo}/commits/${head}`;
  const clean = `${base}${path}/check-runs?page=2`;
  const pr = { number: 1, body: null, html_url: prUrl(1), merged: true, commits: 0,
    merged_at: "2099-10-08T00:00:00Z", merge_commit_sha: "b".repeat(40),
    head: { sha: head }, base: { ref: "main", repo: { full_name: repo } } };
  const links = [
    { url: `${base}${path}/check-runs/.\t./check-runs?page=2`, accepted: false },
    { url: clean.replace("github", "git\thub"), accepted: false },
    { url: clean.replace("/check-runs", "/%2e/check-runs"), accepted: false },
    { url: clean + "&cursor=/../x#value/%2e%2e/y", accepted: true },
  ];
  for (const { url, accepted } of links) {
    let secondPage = false;
    const api: CloseoutApi = { base, next: link => link, get: async endpoint => {
      if (endpoint === url) {
        secondPage = true;
        return { body: JSON.stringify({ total_count: 1, check_runs: [{ name: "CI", head_sha: head, status: "completed", conclusion: "success", app: { id: 7 } }] }) };
      }
      if (endpoint.includes("/check-runs")) return { body: JSON.stringify({ total_count: 1, check_runs: [] }), linkHeader: url };
      return { body: endpoint.includes("/protection/") ? JSON.stringify({ contexts: ["CI"], checks: [] }) : "[]" };
    } };
    const gate = await checkCloseoutHead(api, repo, pr);
    assert.equal(gate.code, accepted ? "head_checks_passed" : "head_evidence_unavailable", JSON.stringify(url));
    assert.equal(secondPage, accepted);
  }
});
