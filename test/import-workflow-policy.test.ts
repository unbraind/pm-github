import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@toon-format/toon";
import { acquireLockLease, close, comments, create, get, update, getHistoryPath, init, listAllComplete, listAllItemMetadata, mutateItem, mutateItemWithHistoryContext, readHistorySnapshot, readSettings, readWorkspaceTransaction, runActiveOnIndexHooks, runWithActiveExtensions, schemaAddType, setActiveExtensionHooks, PmCliError, WorkspaceTransactionInterruptedError } from "@unbrained/pm-cli/sdk";
import { importGithubAtomic, journalStepItemIds, linkImportedDependencies, listRetainedGithubImportPlans, parseImportOptions, prepareGithubImport, classifyImportError, decideEdgeError, throwImportError, resumeGithubImport, runImport, validateGithubImportPlan, type DepLinkResult, type GhIssue } from "../index.ts";
import { rememberGithubMutationGuardRefusal, withIsolatedGithubTracker } from "../refresh.ts";
import { GithubImportOwnershipError } from "../import-ownership.ts";
import { seedExistingItem } from "./helpers/import-mirror.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { packedFixtureEnvironment } from "./helpers/packed-fixture.ts";
import { assertPolicyRefusalAudit } from "./helpers/policy-refusal-audit.ts";
import { captureStderr, withEnv, withMockGithub, jsonResponse } from "./helpers/mock-github-server.ts";

const repo = "fixture/project";
const packageRoot = join(import.meta.dirname, "..");

/** Run the pinned CLI in a real disposable tracker with telemetry and extensions disabled. */
async function runNativePm(directory: string, args: string[]) {
  const result = await boundedCli(process.execPath, [join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js"),
    "--no-extensions", ...args], directory, {
    ...packedFixtureEnvironment(directory, directory), PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
}

/** A real tracker with a closed-state evidence policy, optionally scoped to native close. */
async function tracker(t: TestContext, operations?: string[], git = false, preset?: "strict") {
  const directory = mkdtempSync(join(tmpdir(), "pm-import-policy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (git) execFileSync("git", ["init", "-q", directory]);
  const pmRoot = join(directory, ".agents/pm");
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip", preset }, { pmRoot, cwd: directory, noExtensions: true });
  const policy = { id: "closed-evidence", subject: { statuses: ["closed"], operations }, effect: "refuse",
    rule: { kind: "require_fields", fields: ["resolution"] } };
  writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
  return { directory, pmRoot };
}

/** Return a synthetic source lifetime with no structured resolution. */
function issue(number: number, state: "open" | "closed"): GhIssue {
  return { number, title: `Issue ${number}`, body: "Ordinary report", state, state_reason: state === "closed" ? "completed" : null,
    labels: [], assignee: null, milestone: null, html_url: `https://github.com/${repo}/issues/${number}`,
    created_at: "2026-01-01T10:00:00Z", updated_at: "2026-02-02T10:00:00Z", closed_at: state === "closed" ? "2026-02-02T10:00:00Z" : null };
}

/** Capture documents, audit history, configuration and transaction journals. */
function snapshot(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).filter(file => relative(root, file).split(/[\\/]/)[0] !== "extensions")
    .sort().map(file => [relative(root, file), readFileSync(file, "utf8")]);
}

/** Source authority excludes the SDK's derived read caches. */
function durableSnapshot(root: string) {
  return snapshot(root).filter(([file]) => !derivedCachePath(file!));
}

test("a completed journal cannot hide reset updates without git", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  let source = issue(1, "open");
  await withMockGithub((_request, response) => jsonResponse(response, 200, [source]), async () => {
    const run = () => runImport(repo, pmRoot, parseImportOptions({ atomic: true, all: true }), {
      resolveToken: () => undefined, fetchIssueTimeline: async () => [],
    });
    await run();
    const [item] = (await listAllComplete({}, { pmRoot })).items;
    const baseline = snapshot(pmRoot).filter(([file]) => file === `issues/${item!.id}.toon` || file === `history/${item!.id}.jsonl`);
    assert.equal(baseline.length, 2);
    source = { ...source, title: "Changed after import", updated_at: "2026-03-01T10:00:00Z" };
    const first = await run();
    assert.equal(Reflect.get(first, "updated"), 1);
    for (const [file, contents] of baseline) writeFileSync(join(pmRoot, file!), contents!);
    const retried = await run();
    assert.equal(Reflect.get(retried, "updated"), 1);
    assert.equal(Reflect.get(retried, "recovered"), false);
    const oldId = Reflect.get(first, "transactionId");
    assert.notEqual(Reflect.get(retried, "transactionId"), oldId);
    assert.equal((await readWorkspaceTransaction(pmRoot, oldId))?.status, "committed");
    assert.equal((await get(item!.id, {}, { pmRoot })).item.title, source.title);
    assert.equal(Reflect.get(await run(), "unchanged"), true);
  });
});

test("a completed citation journal restores a citation after tracker reset", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  await withMockGithub((_request, response) => jsonResponse(response, 200, [issue(1, "open")]), async () => {
    const run = () => runImport(repo, pmRoot, parseImportOptions({ atomic: true }), { resolveToken: () => undefined, fetchIssueTimeline: async () => [] });
    await run();
    const [mirror] = (await listAllComplete({}, { pmRoot })).items;
    const local = (await create({ title: "Local work cites GitHub", type: "Chore", tags: `gh:${repo}#1` }, { pmRoot })).item;
    const files = [join(pmRoot, "issues", `${mirror!.id}.toon`), getHistoryPath(pmRoot, mirror!.id)];
    const baseline = files.map(file => readFileSync(file));
    const first = await run();
    assert.equal(Reflect.get(first, "local_issue_references")[0].local_item, local.id);
    files.forEach((file, index) => writeFileSync(file, baseline[index]!));
    const retried = await run();
    assert.equal(Reflect.get(retried, "recovered"), false);
    assert.notEqual(Reflect.get(retried, "transactionId"), Reflect.get(first, "transactionId"));
    assert.ok((await get(mirror!.id, { full: true }, { pmRoot })).item.dependencies?.some(edge => edge.id === local.id));
  });
});

test("a reset retires a retained plan whose SDK journal had committed", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const options = parseImportOptions({ atomic: true });
  let source = issue(1, "open");
  await withMockGithub((_request, response) => jsonResponse(response, 200, [source]), async () => {
    const deps = { resolveToken: () => undefined, fetchIssueTimeline: async () => [] };
    await runImport(repo, pmRoot, options, deps);
    const [mirror] = (await listAllComplete({}, { pmRoot })).items;
    const files = [join(pmRoot, "issues", `${mirror!.id}.toon`), getHistoryPath(pmRoot, mirror!.id)];
    const baseline = files.map(file => readFileSync(file));
    source = { ...source, title: "Updated from GitHub", updated_at: "2026-03-01T10:00:00Z" };
    await assert.rejects(runImport(repo, pmRoot, options, { ...deps,
      commitAtomic: (root, repository, entries) => importGithubAtomic(root, repository, entries, { onTransition: ({ transition }) => {
        if (transition === "committed") throw new WorkspaceTransactionInterruptedError("Stop at the committed journal");
      } }),
    }), /committed journal/);
    const [record] = await listRetainedGithubImportPlans(pmRoot);
    assert.equal((await readWorkspaceTransaction(pmRoot, record!.transactionId))?.status, "committed");
    files.forEach((file, index) => writeFileSync(file, baseline[index]!));
    const preview = await runImport(repo, pmRoot, { ...options, dryRun: true }, deps);
    assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
    assert.equal((await listRetainedGithubImportPlans(pmRoot)).length, 1);
    const retried = await runImport(repo, pmRoot, options, deps);
    assert.equal(Reflect.get(retried, "updated"), 1);
    assert.equal(Reflect.get(retried, "recovered"), false);
    assert.equal((await get(mirror!.id, {}, { pmRoot })).item.title, source.title);
    assert.deepEqual(await listRetainedGithubImportPlans(pmRoot), []);
  });
});

test("a skippable plain create leaves other closures eligible for deferral", async t => {
  const { pmRoot } = await tracker(t);
  let sources = [issue(2, "open")];
  await withMockGithub((_request, response) => jsonResponse(response, 200, sources), async () => {
    const deps = { resolveToken: () => undefined, fetchIssueTimeline: async () => [] };
    await runImport(repo, pmRoot, parseImportOptions({}), deps);
    sources = [issue(1, "closed"), issue(2, "closed")];
    const result = await runImport(repo, pmRoot, parseImportOptions({ all: true, type: "UnsupportedFixtureType" }), deps);
    assert.equal(Reflect.get(result, "skipped"), 1);
    assert.equal(Reflect.get(result, "updated"), 1);
    assert.equal(Reflect.get(result, "needs_curation")[0].issue, 2);
  });
});

test("an import refusal on an edit preserves the same GitHub closure", async t => {
  const { pmRoot } = await tracker(t);
  const policyFile = join(pmRoot, "schema/policies.json");
  const registry = JSON.parse(readFileSync(policyFile, "utf8"));
  registry.policies = Array.from({ length: 4 }, (_, index) => ({
    id: `source-edit-${index + 1}`, subject: { operations: ["import"], statuses: ["closed"] },
    effect: "refuse", rule: { kind: "field_writers", fields: ["github_updated_at"], authors: ["fixture"] },
  }));
  rmSync(policyFile);
  let source = issue(1, "closed");
  await withMockGithub((_request, response) => jsonResponse(response, 200, [source]), async () => {
    const run = (options = {}) => runImport(repo, pmRoot, parseImportOptions({ all: true, atomic: true, ...options }), {
      resolveToken: () => undefined, fetchIssueTimeline: async () => [],
    });
    await run();
    const [mirror] = (await listAllComplete({}, { pmRoot })).items;
    source = { ...source, body: "Edited report", updated_at: "2026-03-01T10:00:00Z" };
    for (const count of [1, 4]) {
      writeFileSync(policyFile, JSON.stringify({ ...registry, policies: registry.policies.slice(0, count) }));
      const before = durableSnapshot(pmRoot);
      await assert.rejects(run({ gate: true, dryRun: true }), {
        code: "workflow_policy_refused", message: count === 4 ? /1 more .*omitted/ : /source-edit-1.*field_writers/,
      });
      assert.deepEqual(durableSnapshot(pmRoot), before);
    }
    const { item } = await get(mirror!.id, {}, { pmRoot });
    assert.equal(item.status, "closed");
    assert.equal(item.closed_at, source.closed_at);
  });
});

test("an atomic recovery reports the saved closure curation receipt", async t => {
  const { directory, pmRoot } = await tracker(t);
  let source = issue(1, "closed");
  await withMockGithub((_request, response) => jsonResponse(response, 200, [source]), async server => {
    const options = parseImportOptions({ all: true, atomic: true });
    const deps = { resolveToken: () => undefined, fetchIssueTimeline: async () => [] };
    await assert.rejects(runImport(repo, pmRoot, options, { ...deps,
      commitAtomic: (root, repository, entries) => importGithubAtomic(root, repository, entries, { onTransition: ({ transition }) => {
        if (transition === "step_applied") throw new WorkspaceTransactionInterruptedError("Stop after the first step");
      } }),
    }), /was interrupted/);
    const requests = server.requests.length;
    const recovered = await runImport(repo, pmRoot, options, deps);
    assert.equal(server.requests.length, requests);
    assert.equal(Reflect.get(recovered, "replayedOriginalPlan"), true);
    const [receipt] = Reflect.get(recovered, "needs_curation");
    assert.equal(receipt.issue, 1);
    assert.deepEqual(receipt.fields, ["resolution"]);
    assert.equal(receipt.policies[0].policy_id, "closed-evidence");

    const policyFile = join(pmRoot, "schema/policies.json");
    const registry = JSON.parse(readFileSync(policyFile, "utf8"));
    registry.policies[0].rule = { kind: "authors", authors: ["fixture"] };
    writeFileSync(policyFile, JSON.stringify(registry));
    source = issue(2, "closed");
    const deferred = await runImport(repo, pmRoot, options, deps);
    assert.deepEqual(Reflect.get(deferred, "needs_curation")[0].fields, []);

    const history = join(pmRoot, "history/_workspace.jsonl");
    renameSync(history, join(directory, "workspace-history.jsonl"));
    mkdirSync(history);
    source = issue(3, "closed");
    const before = durableSnapshot(pmRoot);
    await assert.rejects(runImport(repo, pmRoot, options, deps), { code: "workflow_policy_audit_failed" });
    assert.deepEqual(durableSnapshot(pmRoot), before);
  });
});

test("closure planning distinguishes SDK snapshot errors from policy refusals", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const policyFile = join(pmRoot, "schema/policies.json");
  const registry = JSON.parse(readFileSync(policyFile, "utf8"));
  let source = issue(1, "closed");
  await withMockGithub((_request, response) => jsonResponse(response, 200, [source]), async () => {
    const run = (options = {}) => runImport(repo, pmRoot, parseImportOptions({ atomic: true, all: true, ...options }), {
      resolveToken: () => undefined, fetchIssueTimeline: async () => [],
    });
    const linked = join(pmRoot, "history", "unrelated-snapshot-link");
    symlinkSync("_workspace.jsonl", linked);
    const accepted = await run();
    assert.equal(Reflect.get(accepted, "imported"), 1);
    assert.equal(Reflect.get(accepted, "needs_curation"), undefined);
    rmSync(linked);

    source = issue(2, "closed");
    rmSync(policyFile);
    mkdirSync(policyFile);
    await assert.rejects(run({ dryRun: true }), /EISDIR|directory/);
    rmSync(policyFile, { recursive: true });
    delete registry.policies[0].subject.operations;
    writeFileSync(policyFile, JSON.stringify(registry));
    const before = durableSnapshot(pmRoot);
    const preview = await run({ dryRun: true });
    assert.equal(Reflect.get(preview, "needs_curation")[0].issue, 2);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  });
});

for (const atomic of [true, false]) test(`close-evidence defers only refused GitHub closures (${atomic ? "atomic" : "plain"})`, async t => {
  const { directory, pmRoot } = await tracker(t);
  let sources = [issue(1, "open"), issue(2, "open")];
  await withMockGithub((_request, response) => jsonResponse(response, 200, sources), async () => {
    const run = (options = {}) => runImport(repo, pmRoot, parseImportOptions({ all: true, atomic, ...options }), {
      resolveToken: () => undefined, fetchIssueTimeline: async () => [],
    });
    const native = { pmRoot, noExtensions: true };
    const policy = async (effect: "refuse" | "warn") => runNativePm(directory, [
      "--pm-path", pmRoot, "schema", "policy-put", "close-evidence", "--definition", JSON.stringify({
        effect, subject: { statuses: ["closed"] }, rule: { kind: "require_fields", fields: ["resolution", "actual_result"] },
      }),
    ]);
    rmSync(join(pmRoot, "schema/policies.json"));
    await policy("refuse");
    await runNativePm(directory, ["--pm-path", pmRoot, "schema", "policy-mode", "refuse"]);
    await run();
    const rows = async () => (await listAllComplete({}, native)).items;
    const find = async (number: number) => {
      const owner = (await rows()).find(item => item.tags?.includes(`gh:${repo}#${number}`));
      assert.ok(owner);
      return (await get(owner.id, { full: true }, native)).item;
    };
    const firstId = (await find(1)).id;
    await update((await find(2)).id, { resolution: "Fixed", actualResult: "Verified" }, native);
    sources = [issue(1, "closed"), issue(2, "closed"), issue(3, "closed")];
    const before = durableSnapshot(pmRoot);
    const preview = await run({ dryRun: true, gate: true });
    assert.equal(Reflect.get(preview, "wouldImport"), 1);
    assert.equal(Reflect.get(preview, "wouldUpdate"), 2);
    assert.deepEqual(Reflect.get(preview, "plan").map((row: { status: string }) => row.status), ["open", "closed", "open"]);
    assert.deepEqual(durableSnapshot(pmRoot), before);
    const applied = await run();
    const curation = Reflect.get(preview, "needs_curation");
    assert.deepEqual(curation.map((row: { issue: number; fields: string[]; policies: { policy_id: string }[] }) =>
      [row.issue, row.fields, row.policies.map(policy => policy.policy_id)]), [
      [1, ["resolution", "actual_result"], ["close-evidence"]], [3, ["resolution", "actual_result"], ["close-evidence"]],
    ]);
    assert.deepEqual(Reflect.get(applied, "needs_curation"), curation);
    assert.equal((await find(2)).status, "closed");
    for (const number of [1, 3]) {
      const item = await find(number);
      assert.equal(item.status, "open");
      assert.equal(item.github_state, "closed");
      assert.equal(item.github_closed_at, issue(number, "closed").closed_at);
      assert.equal(item.closed_at, undefined);
      assert.equal(item.completed_at, undefined);
      assert.equal(item.resolution, undefined);
    }
    const beforeRepeat = durableSnapshot(pmRoot);
    const repeat = await run();
    assert.equal(Reflect.get(repeat, "updated"), 0);
    assert.deepEqual(Reflect.get(repeat, "needs_curation"), curation);
    assert.deepEqual(durableSnapshot(pmRoot), beforeRepeat);
    await update(firstId, { resolution: "Fixed after triage", actualResult: "Verified after triage" }, native);
    await update((await find(3)).id, { actualResult: "Evidence for the abandoned GitHub closure" }, native);
    sources[2] = { ...issue(3, "open"), updated_at: "2026-03-01T10:00:00Z" };
    assert.equal(Reflect.get(await run(), "needs_curation"), undefined);
    assert.equal((await find(1)).id, firstId);
    assert.equal((await find(1)).status, "closed");
    assert.equal((await find(1)).resolution, "Fixed after triage");
    assert.equal((await find(3)).github_state, "open");
    assert.equal((await find(3)).actual_result, undefined);
    assert.equal((await rows()).length, 3);
    await policy("warn");
    sources[2] = { ...issue(3, "closed"), updated_at: "2026-04-01T10:00:00Z", closed_at: "2026-04-01T10:00:00Z" };
    assert.equal(Reflect.get(await run(), "needs_curation"), undefined);
    assert.equal((await find(3)).status, "closed");
    assert.equal((await find(3)).resolution, undefined);
  });
});

/** The first relative path component identifies derived caches on either path syntax. */
function derivedCachePath(file: string): boolean {
  const [folder] = file.split(/[\\/]/, 1);
  return folder === "runtime" || folder === "search";
}

test("durable snapshots exclude derived caches on both path syntaxes", () => {
  for (const separator of ["/", "\\"]) {
    for (const folder of ["runtime", "search"]) assert.equal(derivedCachePath(`${folder}${separator}cache.json`), true);
    for (const folder of ["issues", "history", "search-index"]) assert.equal(derivedCachePath(`${folder}${separator}item`), false);
  }
});

/** Record another writer's closure evidence through the native locked mutation. */
async function recordClosure(pmRoot: string, id: string, closedAt: string, resolution: string) {
  const fields = { github_closed_at: closedAt, closed_at: closedAt, completed_at: closedAt, resolution };
  await mutateItem({ pmRoot, id, settings: await readSettings(pmRoot), author: "fixture", op: "import", mutate: document => {
    Object.assign(document.metadata, fields);
    return { changedFields: Object.keys(fields) };
  } });
}

test("round three: atomic closure evidence is fenced against a newer closure and an ABA change", async t => {
  for (const change of ["new-date", "same-date", "aba"]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const first = issue(1, "closed");
    const next = { ...first, closed_at: "2026-03-01T10:00:00Z", updated_at: "2026-03-01T10:00:00Z" };
    const options = parseImportOptions({ atomic: true });
    await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [first] });
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    await update(row!.id, { resolution: "Original evidence" }, { pmRoot });
    const { item } = await get(row!.id, { full: true }, { pmRoot });
    const plan = (await prepareGithubImport(next, repo, options, undefined, item, undefined,
      { items: [item], releases: [], timeline: async () => [] }))!;
    const newEvidence = "Evidence for the newer closure";
    const currentClosure = change === "new-date" ? next.closed_at : first.closed_at!;
    const currentResolution = change === "aba" ? "Original evidence" : newEvidence;
    await assert.rejects(importGithubAtomic(pmRoot, repo, [plan], { onPlanStaged: async () => {
      if (change === "aba") await recordClosure(pmRoot, row!.id, next.closed_at, newEvidence);
      await recordClosure(pmRoot, row!.id, currentClosure, currentResolution);
    } }), /closure evidence changed/i);
    const { item: current } = await get(row!.id, {}, { pmRoot });
    assert.equal(current.github_closed_at, currentClosure);
    assert.equal(current.resolution, currentResolution);
  }
});

test("atomic closure planning refuses a match removed before the locked snapshot", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const first = issue(1, "closed");
  const options = parseImportOptions({ atomic: true });
  const dependencies = { resolveToken: () => undefined, fetchIssues: async () => [first] };
  await runImport(repo, pmRoot, options, dependencies);
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  rmSync(join(pmRoot, "issues", `${items[0]!.id}.toon`));
  await assert.rejects(runImport(repo, pmRoot, options, { ...dependencies, readItems: () => items }),
    { code: "github_import_closure_changed" });
});

test("atomic closure planning rejects ABA during source rendering after the match read", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const options = parseImportOptions({ atomic: true });
  const first = issue(1, "closed");
  await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [first] });
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await recordClosure(pmRoot, row!.id, first.closed_at!, "Evidence for the first closure");
  const later = { ...first, closed_at: "2026-03-01T10:00:00Z", updated_at: "2026-03-01T10:00:00Z" };
  const run = (fetchIssueTimeline?: () => Promise<[]>) => runImport(repo, pmRoot, options, {
    resolveToken: () => undefined, fetchIssues: async () => [later], fetchIssueTimeline,
  });
  await assert.rejects(run(async () => {
    await recordClosure(pmRoot, row!.id, later.closed_at, "Intervening evidence");
    await recordClosure(pmRoot, row!.id, first.closed_at!, "Evidence for the first closure");
    return [];
  }), { code: "github_import_closure_changed" });
  const current = (await get(row!.id, {}, { pmRoot })).item;
  assert.equal(current.github_closed_at, first.closed_at);
  assert.equal(current.resolution, "Evidence for the first closure");
  await run();
  const replanned = (await get(row!.id, {}, { pmRoot })).item;
  assert.equal(replanned.github_closed_at, later.closed_at);
  assert.equal(replanned.resolution, undefined);
});

test("atomic full import of an undated closure preserves a date written after planning", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const first = issue(1, "closed");
  const options = parseImportOptions({ atomic: true });
  await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [first] });
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  const undated = { ...first, title: "Undated source closure", closed_at: null };
  const entry = (await prepareGithubImport(undated, repo, options, undefined, row, undefined,
    { items: [row!], releases: [], timeline: async () => [] }))!;
  const newer = "2026-03-01T10:00:00Z";
  const refusal = await importGithubAtomic(pmRoot, repo, [entry], {
    onPlanStaged: () => recordClosure(pmRoot, row!.id, newer, "New closure evidence"),
  }).catch((error: unknown) => error);
  const current = (await get(row!.id, {}, { pmRoot })).item;
  assert.equal(current.github_closed_at, newer);
  assert.equal(current.resolution, "New closure evidence");
  assert.ok(refusal instanceof PmCliError);
  assert.equal(refusal.code, "github_import_closure_changed");
});

test("round three: closure fences replay their own recorded steps and admit older plans", async t => {
  for (const format of ["current", "resolution", "unversioned"]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const options = parseImportOptions({ atomic: true });
    await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [issue(1, "closed")] });
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    await update(row!.id, { resolution: "Evidence for the first closure" }, { pmRoot });
    const { item } = await get(row!.id, { full: true }, { pmRoot });
    const next = { ...issue(1, "closed"), title: "Later closure", closed_at: "2026-03-01T10:00:00Z", updated_at: "2026-03-01T10:00:00Z" };
    const entry = (await prepareGithubImport(next, repo, options, undefined, item, undefined,
      { items: [item], releases: [], timeline: async () => [] }))!;
    await assert.rejects(importGithubAtomic(pmRoot, repo, [entry], { onTransition: context => {
      if (context.transition === "step_recorded" && context.stepId?.includes("-update-"))
        throw new WorkspaceTransactionInterruptedError("Fixture interrupted before finalization");
    } }), /durable journal is resumable/);
    const [record] = await listRetainedGithubImportPlans(pmRoot);
    assert.ok(record?.closureHeads?.[row!.id]);
    for (const closureHeads of [{}, { [row!.id]: "invalid" }])
      assert.throws(() => validateGithubImportPlan({ ...record, closureHeads }), /invalid closure evidence history heads/);
    validateGithubImportPlan({ ...record, closureHeads: {},
      mutations: [{ op: "finalize", id: row!.id, set: { github_updated_at: next.updated_at } }] });
    validateGithubImportPlan({ ...record, mutations: [{ op: "finalize", id: row!.id, unset: ["assignee", "resolution"] }] });
    if (format !== "current") {
      const { closureHeads, ...older } = record;
      if (format === "resolution") older.resolutionHeads = closureHeads;
      else {
        const [saved] = older.entries;
        const match = { ...saved!.match! };
        // Released compact matches carried identity and type without a
        // source closure baseline. Keep the saved SDK rows verbatim.
        delete match.github_state;
        delete match.github_closed_at;
        older.entries = [{ ...saved!, match }];
      }
      writeFileSync(join(pmRoot, "transactions/pm-github", `${record.transactionId}.json`), JSON.stringify(older));
    }
    const again = await importGithubAtomic(pmRoot, repo, [entry]);
    assert.equal(again.recovered, true);
    const current = (await get(row!.id, {}, { pmRoot })).item;
    assert.equal(current.github_closed_at, next.closed_at);
    assert.equal(current.resolution, undefined);
  }
});

test("round three: fenced closure commits forward ambient index events and warnings", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const options = parseImportOptions({ atomic: true });
  await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [issue(1, "closed")] });
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await update(row!.id, { resolution: "Evidence for the first closure" }, { pmRoot });
  const { item } = await get(row!.id, { full: true }, { pmRoot });
  const next = { ...issue(1, "closed"), title: "Later closure", closed_at: "2026-03-01T10:00:00Z", updated_at: "2026-03-01T10:00:00Z" };
  const entry = (await prepareGithubImport(next, repo, options, undefined, item, undefined,
    { items: [item], releases: [], timeline: async () => [] }))!;
  let indexed = 0;
  const output = t.mock.method(process.stderr, "write");
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], beforeMutation: [], onRead: [], onWrite: [],
      onIndex: [{ layer: "project", name: "observe-fence-index", run: () => { indexed++; throw new Error("Fixture index hook warning"); } }] });
    const result = await importGithubAtomic(pmRoot, repo, [entry], { onTransition: async context => {
      // The transition callback is awaited inside the fenced commit, so an ambient
      // index event must reach the caller's hooks through the fence's delegates.
      if (context.transition === "committed") await runActiveOnIndexHooks({ mode: "fixture-fence" });
    } });
    assert.ok("updated" in result && result.updated >= 1);
  });
  output.mock.restore();
  assert.ok(output.mock.calls.some(call => String(call.arguments[0]).includes("extension_hook_failed:project:observe-fence-index:onIndex")));
  assert.ok(indexed > 0, "The fenced closure commit must forward ambient index events to the caller's hooks");
  assert.equal((await get(row!.id, {}, { pmRoot })).item.resolution, undefined);
});

test("round three: a failed policy audit aborts ordinary preflight before any admitted write", async t => {
  const { directory, pmRoot } = await tracker(t);
  const existing = issue(1, "open");
  const run = (sources: GhIssue[], opts = {}) => runImport(repo, pmRoot, parseImportOptions(opts), {
    resolveToken: () => undefined, fetchIssues: async () => sources,
  });
  await run([existing]);
  writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [{
    id: "required-create-field", subject: { operations: ["create"] }, effect: "refuse",
    rule: { kind: "require_fields", fields: ["resolution"] },
  }] }));
  const history = join(pmRoot, "history/_workspace.jsonl");
  renameSync(history, join(directory, "workspace-history.jsonl"));
  mkdirSync(history);
  const before = durableSnapshot(pmRoot);
  await assert.rejects(run([issue(2, "open"), { ...existing, title: "Must not update" }]), { code: "workflow_policy_audit_failed" });
  assert.deepEqual(durableSnapshot(pmRoot), before);
});

test("plain and atomic imports apply unrelated mirror changes despite a refused edge", async t => {
  for (const atomic of [false, true]) {
    const { directory, pmRoot } = await tracker(t, ["close"]);
    const issues = [{ ...issue(1, "closed"), body: "Blocked by #2" }, issue(2, "open"), issue(3, "open")];
    const run = (opts = {}) => runImport(repo, pmRoot, parseImportOptions({ atomic, state: "all", ...opts }), {
      resolveToken: () => undefined, fetchIssues: async () => issues,
    });
    await run();
    issues[2] = { ...issues[2]!, title: "Unrelated mirror update", updated_at: "2026-03-01T10:00:00Z" };
    const digest = Reflect.get(await run({ gate: true, dryRun: true, linkDeps: true }), "source_snapshot");
    assert.match(digest, /^[a-f0-9]{64}$/);
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [{
      id: "required-edge-field", subject: { operations: ["update"], statuses: ["closed"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] },
    }] }));
    const before = durableSnapshot(pmRoot);
    for (const opts of [{ gate: true, dryRun: true }, { "expect-source": digest, dryRun: true }, { "expect-source": digest }]) {
      await assert.rejects(run({ ...opts, linkDeps: true }), (error: PmCliError) => {
        assert.equal(error.code, "workflow_policy_refused");
        assert.equal(error.context.side_effects, undefined);
        return true;
      });
      assert.deepEqual(durableSnapshot(pmRoot), before);
    }
    const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
    const dependent = items.find(row => row.github_number === 1)!;
    const unrelated = items.find(row => row.github_number === 3)!;
    const auditFile = join(pmRoot, "history/_workspace.jsonl");
    const countHistory = () => readFileSync(auditFile, "utf8").trim().split("\n").length;
    const initialCount = countHistory();
    const hashes = new Set<string>();
    for (const updated of [1, 0]) {
      const result = await run({ linkDeps: true }) as {
        updated: number;
        dependencyLinkFailures?: string[];
        dependencyPolicyRefusals?: DepLinkResult["policyRefusals"];
      };
      assert.equal(result.updated, updated);
      assert.equal((await get(unrelated.id, {}, { pmRoot })).item.title, issues[2].title);
      assert.equal((await get(dependent.id, {}, { pmRoot })).item.dependencies?.some(edge => edge.kind === "blocked_by") ?? false, false);
      assert.equal(result.dependencyLinkFailures?.length, 1);
      assert.equal(result.dependencyPolicyRefusals?.length, 1);
      assert.equal("unchanged" in result, false);
      const [refusal] = result.dependencyPolicyRefusals!;
      assert.ok(refusal);
      assert.deepEqual([refusal.issue, refusal.source_item, refusal.code, refusal.policy_violation_count, refusal.policy_violations?.[0]?.policy_id],
        [1, dependent.id, "workflow_policy_refused", 1, "required-edge-field"]);
      const [audit] = refusal.side_effects ?? [];
      assert.ok(audit?.record_hash);
      assert.equal(audit.path, "history/_workspace.jsonl");
      assertPolicyRefusalAudit(auditFile, audit.record_hash, "update", "required-edge-field", dependent.id);
      hashes.add(audit.record_hash);
    }
    assert.equal(hashes.size, 2);
    assert.equal(countHistory(), initialCount + 2, "only the live edge attempts append source audits");
    renameSync(auditFile, join(directory, "workspace-history.jsonl"));
    mkdirSync(auditFile);
    await assert.rejects(run({ linkDeps: true }), { code: "workflow_policy_audit_failed" });
  }
});

test("audit receipt validation rejects the hash of an earlier refusal for the same mutation", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const { item } = await create({ title: "Needs closure evidence", type: "Issue" }, { pmRoot });
  const hashes: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(close(item.id, "Attempt closure", {}, { pmRoot }), (error: PmCliError) => {
      assert.equal(error.code, "workflow_policy_refused");
      const hash = error.context.side_effects?.[0]?.record_hash;
      assert.ok(hash);
      hashes.push(hash);
      return true;
    });
  }
  const file = join(pmRoot, "history/_workspace.jsonl");
  assertPolicyRefusalAudit(file, hashes[1]!, "close", "closed-evidence", item.id);
  assert.throws(() => assertPolicyRefusalAudit(file, hashes[0]!, "close", "closed-evidence", item.id), /newly appended refusal/);
});

test("round three: gated all-skipped selections report an empty plan and source digest", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"], true);
    const deps = { resolveToken: () => undefined, fetchIssues: async () => [{ ...issue(1, "open"), title: " " }] };
    const before = durableSnapshot(pmRoot);
    const preview = await runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true }), deps);
    assert.ok("wouldSkip" in preview && preview.wouldSkip === 1);
    assert.deepEqual("plan" in preview && preview.plan, []);
    assert.match(String("source_snapshot" in preview && preview.source_snapshot), /^[a-f0-9]{64}$/);
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true }), deps), /Imported 0 issue\(s\); 1 failed/);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  }
});

test("round three: the strict-create documentation distinguishes missing assignees from updates", async t => {
  const { pmRoot } = await tracker(t, ["close"], true, "strict");
  const { assignee: _omitted, ...absent } = issue(2, "open");
  const sources = [issue(1, "open"), absent as GhIssue];
  for (const atomic of [false, true]) {
    const result = await runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic, dryRun: true }), {
      resolveToken: () => undefined, fetchIssues: async () => sources,
    });
    const curation = ("needs_curation" in result ? result.needs_curation : undefined) as { issue: number; fields: string[] }[];
    assert.deepEqual(curation.map(row => [row.issue, row.fields.includes("assignee")]), [[1, true], [2, true]]);
  }
  const readme = readFileSync(join(packageRoot, "README.md"), "utf8");
  assert.match(readme, /existing full GitHub mirrors apply explicit unassignment\. An omitted\s+GitHub assignee preserves the current assignment/);
  assert.match(readme, /both an explicit null and an omitted assignee leave the item\s+unassigned and record assignee as a deferred field/);
});

for (const atomic of [true, false]) {
  test(`${atomic ? "atomic" : "plain"} import preserves source lifecycle under a native close policy`, async t => {
    const { pmRoot } = await tracker(t, ["close"]);
    const issues = [issue(1, "open"), issue(2, "closed")];
    const deps = { resolveToken: () => undefined, fetchIssues: async () => issues };
    const before = snapshot(pmRoot);
    const preview = await runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic, dryRun: true }), deps);
    assert.ok("wouldImport" in preview && preview.wouldImport === 2);
    assert.deepEqual(snapshot(pmRoot), before);
    const first = await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    assert.ok("imported" in first && first.imported === 2 && first.skipped === 0);
    const items = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    for (const source of issues) {
      const row = items.find(row => row.title === source.title)!;
      const { item } = await get(row.id, {}, { pmRoot });
      assert.equal(item.status, source.state);
      assert.equal(Date.parse(item.created_at!), Date.parse(source.created_at));
      assert.equal(item.github_updated_at, source.updated_at);
      assert.equal(item.closed_at, source.closed_at ?? undefined);
      assert.equal(item.completed_at, source.closed_at ?? undefined);
      assert.equal(item.resolution, undefined);
      const operations = readFileSync(getHistoryPath(pmRoot, row.id), "utf8").trim().split("\n").map(line => JSON.parse(line).op);
      assert.ok(operations.includes("import") && !operations.includes("close"));
    }
    const imported = snapshot(pmRoot);
    const repeat = await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    assert.ok("updated" in repeat && repeat.updated === 0 && repeat.imported === 0);
    assert.deepEqual(snapshot(pmRoot), imported);
    await assert.rejects(close(items.find(item => item.title === issues[0]!.title)!.id, "Local close", {}, { pmRoot }), /policy refused close.*resolution/i);
  });
}

test("plain import admits both an open issue and a deferred closure", async t => {
  const { pmRoot } = await tracker(t);
  const result = await runImport(repo, pmRoot, parseImportOptions({}), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open"), issue(2, "closed")],
  });
  assert.equal(Reflect.get(result, "imported"), 2);
  assert.deepEqual(Reflect.get(result, "needs_curation").map((row: { issue: number }) => row.issue), [2]);
  assert.deepEqual((await listAllComplete({}, { pmRoot, noExtensions: true })).items.map(row => row.status), ["open", "open"]);
});

test("gated atomic apply commits the deferred closure in its source transaction", async t => {
  const { pmRoot } = await tracker(t, undefined, true, "strict");
  const result = await runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [
      { ...issue(1, "open"), title: "Configure the dashboard", body: "Review the dashboard defaults." },
      { ...issue(2, "closed"), title: "Repair webhook delivery", body: "Acknowledge the original delivery." },
    ],
  });
  assert.equal(Reflect.get(result, "imported"), 2);
  assert.equal(Reflect.get(result, "gate").verdict, "pass");
  assert.equal((await readWorkspaceTransaction(pmRoot, Reflect.get(result, "transactionId")))?.status, "committed");
  const curation = Reflect.get(result, "needs_curation");
  assert.deepEqual(curation.map((row: { issue: number }) => row.issue), [1, 2]);
  assert.ok(curation[1].fields.includes("resolution"));
  assert.ok(curation[1].fields.includes("assignee"));
});

test("isolated schema reads handle missing settings, shared external inputs and unreadable paths", async t => {
  const directory = mkdtempSync(join(tmpdir(), "pm-schema-inputs-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "tracker");
  mkdirSync(root);
  const file = join(root, "settings.json");
  const read = () => withIsolatedGithubTracker(root, async copy => {
    const path = join(copy, "settings.json");
    return readdirSync(copy).includes("settings.json") ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  });
  assert.equal(await read(), undefined);
  writeFileSync(file, "{}");
  assert.deepEqual(await read(), {});
  const external = join(directory, "external.json");
  writeFileSync(external, "{}");
  const files = { fields: external, types: external, absent: null, blank: "  " };
  writeFileSync(file, JSON.stringify({ id_prefix: "pm-", schema: { files } }));
  const copied = (await read()).schema.files;
  assert.equal(copied.fields, copied.types);
  assert.notEqual(copied.fields, external);
  assert.equal(copied.absent, null);
  assert.equal(copied.blank, "  ");
  writeFileSync(file, JSON.stringify({ id_prefix: "pm-", schema: { files: { fields: join(external, "child") } } }));
  await assert.rejects(read(), { code: "ENOTDIR" });
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(withIsolatedGithubTracker(root, async () => undefined), { code: "EISDIR" });
});

test("plain finalization keeps native refusals for open, link-only and conflicted targets", async t => {
  for (const kind of ["open", "link-only", "owner-conflict"]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const state = kind === "open" ? "open" : "closed";
    const source = issue(1, state);
    if (kind === "link-only") {
      const { item } = await create({ title: "Existing provider owner", type: "Issue", tags: `gh:${repo}#1` }, { pmRoot });
      await seedExistingItem(pmRoot, item.id, { metadata: { ...item, jira_id: "FIX-1", github_url: source.html_url }, body: "Local work" }, "Set provider ownership");
    }
    const before = snapshot(pmRoot);
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
        beforeMutation: [{ layer: "project", name: "fixture-finalization", run: context => {
          if (context.operation !== "import") return;
          if (kind === "owner-conflict") throw new GithubImportOwnershipError(context.after!.metadata.id, `${repo}#1`, ["fixture/other#1"]);
          return { allow: false, code: "fixture_finalize_refused", message: "Fixture gate refused finalization", remediation: "Use a permitted transition." };
        } }] });
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ gate: true, dryRun: true }), {
        resolveToken: () => undefined, fetchIssues: async () => [source],
      }), { code: kind === "owner-conflict" ? "github_import_owner_conflict" : "fixture_finalize_refused" });
    });
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

test("ordinary preflight preserves a recoverable per-issue skip and still applies the valid update", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const existing = issue(1, "open");
  const fetch = (sources: GhIssue[]) => ({ resolveToken: () => undefined, fetchIssues: async () => sources });
  await runImport(repo, pmRoot, parseImportOptions({}), fetch([existing]));
  const options = { type: "UnsupportedFixtureType" };
  const batch = fetch([issue(2, "open"), { ...existing, title: "Accepted update" }]);
  const before = snapshot(pmRoot);
  await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ ...options, gate: true, dryRun: true }), batch), /create failed|planned write/);
  assert.deepEqual(snapshot(pmRoot), before);
  const result = await runImport(repo, pmRoot, parseImportOptions(options), batch);
  assert.ok("updated" in result && result.updated === 1 && result.skipped === 1 && result.imported === 0);
  const rows = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  assert.deepEqual(rows.map(row => row.title), ["Accepted update"]);
});

test("gated preview and apply agree for generated source states and policy selectors", async t => {
  let seed = 291;
  const stateCounts: number[] = [];
  const sample = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const operations of [undefined, ["close"], ["import"]]) {
    const { pmRoot } = await tracker(t, operations);
    const sources = Array.from({ length: 3 }, (_, i) => issue(i + 1, (sample() >>> 31) ? "closed" : "open"));
    stateCounts.push(new Set(sources.map(source => source.state)).size);
    const deps = { resolveToken: () => undefined, fetchIssues: async () => sources };
    const run = (options: Record<string, boolean>) => runImport(repo, pmRoot, parseImportOptions(options), deps);
    const before = snapshot(pmRoot);
    const atomic = await run({ atomic: true, gate: true, dryRun: true });
    const plain = await run({ gate: true, dryRun: true });
    assert.deepEqual(snapshot(pmRoot), before);
    const curation = Reflect.get(atomic, "needs_curation");
    assert.deepEqual(Reflect.get(plain, "needs_curation"), curation);
    const applied = await run({ atomic: true });
    assert.deepEqual(Reflect.get(applied, "needs_curation"), curation);
    const predicted = Reflect.get(atomic, "plan").map((row: { issue: number; status: string }) => [row.issue, row.status]);
    const expected = sources.map(source => [source.number, operations?.[0] === "close" ? source.state : "open"]);
    assert.deepEqual(predicted, expected);
    const items = (await listAllComplete({}, { pmRoot })).items;
    assert.deepEqual(sources.map(source => [source.number, items.find(item => item.tags?.includes(`gh:${repo}#${source.number}`))?.status]), expected);
  }
  assert.ok(stateCounts.includes(1) && stateCounts.includes(2), "exercise both single-state and mixed-state batches");
});

test("plain and atomic reopen existing mirrors under import policy", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    let source = issue(1, "closed");
    const deps = { resolveToken: () => undefined, fetchIssues: async () => [source] };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const [owner] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    const policy = { id: "native-reopen", subject: { operations: ["update"], statuses: ["open"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] } };
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
    source = issue(1, "open");
    const before = snapshot(pmRoot);
    const preview = await runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true }), deps);
    assert.ok("wouldUpdate" in preview && preview.wouldUpdate === 1);
    assert.deepEqual(snapshot(pmRoot), before);
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const { item } = await get(owner!.id, {}, { pmRoot });
    assert.equal(item.status, "open");
    assert.equal(item.closed_at, undefined);
    assert.equal(item.completed_at, undefined);
    const events = readFileSync(getHistoryPath(pmRoot, item.id), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.at(-1).op, "import");
  }
});

test("terminal reopen fields match native update bytes in plain and atomic imports", async t => {
  const { pmRoot, directory } = await tracker(t, ["close"]);
  const closed = issue(1, "closed");
  const open = { ...issue(1, "open"), updated_at: "2026-03-01T10:00:00Z" };
  const importSource = (root: string, source: GhIssue, atomic: boolean) => runImport(repo, root, parseImportOptions({ atomic }), {
    resolveToken: () => undefined, fetchIssues: async () => [source],
  });
  await importSource(pmRoot, closed, true);
  const [mirror] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  const id = mirror!.id;
  await update(id, { resolution: "Fixed", expectedResult: "Expected", actualResult: "Observed", fixedVersion: "1.2.3",
    reproSteps: "Reproduce without clearing these steps" }, { pmRoot });
  /** Clone the exact closed mirror before each independent writer. */
  const clone = (name: string) => {
    const checkout = join(directory, name);
    const root = join(checkout, ".agents/pm");
    cpSync(pmRoot, root, { recursive: true });
    return { checkout, root, file: join(root, "issues", `${id}.toon`) };
  };
  const native = clone("native");
  await runNativePm(native.checkout, ["update", id, "--status", "open"]);
  const history = await readHistorySnapshot(getHistoryPath(native.root, id), id);
  const cleared = history.entries.at(-1)!.patch.filter(patch => patch.op === "remove").map(patch => patch.path);
  assert.deepEqual(cleared.sort(), ["actual_result", "close_reason", "closed_at", "completed_at", "expected_result",
    "fixed_version", "resolution"].map(field => `/metadata/${field}`).sort());
  // Native update has no GitHub input. Apply the source provenance independently
  // before comparing the whole document, including all retained native fields.
  const provenance = {
    description: `GH issue #1: ${open.html_url} · created ${open.created_at} · updated ${open.updated_at}`,
    github_state: "open", github_state_reason: "unspecified", github_updated_at: open.updated_at,
    github_closed_at: "", github_close_reason: "",
  };
  await mutateItem({ pmRoot: native.root, id, settings: await readSettings(native.root), author: "fixture", op: "import", mutate: document => {
    Object.assign(document.metadata, provenance);
    return { changedFields: Object.keys(provenance) };
  } });
  // Each writer supplies its own clock. Compare all remaining bytes.
  const bytes = (file: string) => readFileSync(file, "utf8").replace(/^updated_at: .*$/m, 'updated_at: "<write time>"');
  for (const mode of ["plain", "atomic"]) {
    const destination = clone(mode);
    await importSource(destination.root, open, mode === "atomic");
    const { item } = await get(id, {}, { pmRoot: destination.root });
    for (const field of cleared.map(field => field.slice("/metadata/".length))) {
      assert.equal(Reflect.get(item, field), undefined, `${mode} reopen must clear ${field} as native update does`);
    }
    assert.equal(bytes(destination.file), bytes(native.file), mode);
  }
});

test("an existing documented resolution admits source closure and survives a no-op repeat", async t => {
  const { pmRoot } = await tracker(t);
  let source = issue(1, "open");
  const deps = { resolveToken: () => undefined, fetchIssues: async () => [source] };
  await runImport(repo, pmRoot, parseImportOptions({}), deps);
  const [owner] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await update(owner!.id, { resolution: "Verified by the maintainer." }, { pmRoot });
  source = issue(1, "closed");
  const preview = await runImport(repo, pmRoot, parseImportOptions({ dryRun: true, gate: true }), deps);
  assert.ok("wouldUpdate" in preview && preview.wouldUpdate === 1);
  const applied = await runImport(repo, pmRoot, parseImportOptions({}), deps);
  assert.ok("updated" in applied && applied.updated === 1 && applied.imported === 0);
  const beforeRepeat = snapshot(pmRoot);
  const repeat = await runImport(repo, pmRoot, parseImportOptions({}), deps);
  assert.ok("updated" in repeat && repeat.updated === 0 && repeat.imported === 0);
  assert.deepEqual(snapshot(pmRoot), beforeRepeat);
  const { item } = await get(owner!.id, {}, { pmRoot });
  assert.equal(item.resolution, "Verified by the maintainer.");
  assert.equal(item.closed_at, source.closed_at);
});

test("review: source reopen retires closure evidence before another closure in both modes", async t => {
  for (const atomic of [false, true]) {
    const { pmRoot } = await tracker(t);
    let source = issue(1, "open");
    const run = (options = {}) => runImport(repo, pmRoot, parseImportOptions({ atomic, ...options }), {
      resolveToken: () => undefined, fetchIssues: async () => [source],
    });
    await run();
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    await update(row!.id, { resolution: "This evidence only applies to the first closure" }, { pmRoot });
    source = issue(1, "closed");
    await run();
    source = { ...issue(1, "open"), updated_at: "2026-03-01T10:00:00Z" };
    await run();
    assert.equal((await get(row!.id, {}, { pmRoot })).item.resolution, undefined);
    source = { ...issue(1, "closed"), updated_at: "2026-04-01T10:00:00Z", closed_at: "2026-04-01T10:00:00Z" };
    const before = snapshot(pmRoot);
    const preview = await run({ gate: true, dryRun: true });
    assert.equal(Reflect.get(preview, "needs_curation")[0].issue, 1);
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

test("review: source unassignment clears a full mirror and repeats are byte-identical in both modes", async t => {
  for (const atomic of [false, true]) {
    const { pmRoot } = await tracker(t, ["close"]);
    let source: GhIssue = { ...issue(1, "open"), assignee: { login: "release-bot" } };
    const run = () => runImport(repo, pmRoot, parseImportOptions({ atomic }), {
      resolveToken: () => undefined, fetchIssues: async () => [source],
    });
    await run();
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    for (const state of ["closed", "open"] as const) {
      source = { ...issue(1, state), assignee: { login: "release-bot" } };
      await run();
      assert.equal((await get(row!.id, {}, { pmRoot })).item.assignee, "release-bot");
      const partial: Partial<GhIssue> = issue(1, state);
      delete partial.assignee;
      source = partial as GhIssue;
      await run();
      assert.equal((await get(row!.id, {}, { pmRoot })).item.assignee, "release-bot");
      source = issue(1, state);
      const result = await run();
      assert.ok("updated" in result && result.updated === 1);
      assert.equal((await get(row!.id, {}, { pmRoot })).item.assignee, undefined);
      const before = snapshot(pmRoot);
      const repeat = await run();
      assert.ok("updated" in repeat && repeat.updated === 0);
      assert.deepEqual(snapshot(pmRoot), before);
    }
  }
});

test("plain live refusals preserve provider links, cancellation diagnostics and open finalization errors", async t => {
  const { pmRoot } = await tracker(t);
  rmSync(join(pmRoot, "schema/policies.json"));
  const provider = "https://linear.app/fixture/issue/FIX-3";
  const { item: owner } = await create({ title: "Existing owner", type: "Task", description: `[linear] linear_id=fixture linear_url=${provider}` }, { pmRoot });
  const linked = { ...issue(3, "open"), body: `Mirrored from ${provider}` };
  const canceled: GhIssue = { ...issue(2, "closed"), state_reason: "not_planned" };
  const cases = [
    { source: linked, operation: "update", error: /Could not link GitHub issue/ },
    { source: linked, operation: "import", error: /Fixture live refusal/ },
    { source: canceled, operation: "import", error: /Could not cancel GitHub issue/ },
    { source: issue(1, "open"), operation: "import", error: { code: "fixture_live_refused" } },
  ];
  for (const { source, operation, error } of cases) {
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-live-refusal", run: context => {
          if (context.operation !== operation) return;
          assert.equal(context.dry_run, false);
          return { allow: false, code: "fixture_live_refused", message: "Fixture live refusal", remediation: "Use a permitted transition." };
        } }] });
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions({}), {
        resolveToken: () => undefined, fetchIssues: async () => [source],
      }), error);
    });
    if (source === linked) {
      const current = (await get(owner.id, { full: true }, { pmRoot })).item;
      assert.equal(current.description, owner.description);
      assert.equal(current.linear_id, owner.linear_id);
      assert.equal(current.linear_url, owner.linear_url);
    }
  }
});

test("plain link contention stops the batch with the existing-owner diagnostic", async t => {
  const { pmRoot } = await tracker(t);
  rmSync(join(pmRoot, "schema/policies.json"));
  const provider = "https://linear.app/fixture/issue/FIX-3";
  const { item } = await create({ title: "Existing owner", type: "Task", description: `[linear] linear_id=fixture linear_url=${provider}` }, { pmRoot });
  const { locks } = await readSettings(pmRoot);
  const lease = await acquireLockLease(pmRoot, item.id, locks.ttl_seconds, "fixture-writer");
  try {
    const before = durableSnapshot(pmRoot);
    await assert.rejects(withEnv({ PM_LOCK_WAIT_MS: "0" }, () => runImport(repo, pmRoot, parseImportOptions({}), {
      resolveToken: () => undefined,
      fetchIssues: async () => [{ ...issue(3, "open"), body: `Mirrored from ${provider}` }, issue(4, "open")],
    })), /Could not link GitHub issue #3 to its existing owner/);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  } finally {
    await lease.release();
  }
});

test("legacy atomic planning preserves unexpected errors from the submitted owner snapshot", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const source = issue(1, "open");
  await runImport(repo, pmRoot, parseImportOptions({ atomic: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [source],
  });
  const { items: [match] } = await listAllComplete({ includeBody: true }, { pmRoot, noExtensions: true });
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({ atomic: true }), undefined, match, undefined,
    { items: [match!], releases: [], timeline: async () => [] }))!;
  const error = new Error("Submitted owner snapshot field is unreadable");
  const unreadableMatch = { ...match!, get expected_result(): string { throw error; } };
  const before = durableSnapshot(pmRoot);
  await assert.rejects(() => importGithubAtomic(pmRoot, repo, [{ ...entry, fidelity: undefined, identity: undefined, match: unreadableMatch }]),
    failure => failure === error);
  assert.deepEqual(durableSnapshot(pmRoot), before);
});

test("plain live finalizer refusal stops a batch before the second issue", async t => {
  const { pmRoot } = await tracker(t);
  rmSync(join(pmRoot, "schema/policies.json"));
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-closed-finalizer", run: context => {
        if (context.operation === "import" && context.after?.metadata.status === "closed") {
          return { allow: false, code: "fixture_closed_finalizer_refused", message: "Fixture finalizer denied closure.", remediation: "Use a permitted closure." };
        }
      } }] });
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({}), {
      resolveToken: () => undefined, fetchIssues: async () => [issue(1, "closed"), issue(2, "open")],
    }), { code: "fixture_closed_finalizer_refused" });
  });
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  assert.deepEqual(items.map(item => [item.title, item.status]), [["Issue 1", "open"]]);
});

test("plain finalization fails the batch when retained dates conflict with source creation", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  rmSync(join(pmRoot, "schema/policies.json"));
  const initial = issue(1, "closed");
  const run = (sources: GhIssue[]) => runImport(repo, pmRoot, parseImportOptions({}), {
    resolveToken: () => undefined, fetchIssues: async () => sources, fetchIssueTimeline: async () => [],
  });
  await run([initial]);
  const laterCreation = { ...initial, title: "Revised issue", created_at: "2026-03-01T10:00:00Z",
    updated_at: "2026-03-02T10:00:00Z", closed_at: null };
  await assert.rejects(run([laterCreation, issue(2, "open")]), /needs a source closure date/);
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.closed_at, initial.closed_at);
});

test("policy-free dependency guard refusal fails preview and apply, including unchanged atomic mirrors", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const issues = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open")];
  const dependencies = { resolveToken: () => undefined, fetchIssues: async () => issues };
  await runImport(repo, pmRoot, parseImportOptions({ atomic: true }), dependencies);
  const before = durableSnapshot(pmRoot);
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-edge-denial", run: context => {
        if (!context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) return;
        // A thrown host error may have an arbitrary reason. Only the guard
        // dispatch can establish where this refusal came from.
        if (context.dry_run) throw new PmCliError("Fixture edge preview refusal.", 1, { code: "fixture_edge_refused" });
        return { allow: false, code: "fixture_edge_refused", remediation: "Use a permitted edge." };
      } }] });
    for (const [atomic, gate, dryRun] of [
      [true, true, true], [true, true, false], [true, false, false],
      [false, true, true], [false, true, false], [false, false, false],
    ]) {
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate, dryRun, linkDeps: true }), dependencies),
        { code: "fixture_edge_refused" });
      assert.deepEqual(durableSnapshot(pmRoot), before);
    }
  });
});

test("gated dependency validation reports an unavailable staged edge snapshot", async t => {
  const issueWithEdge = { ...issue(1, "open"), body: "Blocked by #2" };
  for (const [atomic, changed] of [[false, true], [true, true], [true, false]]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const issues = [issueWithEdge];
    const fetch = { resolveToken: () => undefined, fetchIssues: async () => issues };
    if (!changed) await runImport(repo, pmRoot, parseImportOptions({ atomic }), fetch);
    const opts = parseImportOptions({ atomic, gate: true, dryRun: true, linkDeps: true });
    const before = durableSnapshot(pmRoot);
    let reads = 0;
    const { result, stderr } = await captureStderr(() => runImport(repo, pmRoot, opts, {
      ...fetch, listItemMetadata: root => {
        if (reads++ === 0) return listAllItemMetadata(root);
        throw new PmCliError("Fixture staged edge snapshot unavailable", 1, { code: "EIO" });
      },
    }));
    assert.equal(reads, 2);
    assert.equal(Reflect.get(result, "dependencyValidation"), "unavailable");
    assert.deepEqual(Reflect.get(result, "dependencyLinkFailures"), ["dependency linking skipped: Fixture staged edge snapshot unavailable"]);
    assert.match(stderr.join("\n"), /dependency validation unavailable/);
    assert.doesNotMatch(stderr.join("\n"), /plan verified/);

    const verified = await captureStderr(() => runImport(repo, pmRoot, opts, fetch));
    assert.match(verified.stderr.join("\n"), /plan verified/);
    assert.equal(Reflect.get(verified.result, "dependencyValidation"), undefined);
    assert.equal(Reflect.get(verified.result, "unresolvedDependencyRefs"), 1);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  }
});

test("gated dependency previews report ambiguity in a staged edge", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  for (const title of ["First dependency owner", "Second dependency owner"]) {
    await create({ title, type: "Issue", description: `GH issue #2: ${issue(2, "open").html_url}` }, { pmRoot });
  }
  const before = durableSnapshot(pmRoot);
  for (const atomic of [false, true]) {
    const { result, stderr } = await captureStderr(() => runImport(repo, pmRoot,
      parseImportOptions({ atomic, gate: true, dryRun: true, linkDeps: true }),
      { resolveToken: () => undefined, fetchIssues: async () => [{ ...issue(1, "open"), body: "Blocked by #2" }] }));
    assert.equal(Reflect.get(result, "dependencyValidation"), "incomplete");
    assert.equal(Reflect.get(result, "unresolvedDependencyRefs"), 1);
    assert.match(Reflect.get(result, "dependencyLinkFailures")[0], /ambiguous_github_dependency_owner.*fixture\/project#2/);
    assert.match(stderr.join("\n"), /dependency validation incomplete/);
    assert.doesNotMatch(stderr.join("\n"), /plan verified/);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  }
});

test("ungated atomic dry run succeeds while an existing mirror has a live item lease", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const source = issue(1, "open");
  const opts = parseImportOptions({ atomic: true });
  await runImport(repo, pmRoot, opts, { resolveToken: () => undefined, fetchIssues: async () => [source] });
  const { items: [mirror] } = await listAllComplete({}, { pmRoot, noExtensions: true });
  const { locks } = await readSettings(pmRoot);
  const lease = await acquireLockLease(pmRoot, mirror!.id, locks.ttl_seconds, "fixture-writer");
  try {
    const before = durableSnapshot(pmRoot);
    const preview = await withEnv({ PM_LOCK_WAIT_MS: "0" }, () => runImport(repo, pmRoot, { ...opts, dryRun: true }, {
      resolveToken: () => undefined, fetchIssues: async () => [{ ...source, title: "Revised source" }],
    }));
    assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
    assert.deepEqual(durableSnapshot(pmRoot), before);
    await lease.fence(async () => {});
  } finally {
    await lease.release();
  }
});

test("review: active mutation guards decide staged create with the source actor and preview flag", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"], true);
    rmSync(join(pmRoot, "schema/policies.json"));
    const before = snapshot(pmRoot);
    const beforeApply = durableSnapshot(pmRoot);
    const run = (dryRun: boolean, gate = true) => runImport(repo, pmRoot, parseImportOptions({ atomic, gate, dryRun }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open")],
    });
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      const decisions: Array<[boolean, string]> = [];
      let notifications = 0;
      setActiveExtensionHooks({
        beforeCommand: [], afterCommand: [], onRead: [], onIndex: [],
        onWrite: [{ layer: "project", name: "fixture-notify", run: () => { notifications++; } }],
        beforeMutation: [{ layer: "project", name: "fixture-create", run: context => {
          if (context.operation !== "create") return;
          decisions.push([context.dry_run, context.actor.author]);
          return { allow: false, code: "fixture_create_refused", message: "Fixture gate refused the create", remediation: "Use a permitted type." };
        } }],
      });
      await assert.rejects(run(true), /Fixture gate refused the create/);
      assert.deepEqual(snapshot(pmRoot), before);
      assert.equal(notifications, 0);
      await assert.rejects(run(false), /Fixture gate refused the create|1 planned write|Imported 0 issue\(s\); 1 failed/);
      if (!atomic) {
        assert.deepEqual(durableSnapshot(pmRoot), beforeApply);
        assert.equal(notifications, 0);
        await assert.rejects(run(false, false), /Fixture gate refused the create|Imported 0 issue\(s\); 1 failed/);
      }
      assert.deepEqual(decisions.map(([dry]) => dry), atomic ? [true, false] : [true, true, false]);
      for (const [, author] of decisions) assert.equal(author, "pm-github");
    });
  }
});

for (const atomic of [false, true]) {
  const mode = atomic ? "atomic" : "plain";

  test(`round two: ${mode} gates finalization without a policy file`, async t => {
    const { pmRoot } = await tracker(t, undefined, true);
    rmSync(join(pmRoot, "schema/policies.json"));
    const sources = [issue(1, "open"), issue(2, "closed")];
    const run = (dryRun: boolean) => runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun }), {
      resolveToken: () => undefined, fetchIssues: async () => sources,
    });
    const before = durableSnapshot(pmRoot);
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      const decisions: boolean[] = [];
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-refuse-finalization", run: context => {
          if (context.operation !== "import" || context.after?.metadata.status !== "closed") return;
          decisions.push(context.dry_run);
          return { allow: false, code: "fixture_closure_refused", message: "Guard refused the closure", remediation: "Use a permitted transition." };
        } }] });
      await assert.rejects(run(true), /Guard refused the closure/);
      assert.deepEqual(durableSnapshot(pmRoot), before);
      await assert.rejects(run(false), error => {
        if (!atomic) {
          assert.deepEqual(durableSnapshot(pmRoot), before, "plain preflight leaves no item, history, or transaction plan");
          assert.ok(error instanceof PmCliError);
          assert.equal(error.code, "fixture_closure_refused");
          assert.equal(error.context.reason, "project:fixture-refuse-finalization");
          assert.deepEqual(error.context.nextSteps, ["Use a permitted transition."]);
        }
        assert.match(String(error), /Guard refused the closure/);
        return true;
      });
      assert.equal((await listAllComplete({}, { pmRoot, noExtensions: true })).items.length, 0);
      assert.deepEqual(decisions, [true, !atomic]);
    });
  });

  test(`round two: ${mode} staged guards see source identity and staged SDK reads`, async t => {
    const { pmRoot } = await tracker(t, undefined, true);
    rmSync(join(pmRoot, "schema/policies.json"));
    const sources = [issue(1, "open"), issue(2, "open")];
    const run = (dryRun: boolean) => runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun }), {
      resolveToken: () => undefined, fetchIssues: async () => sources,
    });
    const before = snapshot(pmRoot);
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      const observed: boolean[] = [];
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-scoped-create", run: async context => {
          if (context.pm_root !== pmRoot || context.operation !== "create" || context.after?.metadata.title !== "Issue 2") return;
          assert.ok((await context.sdk.list()).some(item => item.title === "Issue 1"));
          observed.push(context.dry_run);
          return { allow: false, code: "fixture_scoped_create_refused", message: "Source tracker forbids this create", remediation: "Use a permitted issue." };
        } }] });
      await assert.rejects(run(true), /Source tracker forbids this create/);
      assert.deepEqual(snapshot(pmRoot), before);
      if (atomic) await assert.rejects(run(false), /Source tracker forbids this create/);
      else await assert.rejects(run(false), { code: "fixture_scoped_create_refused", context: {
        code: "fixture_scoped_create_refused", reason: "project:fixture-scoped-create", nextSteps: ["Use a permitted issue."],
      } });
      assert.equal((await listAllComplete({}, { pmRoot, noExtensions: true })).items.length, 0);
      assert.deepEqual(observed, [true, !atomic]);
    });
  });

  test(`round two: ${mode} retires evidence on a different source closure without observing reopen`, async t => {
    const { pmRoot } = await tracker(t, undefined, true);
    let source = issue(1, "open");
    const run = (options = {}) => runImport(repo, pmRoot, parseImportOptions({ atomic, ...options }), {
      resolveToken: () => undefined, fetchIssues: async () => [source],
    });
    await run();
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    await update(row!.id, { resolution: "Evidence for the first closure" }, { pmRoot });
    source = issue(1, "closed");
    await run();
    // A changed title and a different offset can refer to the same closure instant.
    source = { ...source, title: "Edited after closing", closed_at: "2026-02-02T11:00:00+01:00" };
    await run({ gate: true, dryRun: true });
    await run({ gate: true });
    assert.equal((await get(row!.id, {}, { pmRoot })).item.resolution, "Evidence for the first closure");
    // A missing date supplies no new closure identity and cannot erase the known instant.
    source = { ...source, closed_at: null };
    await run({ gate: true });
    const undated = (await get(row!.id, {}, { pmRoot })).item;
    assert.equal(Date.parse(String(undated.github_closed_at)), Date.parse("2026-02-02T10:00:00Z"));
    assert.equal(undated.resolution, "Evidence for the first closure");

    const before = snapshot(pmRoot);
    source = { ...source, closed_at: "2026-04-01T10:00:00Z", updated_at: "2026-04-01T10:00:00Z" };
    const preview = await run({ gate: true, dryRun: true });
    assert.equal(Reflect.get(preview, "plan")[0].status, "open");
    assert.deepEqual(snapshot(pmRoot), before);
    const applied = await run({ gate: true });
    assert.deepEqual(Reflect.get(applied, "needs_curation"), Reflect.get(preview, "needs_curation"));
    const deferred = (await get(row!.id, {}, { pmRoot })).item;
    assert.equal(deferred.status, "open");
    assert.equal(deferred.resolution, undefined);
    assert.equal(deferred.closed_at, undefined);
    rmSync(join(pmRoot, "schema/policies.json"));
    await run();
    const { item } = await get(row!.id, {}, { pmRoot });
    assert.equal(item.resolution, undefined);
    assert.equal(item.github_closed_at, source.closed_at);
  });
}

test("round two: the SDK normalizes primitive guard failures at the staged boundary", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const before = snapshot(pmRoot);
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
      beforeMutation: [{ layer: "project", name: "fixture-primitive-rejection", run: () => Promise.reject("fixture guard rejected") }] });
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic: true, dryRun: true }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open")],
    }), /Extension mutation guard fixture-primitive-rejection failed/);
  });
  assert.deepEqual(snapshot(pmRoot), before);
});

test("review: requested dependency edges cannot hide an active guard denial", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const sources = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open")];
  const deps = { resolveToken: () => undefined, fetchIssues: async () => sources };
  await runImport(repo, pmRoot, parseImportOptions({}), deps);
  const before = snapshot(pmRoot);
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-edge", run: context => {
        if (context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) {
          assert.equal(context.dry_run, true);
          return { allow: false, code: "fixture_edge_refused", message: "Fixture gate refused the dependency", remediation: "Use a permitted edge." };
        }
      } }] });
    for (const atomic of [true, false]) {
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true, "link-deps": true }), deps),
        /Fixture gate refused the dependency/);
      assert.deepEqual(snapshot(pmRoot), before);
    }
  });
});

test("review: configured schemas in excluded tracker directories still resolve in both preview modes", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  await schemaAddType("Investigation", { alias: ["probe"], folder: "investigations" }, { pmRoot });
  const settingsPath = join(pmRoot, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const typeFile = join(pmRoot, settings.schema.files.types);
  const selected = join("extensions", "custom", "types.json");
  mkdirSync(join(pmRoot, "extensions", "custom"), { recursive: true });
  const schema = readFileSync(typeFile);
  writeFileSync(join(pmRoot, selected), schema);
  rmSync(typeFile);
  settings.schema.files.types = selected;
  writeFileSync(settingsPath, JSON.stringify(settings));
  const run = (options: Record<string, unknown>, number: number) => runImport(repo, pmRoot, parseImportOptions({ type: "probe", ...options }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(number, "open")],
  });
  for (const [index, atomic] of [false, true].entries()) {
    const before = snapshot(pmRoot);
    const result = await run({ atomic, gate: true, dryRun: true }, index + 1);
    assert.ok("wouldImport" in result && result.wouldImport === 1);
    assert.deepEqual(snapshot(pmRoot), before);
    await run({ atomic }, index + 1);
  }
  assert.deepEqual((await listAllComplete({}, { pmRoot, noExtensions: true })).items.map(row => row.type), ["Investigation", "Investigation"]);
  assert.deepEqual(readFileSync(join(pmRoot, selected)), schema);
});

test("review: citation refusals describe only durable source effects in both modes", async t => {
  for (const atomic of [false, true]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const fetch = (source: GhIssue) => ({ resolveToken: () => undefined, fetchIssues: async () => [source] });
    const native = { pmRoot, noExtensions: true };
    const source = issue(1, "open");
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), fetch(source));
    await create({ title: "Local work cites GitHub", type: "Chore", tags: `gh:${repo}#1` }, native);
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [{
      id: "citation-evidence", subject: { operations: ["update"], dependency: { kind: "related" } },
      effect: "refuse", rule: { kind: "require_fields", fields: ["resolution"] },
    }] }));
    const before = snapshot(pmRoot);
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true }), fetch(source)), (error: PmCliError) => {
      assert.equal(error.code, "workflow_policy_refused");
      assert.match(error.message, /citation-evidence/);
      assert.doesNotMatch(error.message, /retain it|history\/_workspace|--pm-path/);
      assert.equal(error.context.side_effects, undefined);
      assert.equal(error.context.nextSteps, undefined);
      return true;
    });
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

test("review: staged closure deferrals preserve the policy count and indicate omissions", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const fields = ["resolution", "expected_result", "repro_steps", "actual_result"];
  writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: fields.map(field => ({
    id: `needs-${field.replaceAll("_", "-")}`, subject: { operations: ["import"], statuses: ["closed"] },
    effect: "refuse", rule: { kind: "require_fields", fields: [field] },
  })) }));
  const deps = { resolveToken: () => undefined, fetchIssues: async () => [issue(1, "closed")] };
  const { stderr } = await captureStderr(async () => {
    const plan = await runImport(repo, pmRoot, parseImportOptions({ atomic: true, gate: true, dryRun: true }), deps);
    const receipt = Reflect.get(plan, "needs_curation")[0];
    assert.equal(receipt.side_effects, undefined);
    assert.equal(receipt.policy_violation_count, fields.length);
    assert.equal(receipt.policies.length, 3);
  });
  assert.match(stderr.join("\n"), /1 more .*omitted/);
});

test("review: live atomic closure deferrals keep probe audits out of source history", async t => {
  const { pmRoot } = await tracker(t);
  const deps = { resolveToken: () => undefined, fetchIssues: async () => [issue(1, "closed")] };
  const result = await runImport(repo, pmRoot, parseImportOptions({ atomic: true }), deps);
  assert.equal(Reflect.get(result, "needs_curation")[0].policy_violation_count, 1);
  assert.doesNotMatch(readFileSync(join(pmRoot, "history/_workspace.jsonl"), "utf8"), /"op":"policy_refused"/);
});

test("review: policy rendering keeps live compensation and tolerates older SDK detail shapes", () => {
  const historical = new PmCliError("Native refusal", 4, {
    code: "workflow_policy_refused", policy_violations: [{ policy_id: "state-constraint", rule: "transition", missing_fields: [] }],
  });
  assert.throws(() => throwImportError(new AggregateError([historical, new Error("Secondary failure")]), { recovery: "Compensation was incomplete." }), (error: PmCliError) => {
    assert.equal(error.context.policy_violation_count, 1);
    assert.equal(error.context.side_effects, undefined);
    assert.match(error.message, /state-constraint.*Compensation was incomplete/);
    return true;
  });
  assert.throws(() => throwImportError(new AggregateError([historical]), { preview: true }), (error: PmCliError) => {
    assert.match(error.message, /state-constraint/);
    assert.doesNotMatch(error.message, /Compensation|Source audit/);
    return true;
  });
  assert.throws(() => throwImportError(new PmCliError("Unclassified rule", 4, { code: "workflow_policy_refused" })),
    { code: "workflow_policy_refused" });
});

test("gated previews isolate absolute schema inputs and SDK scaffolding", async t => {
  const { directory, pmRoot } = await tracker(t, ["close"]);
  const file = join(pmRoot, "settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const preview = () => runImport(repo, pmRoot, parseImportOptions({ gate: true, dryRun: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open")],
  });
  settings.schema.files.fields = join(pmRoot, "schema", "fields.json");
  writeFileSync(file, JSON.stringify(settings));
  const before = snapshot(pmRoot);
  const allow = await preview();
  assert.ok("wouldImport" in allow && allow.wouldImport === 1);
  assert.deepEqual(snapshot(pmRoot), before);
  settings.schema.files.fields = join(directory, "external-fields.json");
  writeFileSync(file, JSON.stringify(settings));
  const missing = await preview();
  assert.ok("wouldImport" in missing && missing.wouldImport === 1);
  assert.ok(!readdirSync(directory).includes("external-fields.json"));
  const external = settings.schema.files.fields;
  const schema = JSON.stringify({ fields: [] });
  writeFileSync(external, schema);
  await withIsolatedGithubTracker(pmRoot, async root => {
    const copy = JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).schema.files.fields;
    assert.notEqual(copy, external);
    assert.equal(readFileSync(copy, "utf8"), schema);
    writeFileSync(copy, "{}");
  });
  assert.equal(readFileSync(external, "utf8"), schema);
  settings.schema.files.fields = directory;
  writeFileSync(file, JSON.stringify(settings));
  await assert.rejects(preview(), /offline tracker operations require ordinary schema files/i);
});

test("comment-only repeats validate each pending annotation before reporting an unchanged mirror", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const source = issue(1, "open");
    let timestamp = source.updated_at;
    const deps = { resolveToken: () => undefined, fetchIssues: async () => [source],
      fetchIssueComments: async () => [{ id: 17, body: "Source comment", user: { login: "fixture" }, created_at: timestamp }] };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const before = snapshot(pmRoot);
    const preview = () => runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true, "comments-mode": "annotations" }), deps);
    const allowed = await preview();
    assert.ok("wouldUpdate" in allowed && allowed.wouldUpdate === 0);
    assert.deepEqual(snapshot(pmRoot), before);
    timestamp = "invalid";
    await assert.rejects(preview(), /1 planned write\(s\) failed/);
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

for (const [mode, atomic, changeIssue] of [
  ["plain repeat", false, false],
  ["atomic repeat", true, false],
  ["atomic transaction", true, true],
] as const) {
  for (const refused of [false, true]) {
    test(`live annotation recheck handles a deleted marker during ${mode} (${refused ? "refusal" : "rewrite"})`, async t => {
      const { pmRoot } = await tracker(t, ["close"]);
      const source = issue(1, "open");
      const other = issue(2, "open");
      const fetched = [17, 18].map(id => ({
        id, body: `Source comment ${id}`, user: { login: "fixture" }, created_at: source.updated_at,
      }));
      const options = parseImportOptions({ atomic, "comments-mode": "annotations" });
      const dependencies = { resolveToken: () => undefined, fetchIssues: async () => [source, other],
        fetchIssueComments: async (target: GhIssue) => target.number === source.number ? fetched : [] };
      await runImport(repo, pmRoot, options, dependencies);
      const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
      const id = items.find(row => row.title === source.title)!.id;
      const marker = "<!-- pm-github:comment:17 -->";
      if (changeIssue) {
        other.title = "Updated mirror";
        fetched.push({ id: 19, body: "New source comment", user: { login: "fixture" }, created_at: source.updated_at });
      }
      if (refused) fetched[0]!.created_at = "invalid";

      const result = await runImport(repo, pmRoot, options, { ...dependencies, afterAnnotationPlan: async () => {
        const stored = await comments(id, {}, { pmRoot });
        const target = stored.comments.find(comment => comment.text.endsWith(marker));
        assert.ok(target, "the marker must exist when apply planning completes");
        const deletion = await comments(id, { delete: target.index, author: "fixture" }, { pmRoot });
        assert.equal(deletion.mutation_receipt?.changed_count, 1);
      } });
      assert.ok("updated" in result);
      assert.equal(result.updated, changeIssue ? 1 : 0);
      assert.equal(result.addedComments ?? 0, Number(changeIssue) + Number(!refused));
      assert.equal(result.commentWriteFailures, refused ? 1 : undefined);
      const stored = await comments(id, {}, { pmRoot });
      assert.equal(stored.comments.filter(comment => comment.text.endsWith(marker)).length, refused ? 0 : 1);
      assert.equal(stored.comments.filter(comment => comment.text.endsWith("<!-- pm-github:comment:18 -->")).length, 1);
    });
  }
}

test("round two: previews refuse denied annotations while policy-free applies retain the finalized mirror for retry", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, undefined, true);
    rmSync(join(pmRoot, "schema/policies.json"));
    const source = { ...issue(1, "closed"), comments: 1 };
    const run = (dryRun: boolean) => runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun, "comments-mode": "annotations" }), {
      resolveToken: () => undefined, fetchIssues: async () => [source],
      fetchIssueComments: async () => [{ id: 21, body: "Native annotation", user: { login: "fixture" }, created_at: source.updated_at }],
    });
    const before = snapshot(pmRoot);
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      const attempts: boolean[] = [];
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-annotation-refusal", run: context => {
          if (context.operation !== "comment_add") return;
          attempts.push(context.dry_run);
          return { allow: false, code: "fixture_annotation_refused", remediation: "Retry the annotation when the guard permits it." };
        } }] });
      await assert.rejects(run(true), { code: "fixture_annotation_refused" });
      assert.deepEqual(snapshot(pmRoot), before);
      await assert.rejects(run(false), { code: "fixture_annotation_refused" });
      const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
      assert.equal(items.length, 1);
      assert.equal(items[0]!.status, "closed");
      assert.deepEqual(attempts, [true, false]);
    });
    const [existing] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    const { item: finalized } = await get(existing!.id, { full: true }, { pmRoot });
    const history = getHistoryPath(pmRoot, finalized.id);
    const beforeRetry = readFileSync(history, "utf8").trimEnd();
    const result = await run(false);
    assert.equal(Reflect.get(result, "addedComments"), 1);
    const { item: retried } = await get(finalized.id, { full: true }, { pmRoot });
    const { updated_at: _beforeClock, comments: _beforeComments, collection_counts: _beforeCounts, ...beforeFields } = finalized;
    const { updated_at: _afterClock, comments: _afterComments, collection_counts: afterCounts, ...afterFields } = retried;
    assert.deepEqual(afterFields, beforeFields);
    assert.equal(afterCounts?.comments, 1);
    const added = readFileSync(history, "utf8").trimEnd().slice(beforeRetry.length).trim();
    assert.equal(JSON.parse(added).op, "comment_add");
    assert.match(added, /Native annotation/);
  }
});

test("dependency-only repeats validate the guarded native edge update", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const issues = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open")];
    const deps = { resolveToken: () => undefined, fetchIssues: async () => issues };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const policy = { id: "edge-evidence", subject: { operations: ["update"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] } };
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
    const before = snapshot(pmRoot);
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true, "link-deps": true }), deps),
      { code: "workflow_policy_refused" });
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

for (const format of ["json", "toon"]) {
  test(`unscoped closure deferral is reported in ${format} before the source tracker changes`, async t => {
    const { directory, pmRoot } = await tracker(t, undefined, true);
    const installed = join(pmRoot, "extensions/pm-github");
    mkdirSync(installed, { recursive: true });
    // Keep the disposable CLI bundle out of the source coverage report.
    execFileSync(process.execPath, [join(packageRoot, "node_modules/typescript/bin/tsc"),
      "--outDir", join(installed, "dist"), "--sourceMap", "false"],
      { cwd: packageRoot });
    for (const name of ["manifest.json", "package.json"]) cpSync(join(packageRoot, name), join(installed, name));
    symlinkSync(join(packageRoot, "node_modules"), join(installed, "node_modules"), "dir");
    const file = join(pmRoot, "schema/policies.json");
    const registry = JSON.parse(readFileSync(file, "utf8"));
    for (const field of ["expected_result", "repro_steps", "actual_result"]) {
      registry.policies.push({ ...registry.policies[0], id: `needs-${field.replaceAll("_", "-")}`,
        rule: { kind: "require_fields", fields: [field] } });
    }
    writeFileSync(file, JSON.stringify(registry));
    const source = issue(2, "closed");
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url?.includes("/timeline") ? [] :
      request.url === "/graphql" ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } } } } } : [issue(1, "open"), source]), async server => {
      const env = { ...packedFixtureEnvironment(directory, directory), PM_GITHUB_API_BASE: server.baseUrl, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
      const invoke = (atomic: boolean) => boundedCli(process.execPath, [join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js"),
        "--path", pmRoot, ...(format === "json" ? ["--json"] : []), format === "toon" ? "gh-issues" : "github", "import", repo, "--state", "all", "--gate", "--dry-run", ...(atomic ? ["--atomic"] : [])], directory, env);
      const before = snapshot(pmRoot);
      for (const atomic of [true, false]) {
        const result = await invoke(atomic);
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const plan = (format === "json" ? JSON.parse(result.stdout) : decode(result.stdout)) as {
          wouldImport: number; needs_curation: Array<{ issue: number; policy_violation_count: number }>;
        };
        assert.equal(plan.wouldImport, 2);
        assert.equal(plan.needs_curation[0]?.issue, 2);
        assert.equal(plan.needs_curation[0]?.policy_violation_count, 4);
        assert.match(result.stderr, /Would defer GitHub closure for fixture\/project#2.*workflow_policy_refused/);
        assert.match(result.stderr, /closed-evidence.*require_fields.*resolution/);
        assert.match(result.stderr, /1 more .*omitted/);
        assert.deepEqual(snapshot(pmRoot), before);
      }
      for (const policy of registry.policies) policy.subject.operations = ["close"];
      writeFileSync(file, JSON.stringify(registry));
      const scoped = snapshot(pmRoot);
      for (const atomic of [true, false]) {
        const result = await invoke(atomic);
        assert.equal(result.code, 0, result.stderr);
        const plan = (format === "json" ? JSON.parse(result.stdout) : decode(result.stdout)) as { wouldImport: number; source_snapshot: string };
        assert.equal(plan.wouldImport, 2);
        assert.match(plan.source_snapshot, /^[a-f0-9]{64}$/);
        assert.deepEqual(snapshot(pmRoot), scoped);
      }
    });
  });
}

const edgePolicy = new PmCliError("Workflow policy refused the edge", 1, { code: "workflow_policy_refused" });
const retryableEdge = new PmCliError("Writer holds the lease", 1, { code: "lock_conflict" });
const edgeGuard = new PmCliError("Project guard refused the edge", 1, { code: "lock_conflict" });
rememberGithubMutationGuardRefusal(edgeGuard);
const edgeAudit = new PmCliError("Audit unavailable", 1, { code: "workflow_policy_audit_failed" });
const unknownEdge = new Error("Unclassified edge failure");

for (const [mode, gated, sourceBound] of [["plain", false, false], ["gated", true, false], ["source-bound", false, true]] as const) {
  for (const [kind, error, live, strict] of [
    ["guard refusal even with a recoverable code", edgeGuard, "fatal-propagate"],
    ["workflow policy refusal", edgePolicy, "recoverable-skip", "fatal-propagate"],
    ["recoverable edge code", retryableEdge, "recoverable-skip"],
    ["unknown error", unknownEdge, "unknown"],
    ["failed mandatory audit", edgeAudit, "fatal-propagate"],
    ["recoverable aggregate", new AggregateError([retryableEdge, edgePolicy]), "recoverable-skip", "fatal-propagate"],
    ["aggregate with a guard refusal", new AggregateError([retryableEdge, edgeGuard]), "fatal-propagate"],
    ["aggregate with an unknown member", new AggregateError([retryableEdge, unknownEdge]), "unknown"],
    ["aggregate with a failed audit", new AggregateError([edgePolicy, edgeAudit]), "fatal-propagate"],
  ] as const) {
    for (const phase of ["staged", "live"] as const) {
      test(`edge verdict for ${mode} ${phase}: ${kind}`, () => {
        const expected = phase === "staged" && (gated || sourceBound) ? strict ?? live : live;
        assert.equal(decideEdgeError(error, { gated, sourceBound, phase }), expected);
      });
    }
  }
}

test("direct dependency linking stops on native guard denials with retryable codes", async t => {
  const { pmRoot } = await tracker(t);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open"),
    { ...issue(3, "open"), body: "Blocked by #2" }];
  await runImport(repo, pmRoot, parseImportOptions({ atomic: true }),
    { resolveToken: () => undefined, fetchIssues: async () => upstream });
  const before = durableSnapshot(pmRoot);
  for (const code of ["lock_conflict", "ownership_conflict", "workflow_policy_refused"]) {
    const attemptedIssues: unknown[] = [];
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-direct-edge-guard", run: context => {
          const number = context.before?.metadata.github_number;
          attemptedIssues.push(number);
          if (number === 1) return { allow: false, code, message: "Fixture guard refused this edge", remediation: "Use a permitted edge." };
        } }] });
      await assert.rejects(linkImportedDependencies(repo, upstream, pmRoot), { code, message: /Fixture guard refused this edge/ });
    });
    assert.deepEqual(attemptedIssues, [1]);
    assert.deepEqual(durableSnapshot(pmRoot), before);
  }
});

test("import error classification uses the most severe member and a per-operation allowlist", async t => {
  const recover = ["lock_conflict", "workflow_policy_audit_failed", "github_import_preflight_failed", "fixture_guard_denied"];
  const retry = new PmCliError("Writer holds the lease", 1, { code: "lock_conflict" });
  const audit = new PmCliError("Audit unavailable", 1, { code: "workflow_policy_audit_failed" });
  const privacy = Object.assign(new Error("Privacy preflight refused"), { code: "github_import_preflight_failed" });
  const fault = new Error("Unknown failure");
  const compensation = new AggregateError([fault, retry], "Workspace transaction failed and compensation failed: fixture");
  for (const [label, error, expected] of [
    ["explicit retry", retry, "recoverable-skip"],
    ["unknown code", new PmCliError("Unknown", 1, { code: "other" }), "unknown"],
    ["unknown value", "opaque", "unknown"],
    ["audit overrides allowlist", audit, "fatal-propagate"],
    ["privacy overrides allowlist", privacy, "fatal-propagate"],
    ["compensation", compensation, "fatal-propagate"],
    ["all retryable", new AggregateError([retry, retry]), "recoverable-skip"],
    ["unknown overrides retry", new AggregateError([retry, fault]), "unknown"],
    ["fatal overrides nested unknown", new AggregateError([fault, new AggregateError([retry, audit])]), "fatal-propagate"],
    ["empty aggregate", new AggregateError([]), "unknown"],
  ] as const) {
    assert.equal(classifyImportError(error, recover), expected, label);
  }
  assert.equal(classifyImportError(retry), "unknown");
  const unknown = new AggregateError([retry, fault]);
  assert.throws(() => throwImportError(unknown), error => error === unknown);
  const privacyAggregate = new AggregateError([fault, privacy]);
  assert.throws(() => throwImportError(privacyAggregate, { diagnostic: "Staged import refused." }), (error: PmCliError) => {
    assert.equal(error.code, "github_import_preflight_failed");
    assert.match(error.message, /Staged import refused.*Privacy preflight refused/);
    assert.equal(error.cause, privacyAggregate);
    return true;
  });
  const { pmRoot } = await tracker(t);
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
      beforeMutation: [{ layer: "project", name: "fixture-classifier", run: () => ({
        allow: false, code: "fixture_guard_denied", remediation: "Use a permitted write.",
      }) }] });
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({}), {
      resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open")],
    }), error => {
      assert.equal(classifyImportError(error, recover), "fatal-propagate");
      return true;
    });
  });
});

test("the finalization SDK floor replays a compensation restore of an existing mirror", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const options = parseImportOptions({ atomic: true });
  const first = issue(1, "closed");
  await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [first] });
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await update(row!.id, { resolution: "Original closure evidence" }, { pmRoot });
  const { item } = await get(row!.id, { full: true }, { pmRoot });
  const next = { ...first, title: "Later closure", closed_at: "2026-03-01T10:00:00Z", updated_at: "2026-03-01T10:00:00Z" };
  const entry = (await prepareGithubImport(next, repo, options, undefined, item, undefined,
    { items: [item], releases: [], timeline: async () => [] }))!;
  const run = (onTransition?: NonNullable<Parameters<typeof importGithubAtomic>[3]>["onTransition"]) =>
    importGithubAtomic(pmRoot, repo, [entry], { onTransition });
  await assert.rejects(run(context => {
    if (context.transition === "step_recorded" && context.stepId?.includes("-update-")) throw new Error("Begin compensation");
    if (context.transition === "compensating") throw new WorkspaceTransactionInterruptedError("Pause before restoring");
  }), /compensation was incomplete/);
  const [record] = await listRetainedGithubImportPlans(pmRoot);
  assert.ok(record?.closureHeads?.[item.id]);
  const before = durableSnapshot(pmRoot);
  await withIsolatedGithubTracker(pmRoot, async root => {
    const stop = new WorkspaceTransactionInterruptedError("Fixture preview stopped during compensation");
    await assert.rejects(resumeGithubImport(root, record, { onTransition: context => {
      if (context.transition === "compensating") throw stop;
    } }, pmRoot), error => error === stop);
    assert.equal((await resumeGithubImport(root, record, {}, pmRoot)).recovered, true);
  });
  assert.deepEqual(durableSnapshot(pmRoot), before);
  assert.equal((await run()).recovered, true);
  const history = readFileSync(getHistoryPath(pmRoot, item.id), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const [restore] = history.filter(event => event.op === "restore");
  assert.match(restore?.message, new RegExp(`^bulk-item-transaction ${record.transactionId} [^ ]+ compensate$`));
  assert.equal(restore?.context?.item_transaction_step, undefined, "PM CLI 2026.11.22 writes message-only restores");
  assert.equal((await get(item.id, {}, { pmRoot })).item.github_closed_at, next.closed_at);
});

for (const marker of ["context", "foreign step", "maintainer", "maintainer with exact attribution"] as const) {
  test(`closure replay checks the journal's exact restore attribution (${marker})`, async t => {
    const { pmRoot } = await tracker(t, ["close"]);
    const options = parseImportOptions({ atomic: true });
    const first = issue(1, "closed");
    await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [first] });
    const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    const { item } = await get(row!.id, { full: true }, { pmRoot });
    const entry = (await prepareGithubImport({ ...first, title: "Later closure", closed_at: "2026-03-01T10:00:00Z",
      updated_at: "2026-03-01T10:00:00Z" }, repo, options, undefined, item, undefined,
      { items: [item], releases: [], timeline: async () => [] }))!;
    let stepId: string | undefined;
    await assert.rejects(importGithubAtomic(pmRoot, repo, [entry], { onTransition: context => {
      if (context.transition === "step_recorded" && context.stepId?.includes("-update-")) throw new Error("Begin compensation");
      if (context.transition === "step_compensated") {
        stepId = context.stepId;
        throw new WorkspaceTransactionInterruptedError("Pause after restoring");
      }
    } }), /compensation was incomplete/);
    const [record] = await listRetainedGithubImportPlans(pmRoot);
    assert.ok(record && stepId);
    const attribution = `bulk-item-transaction ${record.transactionId} ${marker === "foreign step" ? "unrecorded-step" : stepId} compensate`;
    await mutateItemWithHistoryContext({ pmRoot, id: item.id, author: marker.startsWith("maintainer") ? "fixture" : "pm-github",
      settings: await readSettings(pmRoot), op: "restore",
      ...(marker === "maintainer" ? {} : { message: attribution, historyContext: { item_transaction_step: attribution } }),
      mutate: () => ({ changedFields: ["updated_at"] }) });
    const resume = resumeGithubImport(pmRoot, record);
    if (marker === "context") assert.equal((await resume).recovered, true);
    else await assert.rejects(resume, { code: "github_import_closure_changed" });
  });
}

for (const scenario of ["printed recovery", "different live version", "foreign write followed by exact restore"] as const) {
  test(`github_import_plan_drift: ${scenario} on a compensated create`, async t => {
    const { directory, pmRoot } = await tracker(t, ["close"]);
    const options = parseImportOptions({ atomic: true });
    const existing = issue(4, "open");
    await runImport(repo, pmRoot, options, { resolveToken: () => undefined, fetchIssues: async () => [existing] });
    const [match] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    assert.ok(match);
    const sources = [issue(1, "closed"), issue(2, "closed"), issue(3, "open"), { ...existing, title: "Updated existing mirror" }];
    const entries = await Promise.all(sources.map(async source => (await prepareGithubImport(source, repo, options,
      undefined, source.number === existing.number ? match : undefined, undefined,
      { items: [match], releases: [], timeline: async () => [] }))!));
    let created = 0;
    await assert.rejects(importGithubAtomic(pmRoot, repo, entries, { onTransition: async context => {
      if (context.transition === "step_recorded" && context.stepId?.includes("-create-")) {
        if (++created === 2) throw new Error("Begin compensation");
        if (scenario === "different live version") {
          // Leave a distinct, pre-finalization version from an update and its
          // compensation. Both events carry the journal's real step attribution.
          const step = (await readWorkspaceTransaction(pmRoot, context.transactionId))!.stepIds[1]!;
          const [id] = journalStepItemIds([step]);
          const marker = `bulk-item-transaction ${context.transactionId} ${step}`;
          await update(id!, { title: "Intermediate live version", author: "pm-github", message: `${marker} apply` }, { pmRoot });
          await runNativePm(directory, ["restore", id!, "1", "--author", "pm-github", "--message", `${marker} compensate`]);
        }
      }
      if (context.transition === "compensating") throw new WorkspaceTransactionInterruptedError("Pause before deleting the creates");
    } }), /compensation was incomplete/);
    const [record] = await listRetainedGithubImportPlans(pmRoot);
    assert.ok(record);
    let commands: string[][] = [];
    await assert.rejects(resumeGithubImport(pmRoot, record), (error: Error) => {
      assert.equal(Reflect.get(error, "code"), "github_import_plan_drift");
      commands = error.message.split("\n").slice(1).map(command => {
        assert.match(command, /^pm restore \S+ \S+$/);
        return command.split(" ").slice(1);
      });
      return true;
    });
    assert.equal(record.itemIds?.find(([number]) => number === existing.number)?.[1], match.id);
    assert.deepEqual(commands.map(([, id]) => id), record.itemIds!.slice(0, 2).map(([, id]) => id));
    assert.equal((await get(match.id, {}, { pmRoot })).item.title, existing.title);
    if (scenario === "different live version") {
      const [, id] = commands[0]!;
      const { entries: history } = await readHistorySnapshot(getHistoryPath(pmRoot, id!), id!);
      const laterVersion = history.findIndex(event => event.op === "update" && event.after_hash !== history[0]!.after_hash);
      assert.ok(laterVersion > 0, "the native update wrote a different live version before finalization");
      await runNativePm(directory, ["restore", id!, String(laterVersion + 1)]);
      for (const command of commands.slice(1)) await runNativePm(directory, command);
      await assert.rejects(resumeGithubImport(pmRoot, record), { code: "github_import_closure_changed" });
      return;
    }
    for (const command of commands) await runNativePm(directory, command);
    if (scenario === "foreign write followed by exact restore") {
      const [command] = commands;
      await update(command![1]!, { title: "Maintainer edited the restored item" }, { pmRoot });
      await runNativePm(directory, command!);
      await assert.rejects(resumeGithubImport(pmRoot, record), { code: "github_import_closure_changed" });
    } else {
      const result = await resumeGithubImport(pmRoot, record);
      assert.equal(result.transactionId, record.transactionId);
      assert.equal(result.recovered, true);
      assert.deepEqual(await listRetainedGithubImportPlans(pmRoot), []);
      for (const [number, id] of result.itemIds) {
        assert.equal((await get(id, {}, { pmRoot })).item.status, sources[number - 1]!.state);
      }
    }
  });
}

test("github_import_plan_drift prints no restore command for a foreign tombstone", async t => {
  const { directory, pmRoot } = await tracker(t, ["close"]);
  const source = issue(1, "closed");
  const run = (current: GhIssue) => runImport(repo, pmRoot, parseImportOptions({ atomic: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [current],
  });
  await run(source);
  const [owner] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await runNativePm(directory, ["delete", owner!.id, "--force"]);
  const history = getHistoryPath(pmRoot, owner!.id);
  const tombstone = readFileSync(history);
  await assert.rejects(run({ ...source, title: "Later upstream title" }), (error: Error) => {
    assert.equal(Reflect.get(error, "code"), "github_import_plan_drift", error.message);
    assert.match(error.message, /reconcile the reserved identity/);
    assert.doesNotMatch(error.message, /pm restore/);
    return true;
  });
  assert.deepEqual(readFileSync(history), tombstone);
  assert.equal((await listRetainedGithubImportPlans(pmRoot)).length, 1, "a reservation keeps the original plan for reconciliation");
});

test("atomic import reports a guard denial and incomplete compensation after another writer edits an earlier mirror", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const options = parseImportOptions({ atomic: true });
  const sources = [issue(1, "open"), issue(2, "open")];
  const dependencies = { resolveToken: () => undefined, fetchIssues: async () => sources };
  await runImport(repo, pmRoot, options, dependencies);
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  const entries = await Promise.all(sources.map(async source => (await prepareGithubImport(
    { ...source, title: `Changed issue ${source.number}` }, repo, options, undefined,
    items.find(item => item.github_number === source.number), undefined, { items, releases: [], timeline: async () => [] },
  ))!));
  const first = entries[0]!.match!.id!;
  let transactionId: string | undefined;
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
      beforeMutation: [{ layer: "project", name: "fixture-second-item", run: context => {
        if (transactionId && context.operation === "update" && context.after?.metadata.title === "Changed issue 2") {
          return { allow: false, code: "fixture_second_refused", message: "Second item refused", remediation: "Use a permitted write." };
        }
      } }] });
    await assert.rejects(importGithubAtomic(pmRoot, repo, entries, { onTransition: async context => {
      if (context.transition === "step_recorded" && context.stepId?.includes(`-finalize-${first}-`)) {
        transactionId = context.transactionId;
        await update(first, { title: "Independent intervening edit" }, { pmRoot });
      }
    } }), (error: PmCliError) => {
      assert.ok(transactionId, String(error));
      assert.equal(error.code, "fixture_second_refused");
      assert.match(error.message, /Second item refused.*compensation was incomplete/);
      assert.ok(error.message.includes(transactionId));
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors.length, 2);
      assert.equal(error.cause.errors[0].code, "fixture_second_refused");
      assert.match(String(error.cause.errors[1]), /compensat|changed|revision/i);
      return true;
    });
  });
  assert.equal((await readWorkspaceTransaction(pmRoot, transactionId!))?.status, "compensating");
  assert.equal((await get(first, {}, { pmRoot })).item.title, "Independent intervening edit");
});

test("ungated atomic annotation repeats propagate policy audit failures and allow a retry", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const source = issue(1, "open");
  const run = (withComment: boolean) => runImport(repo, pmRoot, parseImportOptions({ atomic: true, "comments-mode": "annotations" }), {
    resolveToken: () => undefined, fetchIssues: async () => [source],
    fetchIssueComments: async () => withComment ? [{ id: 41, body: "Pending comment", created_at: source.updated_at, user: { login: "fixture" } }] : [],
  });
  await run(false);
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  const itemHistory = getHistoryPath(pmRoot, row!.id);
  const original = readFileSync(itemHistory, "utf8");
  const policyFile = join(pmRoot, "schema/policies.json");
  writeFileSync(policyFile, JSON.stringify({ version: 1, enforcement: "refuse", policies: [{
    id: "annotation-author", subject: { operations: ["comment_add"] }, effect: "refuse",
    rule: { kind: "authors", authors: ["permitted"] },
  }] }));
  const auditFile = join(pmRoot, "history/_workspace.jsonl");
  await assert.rejects(run(true), (error: PmCliError) => {
    assert.equal(error.code, "workflow_policy_refused");
    const audit = error.context.side_effects?.[0];
    assert.ok(audit?.record_hash);
    assertPolicyRefusalAudit(auditFile, audit.record_hash, "comment_add", "annotation-author", row!.id);
    return true;
  });
  renameSync(auditFile, `${auditFile}.saved`);
  mkdirSync(auditFile);
  await assert.rejects(run(true), { code: "workflow_policy_audit_failed" });
  assert.equal(readFileSync(itemHistory, "utf8"), original);

  source.title = "Updated mirror with pending comment";
  await assert.rejects(run(true), { code: "workflow_policy_audit_failed" });
  assert.equal((await get(row!.id, {}, { pmRoot })).item.title, source.title);
  assert.deepEqual(await listRetainedGithubImportPlans(pmRoot), []);
  const finalizedHistory = readFileSync(itemHistory, "utf8");

  rmSync(auditFile, { recursive: true });
  renameSync(`${auditFile}.saved`, auditFile);
  rmSync(policyFile);
  assert.equal(Reflect.get(await run(true), "addedComments"), 1);
  assert.equal(Reflect.get(await run(true), "addedComments"), undefined);
  const added = readFileSync(itemHistory, "utf8").slice(finalizedHistory.length).trim();
  assert.equal(JSON.parse(added).op, "comment_add");
});

test("a gated source receipt distinguishes omitted, cleared and supplied assignees", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = issue(1, "open");
  const run = (source: GhIssue, flags: Record<string, unknown> = {}) => runImport(repo, pmRoot,
    parseImportOptions({ atomic: true, gate: true, ...flags }),
    { resolveToken: () => undefined, fetchIssues: async () => [source] });
  await run({ ...upstream, assignee: { login: "fixture" } });
  // GitHub representations may omit assignee even though the REST type normally declares it.
  const omitted = { ...upstream };
  Reflect.deleteProperty(omitted, "assignee");
  const cleared = { ...upstream, assignee: null };
  const assigned = { ...upstream, assignee: { login: "different" } };
  const preview = async (source: GhIssue) => Reflect.get(await run(source, { dryRun: true }), "source_snapshot");
  const digests = await Promise.all([preview(omitted), preview(cleared), preview(assigned)]);
  assert.equal(new Set(digests).size, 3);
  const before = durableSnapshot(pmRoot);
  await assert.rejects(run(cleared, { "expect-source": digests[0] }), { code: "github_import_source_drift" });
  assert.deepEqual(durableSnapshot(pmRoot), before);
  await run(omitted, { "expect-source": digests[0] });
  const [row] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  assert.equal(row!.assignee, "fixture");
  await run(cleared, { "expect-source": digests[1] });
  assert.equal((await get(row!.id, {}, { pmRoot })).item.assignee, undefined);
});

for (const [failure, code, message] of [
  ["invalid JSON", "github_comments_invalid_response", "GitHub comments response is not valid JSON."],
  ["non-array JSON", "github_comments_invalid_response", "GitHub comments response must be an array."],
  ["a stalled comments page at the transport deadline", "github_transport_timeout", "request timed out after 30s"],
] as const) for (const mode of ["ungated", "gated", "source-bound"]) test(`${mode} optional comments handle ${failure}`, async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const before = durableSnapshot(pmRoot);
  const upstream = [issue(1, "open"), { ...issue(2, "open"), comments: 2 }];
  const commentPath = `/repos/${repo}/issues/2/comments`;
  const nextPath = `${commentPath}?page=2`;
  let fail = mode !== "source-bound";
  let closeStalledResponse: (() => void) | undefined;
  const { setTimeout } = globalThis;
  const request = http.request;
  let shortenDeadline = false;
  let shortened = 0;
  t.after(() => { globalThis.setTimeout = setTimeout; http.request = request; });
  http.request = new Proxy(request, {
    apply(method, receiver, args) {
      const target = args[0];
      shortenDeadline = fail && code === "github_transport_timeout" && target instanceof URL &&
        target.pathname + target.search === nextPath;
      return Reflect.apply(method, receiver, args);
    },
  });
  globalThis.setTimeout = new Proxy(setTimeout, {
    apply(timer, receiver, args) {
      if (shortenDeadline && args[1] === 30_000) {
        shortenDeadline = false;
        shortened++;
        args[1] = 500;
      }
      return Reflect.apply(timer, receiver, args);
    },
  });
  await withMockGithub((req, res, _body, baseUrl) => {
    if (req.url === nextPath) {
      if (fail && code === "github_transport_timeout") {
        closeStalledResponse = () => { req.socket.destroy(); };
        res.writeHead(200);
        res.write("[");
      } else if (fail) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(failure === "invalid JSON" ? "[" : "{}");
      } else {
        const secondPage = () => jsonResponse(res, 200, [{ id: 2, body: "Second comment", created_at: upstream[1]!.updated_at, user: null }]);
        // The successful control must survive longer than the stalled request's deadline.
        if (code === "github_transport_timeout") setTimeout(secondPage, 750);
        else secondPage();
      }
    } else if (req.url?.startsWith(commentPath)) {
      jsonResponse(res, 200, [{ id: 1, body: "First comment", created_at: upstream[1]!.updated_at, user: null }],
        { Link: `<${baseUrl}${nextPath}>; rel="next"` });
    } else {
      jsonResponse(res, 200, upstream);
    }
  }, async server => {
    try {
      const run = (options: Record<string, unknown> = {}) => runImport(repo, pmRoot,
        parseImportOptions({ "with-comments": true, ...options }), { resolveToken: () => undefined });
      if (mode === "ungated") {
        const { result, stderr } = await captureStderr(() => run());
        assert.equal(Reflect.get(result, "imported"), 2);
        assert.ok(stderr.some(line => line.includes(`#2: failed to fetch comments — ${message}`)));
        const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
        const { item } = await get(items.find(row => row.github_number === 2)!.id, { full: true }, { pmRoot });
        assert.equal(item.body, upstream[1]!.body);
      } else {
        let options: Record<string, unknown> = { gate: true };
        if (mode === "source-bound") {
          const preview = await run({ gate: true, dryRun: true });
          const digest = Reflect.get(preview, "source_snapshot");
          assert.match(digest, /^[a-f0-9]{64}$/);
          options = { "expect-source": digest };
          fail = true;
        }
        await assert.rejects(run(options), (error: Error) => {
          assert.match(error.message, /pm github gate: comments for issue #2 could not be read/);
          assert.ok(error.cause instanceof Error);
          assert.equal(error.cause.message, message);
          assert.equal(Reflect.get(error.cause, "code"), code);
          return true;
        });
        assert.deepEqual(durableSnapshot(pmRoot), before);
      }
      assert.equal(server.requests.filter(req => req.url === nextPath).length, mode === "source-bound" ? 2 : 1);
      assert.equal(shortened, code === "github_transport_timeout" ? 1 : 0);
    } finally {
      closeStalledResponse?.();
    }
  });
});

test("policy-free gated atomic applies announce mutation guards before the live edge pass", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open")];
  const trace: string[] = [];
  const { stderr } = await captureStderr(async () => {
    const log = console.error;
    console.error = (...args: unknown[]) => {
      if (args.map(String).join(" ").includes("pm github gate: mutation guards run on apply")) trace.push("warning");
      log(...args);
    };
    return runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
        beforeMutation: [{ layer: "project", name: "fixture-atomic-edge-guard", run: context => {
          if (context.operation !== "update" || !context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) return;
          assert.equal(context.dry_run, false);
          trace.push("guard");
          return { allow: false, code: "fixture_atomic_edge_denied", remediation: "Use a permitted edge." };
        } }] });
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic: true, linkDeps: true }),
        { resolveToken: () => undefined, fetchIssues: async () => upstream }), { code: "fixture_atomic_edge_denied" });
    });
  });
  assert.deepEqual(trace, ["warning", "guard"]);
  assert.match(stderr.join("\n"), /pm github gate: mutation guards run on apply/);
  assert.doesNotMatch(stderr.join("\n"), /plan verified/);
});

test("README scopes retryable edge failures to recoverable codes", () => {
  const readme = readFileSync(join(packageRoot, "README.md"), "utf8");
  const section = readme.slice(readme.indexOf("**Guarantees**"), readme.indexOf("The import result gains"));
  assert.match(section, /Live edge failures with recoverable codes.*reported in `dependencyLinkFailures`/);
  assert.match(section, /project guard refusals stop the command with their original code/);
  assert.match(section, /`workflow_policy_refused`.*`dependencyPolicyRefusals`/);
});

test("policy-free gated plain imports evaluate dependency guards after pending annotations", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2", comments: 1 }, issue(2, "open")];
  const run = (dryRun: boolean) => runImport(repo, pmRoot,
    parseImportOptions({ gate: true, dryRun, linkDeps: true, "comments-mode": "annotations" }), {
      resolveToken: () => undefined, fetchIssues: async () => upstream,
      fetchIssueComments: async source => source.number === 1
        ? [{ id: 91, body: "Evidence for edge", created_at: source.updated_at, user: null }] : [],
    });
  const decisions: boolean[] = [];
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
      beforeMutation: [{ layer: "project", name: "fixture-edge-needs-comment", run: context => {
        if (context.operation !== "update" || !context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) return;
        decisions.push(context.dry_run);
        if (!JSON.stringify(context.before?.metadata.comments)?.includes("Evidence for edge")) {
          return { allow: false, code: "fixture_edge_needs_comment", remediation: "Write the source comment first." };
        }
      } }] });
    const preview = await run(true);
    assert.equal(Reflect.get(preview, "wouldImport"), 2);
    assert.equal(Reflect.get(preview, "dependencyValidation"), undefined);
    const { result: applied, stderr } = await captureStderr(() => run(false));
    assert.match(stderr.join("\n"), /dependency and citation guards deferred to apply after pending annotations/);
    assert.doesNotMatch(stderr.join("\n"), /plan verified/);
    assert.equal(Reflect.get(applied, "addedComments"), 1);
    assert.deepEqual(decisions, [true, false]);
  });
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  const target = items.find(row => row.github_number === 2)!;
  assert.deepEqual(items.find(row => row.github_number === 1)!.dependencies?.map(({ id, kind }) => ({ id, kind })), [{ kind: "blocked_by", id: target.id }]);
});

test("policy-free gated plain imports evaluate citation guards after pending dependency edges", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2", comments: 1 }, issue(2, "open")];
  const fetch = { resolveToken: () => undefined, fetchIssues: async () => upstream };
  await runImport(repo, pmRoot, parseImportOptions({}), fetch);
  const { item: reference } = await create({ title: "Work citing issue one", type: "Chore", tags: `gh:${repo}#1` }, { pmRoot });
  const run = (dryRun: boolean) => runImport(repo, pmRoot,
    parseImportOptions({ gate: true, dryRun, linkDeps: true, "comments-mode": "annotations" }), {
      ...fetch, fetchIssueComments: async source => source.number === 1
        ? [{ id: 92, body: "Evidence for the dependency", created_at: source.updated_at, user: null }] : [],
    });
  const decisions: Array<[string, boolean]> = [];
  const before = durableSnapshot(pmRoot);
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], onWrite: [],
      beforeMutation: [{ layer: "project", name: "fixture-ordered-side-writes", run: context => {
        if (context.operation !== "update") return;
        const previous = context.before?.metadata.dependencies ?? [];
        const additions = context.after?.metadata.dependencies?.filter(edge => !previous.some(old => old.id === edge.id && old.kind === edge.kind));
        if (additions?.some(edge => edge.kind === "blocked_by")) {
          decisions.push(["dependency", context.dry_run]);
          if (!JSON.stringify(context.before?.metadata.comments)?.includes("Evidence for the dependency")) {
            return { allow: false, code: "fixture_dependency_needs_annotation", remediation: "Write the source comment first." };
          }
        }
        if (additions?.some(edge => edge.kind === "related" && edge.id === reference.id)) {
          decisions.push(["citation", context.dry_run]);
          if (!previous.some(edge => edge.kind === "blocked_by")) {
            return { allow: false, code: "fixture_citation_needs_dependency", remediation: "Write the prerequisite dependency first." };
          }
        }
      } }] });
    const preview = await run(true);
    assert.equal(Reflect.get(preview, "wouldImport"), 0);
    assert.deepEqual(durableSnapshot(pmRoot), before);
    const result = await run(false);
    assert.equal(Reflect.get(result, "addedComments"), 1);
    assert.equal(Reflect.get(result, "linkedDependencies"), 1);
    assert.deepEqual(decisions, [["dependency", true], ["citation", true], ["dependency", false], ["citation", false]]);
  });
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  const mirror = items.find(row => row.github_number === 1)!;
  const target = items.find(row => row.github_number === 2)!;
  assert.deepEqual(mirror.dependencies?.map(({ id, kind }) => ({ id, kind })), [
    { id: target.id, kind: "blocked_by" }, { id: reference.id, kind: "related" },
  ]);
});


for (const phase of ["preview", "apply", "replay", "refused replay"]) test(`mixed gated atomic import orders unchanged annotations before dependencies in ${phase}`, async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2", comments: 1 }, issue(2, "open"), issue(3, "open")];
  const initial = { resolveToken: () => undefined, fetchIssues: async () => upstream };
  await runImport(repo, pmRoot, parseImportOptions({ atomic: true }), initial);
  const updated = [upstream[0]!, { ...upstream[1]!, title: "Updated second issue" }, upstream[2]!];
  const fetch = { ...initial, fetchIssues: async () => updated, fetchIssueComments: async (source: GhIssue) => source.number === 1
    ? [{ id: 93, body: "Evidence on the unchanged mirror", created_at: source.updated_at, user: null }] : [] };
  const options = { atomic: true, gate: true, linkDeps: true, "comments-mode": "annotations" };
  const before = durableSnapshot(pmRoot);
  const decisions: boolean[] = [];
  let refuseEdge = phase === "refused replay";
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-atomic-edge-needs-annotation", run: context => {
        if (context.operation !== "update" || !context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) return;
        decisions.push(context.dry_run);
        const annotated = JSON.stringify(context.before?.metadata.comments)?.includes("Evidence on the unchanged mirror");
        if (refuseEdge && annotated) {
          return { allow: false, code: "fixture_edge_still_refused", remediation: "Allow the edge before retrying." };
        }
        if (!annotated) {
          return { allow: false, code: "fixture_edge_needs_unchanged_annotation", remediation: "Sync the source annotation first." };
        }
      } }] });
    const run = (dryRun: boolean) => runImport(repo, pmRoot, parseImportOptions({ ...options, dryRun }), fetch);
    if (phase === "preview") {
      const preview = await run(true);
      assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
      assert.deepEqual(durableSnapshot(pmRoot), before);
      assert.deepEqual(decisions, [true]);
      return;
    }
    if (phase === "replay" || phase === "refused replay") {
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions(options), {
        ...fetch, commitAtomic: (root, repository, entries) => importGithubAtomic(root, repository, entries, {
          gate: true, linkDeps: true, dependencyIssues: updated,
          onTransition: context => {
            if (context.transition === "committed") throw new WorkspaceTransactionInterruptedError("Fixture interrupted before annotations");
          },
        }),
      }), /interrupted|committed journal/);
      const [retained] = await listRetainedGithubImportPlans(pmRoot);
      assert.ok(retained?.entries.some(entry => entry.issueNumber === 1 && entry.comments[0]?.id === 93));
      assert.deepEqual(retained.entries.map(entry => entry.issueNumber), [1, 2], "The third mirror has no pending writes.");
      for (const invalid of [
        { annotationOnly: false }, { match: undefined }, { syncAnnotations: false },
        { comments: [] }, { comments: "invalid" }, { localReferences: [] }, { referenceOnly: true },
      ]) {
        const entries = retained.entries.map(entry => entry.issueNumber === 1 ? Object.assign({ ...entry }, invalid) : entry);
        assert.throws(() => validateGithubImportPlan({ ...retained, entries }), /invalid annotation-only target/);
      }
      assert.throws(() => validateGithubImportPlan({ ...retained, updateOnly: true }), /invalid annotation-only target/);
      const annotationTarget = retained.entries.find(entry => entry.issueNumber === 1)?.match?.id;
      assert.ok(annotationTarget);
      const mutations = [...retained.mutations, { op: "update" as const, id: annotationTarget, options: {} }];
      assert.throws(() => validateGithubImportPlan({ ...retained, mutations }), /invalid annotation-only target/);
    }
    if (phase === "refused replay") {
      const records = await listRetainedGithubImportPlans(pmRoot);
      await assert.rejects(run(false), { code: "fixture_edge_still_refused" });
      assert.deepEqual(await listRetainedGithubImportPlans(pmRoot), records);
      const annotationOwner = records[0]!.itemIds!.find(([number]) => number === 1)![1];
      const { item } = await get(annotationOwner, { full: true }, { pmRoot });
      assert.equal(item.comments?.filter(comment => JSON.stringify(comment).includes("Evidence on the unchanged mirror")).length, 1);
      assert.ok(!item.dependencies?.some(edge => edge.kind === "blocked_by"));
      refuseEdge = false;
    }
    const applied = await run(false);
    assert.deepEqual(await listRetainedGithubImportPlans(pmRoot), []);
    assert.equal(Reflect.get(applied, "addedComments"), phase === "refused replay" ? undefined : 1);
    assert.equal(Reflect.get(applied, "linkedDependencies"), 1);
    assert.equal(Reflect.get(applied, "replayedOriginalPlan"), phase === "apply" ? undefined : true);
    assert.deepEqual(decisions, phase === "refused replay" ? [false, false] : [false]);
  });
  if (phase === "preview") return;
  const { items } = await listAllComplete({}, { pmRoot, noExtensions: true });
  const mirror = items.find(row => row.github_number === 1)!;
  const target = items.find(row => row.github_number === 2)!;
  assert.equal(target.title, "Updated second issue");
  assert.deepEqual(mirror.dependencies?.map(({ id, kind }) => ({ id, kind })), [{ kind: "blocked_by", id: target.id }]);
});

test("policy-free gated plain import refuses a staged edge when all source annotations are already stored", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [{ ...issue(1, "open"), body: "Blocked by #2", comments: 1 }, issue(2, "open")];
  const fetch = { resolveToken: () => undefined, fetchIssues: async () => upstream,
    fetchIssueComments: async (source: GhIssue) => source.number === 1
      ? [{ id: 94, body: "Already mirrored", created_at: source.updated_at, user: null }] : [] };
  await runImport(repo, pmRoot, parseImportOptions({ "comments-mode": "annotations" }), fetch);
  const before = durableSnapshot(pmRoot);
  const decisions: boolean[] = [];
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-refuse-edge-in-staging", run: context => {
        if (context.operation !== "update" || !context.after?.metadata.dependencies?.some(edge => edge.kind === "blocked_by")) return;
        decisions.push(context.dry_run);
        return { allow: false, code: "fixture_staged_edge_refusal", remediation: "Remove the forbidden dependency." };
      } }] });
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ gate: true, linkDeps: true, "comments-mode": "annotations" }),
      { ...fetch, fetchIssues: async () => [upstream[0]!, { ...upstream[1]!, title: "Would update" }] }),
    { code: "fixture_staged_edge_refusal" });
  });
  assert.deepEqual(durableSnapshot(pmRoot), before);
  assert.deepEqual(decisions, [true]);
});

test("an all-skipped gated preview returns its empty plan before staging existing mirror edges", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  rmSync(join(pmRoot, "schema/policies.json"));
  const upstream = [issue(1, "open"), issue(2, "open")];
  const fetch = { resolveToken: () => undefined, fetchIssues: async () => upstream };
  await runImport(repo, pmRoot, parseImportOptions({}), fetch);
  const before = durableSnapshot(pmRoot);
  let edgeChecks = 0;
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "fixture-skipped-edge-guard", run: context => {
        if (!context.after?.metadata.dependencies?.length) return;
        edgeChecks++;
        return { allow: false, code: "fixture_skipped_edge_refusal", remediation: "Skip the issue without a title." };
      } }] });
    for (const atomic of [false, true]) {
      const fixture = { ...fetch, fetchIssues: async () => [{ ...upstream[0]!, title: " ", body: "Blocked by #2" }] };
      const options = { atomic, gate: true, linkDeps: true };
      const preview = await runImport(repo, pmRoot, parseImportOptions({ ...options, dryRun: true }), fixture);
      assert.deepEqual(Reflect.get(preview, "plan"), []);
      assert.match(Reflect.get(preview, "source_snapshot"), /^[a-f0-9]{64}$/);
      assert.equal(Reflect.get(preview, "wouldSkip"), 1);
      await assert.rejects(runImport(repo, pmRoot, parseImportOptions(options), fixture), /Imported 0 issue\(s\); 1 failed/);
    }
  });
  assert.equal(edgeChecks, 0);
  assert.deepEqual(durableSnapshot(pmRoot), before);
});

test("README explains the unavailable atomic workflow validation receipt in the guide and flag table", () => {
  const readme = readFileSync(join(packageRoot, "README.md"), "utf8");
  assert.match(readme, /\| `--gate` \| boolean \|[^\n]*without restorable history[^\n]*mutationValidation: "unavailable"/);
  assert.match(readme, /\*\*workflow policy\*\*[^\n]*without restorable history[^\n]*mutationValidation: "unavailable"[^\n]*mutationValidationWarning/);
});
