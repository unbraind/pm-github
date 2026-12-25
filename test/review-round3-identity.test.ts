import { createImportMirror, seedExistingItem } from "./helpers/import-mirror.ts";
/** Round-three regressions use real SDK trackers; only GitHub transport is supplied. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { init, create, get, comments, listAllComplete, mutateItem, readSettings, readHistorySnapshot, getHistoryPath, readLocatedItem, serializeItemDocument, restore, WorkspaceTransactionInterruptedError } from "@unbrained/pm-cli/sdk";
import { runImport, parseImportOptions, importGithubAtomic, resumeGithubImport, readGithubImportPlan, listUnfinishedGithubImports, planSync, buildExportPlan, parseBlockerReferences, exploreGithubIdentities, prepareGithubImport, scanGithubImportPreflight, type GhIssue } from "../index.ts";
import { githubOwnedIdentityKeys } from "../import-ownership.ts";
import { importIdentityKeys, legacyGithubIdentityConflict } from "../import-fidelity.ts";
import { normalizeGithubRepository, parseGithubIssueUrl, parseGithubUrl } from "../github-url.ts";
import { selectRefreshTargets, runRefresh } from "../refresh.ts";
import { GATE_ALLOWLIST_FILENAME } from "../gate.ts";
import { captureStderr, withEnv, withMockGithub, jsonResponse } from "./helpers/mock-github-server.ts";

/** Isolate native documents, histories and journals, including in plain non-git directories. */
async function tracker(run: (root: string) => Promise<void>, git = false) {
  const directory = mkdtempSync(join(tmpdir(), "github-round3-"));
  const root = join(directory, "tracker");
  try {
    if (git) assert.equal(spawnSync("git", ["init", "-q"], { cwd: directory }).status, 0);
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
    await withEnv({ PM_PATH: root, PM_AUTHOR: "fixture", PM_TELEMETRY_SOURCE_CONTEXT: "automation", GITHUB_TOKEN: "fixture-token", GH_TOKEN: undefined, PATH: join(import.meta.dirname, "../node_modules/.bin") + delimiter + process.env.PATH }, () => run(root));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
/** Seed released metadata through the public SDK without mocking native persistence. */
async function local(root: string, fields: Record<string, unknown>) {
  const item = (await create({ title: "Curated Chore", type: "Chore", description: "Curated description", body: "Curated body", tags: "keep" }, { pmRoot: root })).item;
  await seedExistingItem(root, item.id, { metadata: { ...item, ...fields }, body: "Curated body" }, "Released identity fixture");
  return (await get(item.id, {}, { pmRoot: root })).item;
}
/** Capture every document, history and journal, excluding only transient locks. */
function snapshot(root: string) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    .filter(file => !relative(root, file).startsWith("locks/")).sort().map(file => [relative(root, file), readFileSync(file, "utf8")]));
}
/** Supply an ordinary source issue with a canonical source repository identity. */
function issue(repo = "fixture/issues"): GhIssue {
  return { number: 7, title: "Remote title", body: "Remote body", state: "open", labels: [], user: null, assignee: null, milestone: null,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2025-02-01T00:00:00Z", html_url: `https://github.com/${repo}/issues/7` };
}

for (const repo of ["fixture/issues", "fixture/pull", "issues/widgets"]) for (const kind of ["issues", "pull"] as const) for (const form of ["plain", "decorated", "www"] as const) {
  test(`URL segments retain owner/repository identity (${repo}, ${kind}, ${form})`, async () => tracker(async root => {
    const url = `${form === "www" ? "HTTPS://WWW.GITHUB.COM" : "https://github.com"}/${repo}/${kind}/7${form === "decorated" ? "/?view=all#issuecomment-12" : ""}`;
    const item = await local(root, { github_url: url, ...(form === "plain" ? {} : { github_number: 7 }) });
    assert.equal(parseGithubIssueUrl(url)?.key, `${repo}#7`);
    assert.deepEqual(importIdentityKeys(item), [`${repo}#7`]);
    assert.equal(selectRefreshTargets([item], repo).length, kind === "issues" ? 1 : 0);
    assert.equal(planSync([item], repo)[0]!.number, 7);
    assert.equal(buildExportPlan([item], repo)[0]!.action, "update");
    assert.equal(parseBlockerReferences(url)[0]!.repo, repo);
    const graph = await exploreGithubIdentities(root, { identity: `gh:${repo}#7` });
    assert.ok(graph.edges.some(edge => edge.identity === `gh:${repo}#7` && edge.strength === "claim"));
    await captureStderr(() => runImport(repo, root, parseImportOptions({}), { resolveToken: () => undefined, fetchIssues: async () => [issue(repo)], fetchIssueTimeline: async () => [] }));
    const all = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
    assert.equal(all.length, 1);
    assert.equal(all[0]!.id, item.id);
    assert.equal(all[0]!.type, "Chore");
    assert.equal(all[0]!.title, item.title);
  }));
}

test("URL helper rejects non-GitHub and incomplete identities while preserving API segment positions", () => {
  for (const url of ["https://github.com.evil.invalid/o/r/issues/7", "https://fixture@github.com/o/r/issues/7", "https://github.com/o/r/issues/7/extra", "https://github.com/o/r/issues/0", "https://github.com/o/r/pull", "https://github.com/o/r/issues/../issues/7"]) assert.equal(parseGithubIssueUrl(url), undefined);
  const api = parseGithubIssueUrl("https://api.github.com/repos/issues/pull/issues/7/?query=1#note")!;
  assert.equal(api.key, "issues/pull#7"); assert.equal(api.api, true);
  assert.equal(parseGithubUrl("https://github.com/issues/pull/commit/abcd")!.kind, "commit");
});

for (const mode of ["ambiguous", "single", "explicit"] as const) test(`number-only metadata and reference tags never promote or contradict an owner (${mode})`, async () => tracker(async root => {
  const tags = mode === "single" ? ["keep", "gh:original/project#7"] : ["keep", "gh:original/project#7", "gh:unrelated/project#7"];
  const item = await local(root, { github_number: 7, tags, ...(mode === "explicit" ? { github_repo: "original/project" } : {}) });
  const before = snapshot(root);
  const repo = mode === "single" ? "original/project" : "unrelated/project";
  const incoming = { ...issue(repo), state: "closed" as const, closed_at: "2027-01-01T00:00:00Z", updated_at: "2027-01-01T00:00:00Z", state_reason: "completed" as const };
  const run = () => captureStderr(() => runImport(repo, root, parseImportOptions({}), { resolveToken: () => undefined, fetchIssues: async () => [incoming], fetchIssueTimeline: async () => [] }));
  const result = await run();
  assert.equal("identity_conflicts" in result.result, false);
  const current = (await get(item.id, {}, { pmRoot: root })).item;
  assert.equal(current.title, item.title);
  assert.equal(current.status, item.status);
  assert.equal(current.github_url, undefined);
  for (const [path, value] of Object.entries(before)) if (path.endsWith(`${item.id}.toon`) || path === `history/${item.id}.jsonl`) assert.equal(snapshot(root)[path], value);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 2, "Only explicit provenance or a proven importer ID owns the incoming issue");
  assert.deepEqual(importIdentityKeys(current), mode === "explicit" ? ["original/project#7"] : []);
  assert.equal(legacyGithubIdentityConflict(current), undefined);

}));

for (const mode of ["failed", "missing", "forged"] as const) test(`recovery preflight refuses before any write (${mode})`, async () => tracker(async root => {
  const source = issue();
  // Synthetic credential shape is assembled only inside the disposable fixture.
  const unsafe = { ...source, body: "fixture " + "ghp_" + "z".repeat(36) };
  const entry = (await prepareGithubImport(mode === "missing" ? source : unsafe, "fixture/issues", parseImportOptions({ atomic: true }), undefined, undefined, undefined,
    { items: [], releases: [], timeline: async () => [] }))!;
  if (mode === "failed") {
    const initial = snapshot(root);
    let enteredTransaction = false;
    await assert.rejects(() => importGithubAtomic(root, "fixture/issues", [entry], { gate: true, onTransition: () => { enteredTransaction = true; } }), { code: "github_import_preflight_failed" });
    assert.equal(enteredTransaction, false);
    assert.ok(JSON.stringify(snapshot(root)) === JSON.stringify(initial), "Fresh gated refusal must precede transaction and file writes");
  }
  // Seed a real interrupted clean transaction, then model a previously persisted unsafe plan.
  const clean = { ...entry, body: source.body ?? "", sourceBody: source.body ?? "" };
  await assert.rejects(() => importGithubAtomic(root, "fixture/issues", [clean], { onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Before the first native mutation");
  } }), /interrupted/);
  const pending = (await listUnfinishedGithubImports(root))[0]!;
  const file = join(root, "transactions/pm-github", `${pending.transactionId}.json`);
  const plan = (await readGithubImportPlan(root, pending.transactionId))!;
  assert.equal(plan.preflight?.verdict, "pass");
  if (mode !== "missing") {
    plan.entries[0]!.body = unsafe.body;
    for (const mutation of plan.mutations) if (mutation.op === "create" || mutation.op === "update") mutation.options.body = unsafe.body;
    plan.preflight = scanGithubImportPreflight(root, plan.entries, plan.mutations);
    assert.equal(plan.preflight.verdict, "fail");
  }
  if (mode === "missing") delete plan.preflight;
  if (mode === "forged") plan.preflight = { verdict: "pass", scanned_files: 1, findings: 0, allowlisted: 0 };
  writeFileSync(file, JSON.stringify(plan));
  const before = snapshot(root);
  let error: unknown;
  try { await captureStderr(() => runImport("fixture/issues", root, parseImportOptions({ atomic: true, gate: true }), { fetchIssues: async () => { throw new Error("Recovery cannot poll fresh input"); } })); }
  catch (caught) { error = caught; }
  assert.ok(JSON.stringify(snapshot(root)) === JSON.stringify(before), "Recovery changed tracker files or history before privacy approval");
  assert.equal((error as { code?: string } | undefined)?.code, "github_import_preflight_failed");
  if (mode === "forged") {
    assert.ok(error instanceof Error);
    const report = JSON.parse(error.message) as { findings: { item_id: string; field: string }[] };
    assert.deepEqual([...new Set(report.findings.map(hit => hit.item_id))], [plan.itemIds![0]![1]]);
    assert.ok(report.findings.every(hit => hit.field === "body"));
    assert.ok(!error.message.includes(unsafe.body));
  }
  assert.doesNotMatch(String(error), /no item was written/i);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 0);
}, true));

test("atomic preview and apply agree for generated clean and private mirror replacements", async () => tracker(async root => {
  const repo = "fixture/issues";
  const { item } = await createImportMirror({ title: "Previous mirror", type: "Issue", tags: `gh:${repo}#7`,
    body: "/" + "tmp/older-body" }, { pmRoot: root });
  let seed = 253;
  for (let i = 0; i < 6; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const unsafe = (seed & 1) === 0;
    const body = `Source ${seed.toString(36)}` + (unsafe ? " /" + "tmp/generated" : "");
    const source = { resolveToken: () => undefined, fetchIssues: async () => [{ ...issue(repo), body }], fetchIssueTimeline: async () => [] };
    const before = (await get(item.id, {}, { pmRoot: root })).item_hash;
    for (const dryRun of [true, false]) {
      const run = () => runImport(repo, root, parseImportOptions({ atomic: true, dryRun }), source);
      if (unsafe) await assert.rejects(run, { code: "github_import_preflight_failed" });
      else await run();
      const stored = await get(item.id, {}, { pmRoot: root });
      if (dryRun || unsafe) assert.equal(stored.item_hash, before);
      else assert.equal(stored.item.body, body);
    }
  }
}));

test("gated import write routes leave items, history and recovery unchanged when Git input is unavailable", async () => tracker(async root => {
  const repo = "fixture/issues";
  const source = issue(repo);
  const { item } = await createImportMirror({ title: "Previous mirror", type: "Task", tags: `gh:${repo}#7`,
    body: "/" + "tmp/older-body" }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({ type: "Task" }), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  const fetchIssues = async () => [source];
  const apply = (atomic: boolean, gate = true) => runImport(repo, root, parseImportOptions({ atomic, gate, type: "Task" }), { fetchIssues });
  // Reads may populate disposable SDK caches. Compare documents and durable journals byte for byte.
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([file]) => !file.startsWith("runtime/")));
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { gate: true, onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Retain before writing");
  } }), /interrupted/);
  const [pending] = await listUnfinishedGithubImports(root);
  const plan = (await readGithubImportPlan(root, pending!.transactionId))!;
  const interrupted = durable();
  for (const run of [() => apply(false), () => apply(true), () => importGithubAtomic(root, repo, [entry], { gate: true, requireGitGate: true }),
    () => resumeGithubImport(root, plan, { gate: true, requireGitGate: true })]) {
    await assert.rejects(run, /not inside a Git work tree/);
    assert.deepEqual(durable(), interrupted);
  }
  const recovered = await apply(true, false);
  assert.equal(Reflect.get(recovered, "replayedOriginalPlan"), true);
  assert.equal((await get(item.id, {}, { pmRoot: root })).item.body, source.body);
  const before = durable();
  for (const run of [() => apply(false), () => apply(true), () => importGithubAtomic(root, repo, [entry], { gate: true, requireGitGate: true })]) {
    await assert.rejects(run, /not inside a Git work tree/);
    assert.deepEqual(durable(), before);
  }
}));

test("gated recovery retires a verified terminal receipt without replaying tracker writes", async () => tracker(async root => {
  const repo = "fixture/issues";
  const source = issue(repo);
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), undefined, undefined, undefined,
    { items: [], releases: [], timeline: async () => [] }))!;
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onTransition: context => {
    if (context.transition === "committed") throw new WorkspaceTransactionInterruptedError("Retain after the native commit");
  } }), /committed journal/);
  const [name] = readdirSync(join(root, "transactions/pm-github"));
  const file = join(root, "transactions/pm-github", name!);
  const record = (await readGithubImportPlan(root, name!.slice(0, -5)))!;
  const journal = join(root, "transactions/sdk", name!);
  const originalJournal = readFileSync(journal, "utf8");
  const fetchIssues = async () => { throw new Error("Recovery must finish before fetching"); };
  const recover = () => runImport(repo, root, parseImportOptions({ atomic: true, gate: true }), { fetchIssues });
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([path]) => !path.startsWith("runtime/")));
  const cases = [
    { ...record, entries: [{ ...record.entries[0]!, syncAnnotations: true }] },
    { ...record, linkDeps: true, dependencyIssues: [source] },
    { ...record, finalization: undefined, closureHeads: undefined, mutations: record.mutations.filter(row => row.op !== "finalize") },
    { ...record, mutations: record.mutations.map(row => row.op === "update" ? { ...row, options: { ...row.options, title: "Different public row" } } : row) },
  ];
  for (const candidate of cases) {
    writeFileSync(file, JSON.stringify(candidate));
    const before = durable();
    await assert.rejects(recover, /not inside a Git work tree/);
    assert.deepEqual(durable(), before, "A plan with possible writes still needs Git");
  }
  writeFileSync(file, JSON.stringify(record));
  writeFileSync(journal, JSON.stringify({ ...JSON.parse(originalJournal), transactionId: "another-transaction" }));
  const mismatchedJournal = durable();
  await assert.rejects(recover, { code: "transaction_journal_invalid" }, "A journal of another transaction stops the recovery before the Git check");
  assert.deepEqual(durable(), mismatchedJournal);
  rmSync(journal);
  const withoutProof = durable();
  await assert.rejects(recover, /not inside a Git work tree/);
  assert.deepEqual(durable(), withoutProof);
  const terminal = JSON.parse(originalJournal) as { stepIds: string[]; completedStepIds: string[]; recoveryData: { mutations: unknown[] } };
  const legacy = { kind: "item-mutations-v1", mutations: terminal.recoveryData.mutations, createCompensation: "delete" };
  const current = { ...legacy, createConflict: "adopt", idPrefix: "fixture-" };
  for (const recoveryData of [
    { ...legacy, createConflict: "adopt" }, { ...legacy, idPrefix: "fixture-" },
    { ...current, createConflict: "refuse" }, { ...current, idPrefix: "other-" },
    { ...current, createCompensation: "close" }, { ...current, unknownControl: true },
  ]) {
    writeFileSync(journal, JSON.stringify({ ...terminal, recoveryData }));
    const before = durable();
    await assert.rejects(recover, /not inside a Git work tree/);
    assert.deepEqual(durable(), before, "Unverified controls cannot retire the plan");
  }
  for (const [damaged, code] of [
    [{ ...terminal, completedStepIds: [] }, "transaction_journal_invalid"],
    [{ ...terminal, completedStepIds: [...terminal.completedStepIds, terminal.completedStepIds[0]] }, "transaction_journal_invalid"],
    [{ ...terminal, stepIds: [...terminal.stepIds].reverse() }, "github_import_plan_drift"],
  ] as const) {
    writeFileSync(journal, JSON.stringify(damaged));
    const before = durable();
    await assert.rejects(recover, { code });
    assert.deepEqual(durable(), before, "An invalid native journal cannot retire its recovery receipt");
  }
  for (const receipt of [originalJournal, ...[legacy, current].map(recoveryData => JSON.stringify({ ...terminal, recoveryData }))]) {
    writeFileSync(file, JSON.stringify(record));
    writeFileSync(journal, receipt);
    const before = durable();
    await assert.rejects(recover, /not inside a Git work tree/);
    const { [`transactions/pm-github/${name}`]: retired, ...documents } = before;
    assert.ok(retired);
    assert.deepEqual(durable(), documents, "The terminal path may retire only its own operational receipt");
  }
}));

for (const route of ["gated API", "gated command", "ungated API", "legacy API"] as const) {
  test(`completed import recovery requires current ownership after a native restore (${route})`, async () => tracker(async root => {
    const repo = "fixture/issues";
    const source = issue(repo);
    const { item } = await create({ title: "Native citation", type: "Task", body: `Issue: ${source.html_url}` }, { pmRoot: root });
    const native = (await get(item.id, {}, { pmRoot: root })).item;
    assert.deepEqual(githubOwnedIdentityKeys(native), []);
    const entry = (await prepareGithubImport(source, repo, parseImportOptions({ "adopt-cited": true }), undefined, undefined, undefined,
      { items: [native], releases: [], timeline: async () => [] }))!;
    assert.equal(entry.identity?.via, "citation");
    assert.equal(entry.match?.id, item.id);

    const legacy = route === "legacy API";
    await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onTransition: context => {
      if (context.transition === (legacy ? "prepared" : "committed")) throw new WorkspaceTransactionInterruptedError("Keep the adoption receipt");
    } }), legacy ? /interrupted/ : /committed journal/);
    const planDir = join(root, "transactions", "pm-github");
    const [file] = readdirSync(planDir);
    const transactionId = file!.slice(0, -5);
    let record = (await readGithubImportPlan(root, transactionId))!;
    if (legacy) {
      // Model the released plan shape before its first mutation, then commit through the real SDK.
      record = { ...record, finalization: undefined, closureHeads: undefined, mutations: record.mutations.filter(row => row.op !== "finalize") };
      writeFileSync(join(planDir, file!), JSON.stringify(record));
      rmSync(join(root, "transactions", "sdk", file!));
      await assert.rejects(() => resumeGithubImport(root, record, { onTransition: context => {
        if (context.transition === "committed") throw new WorkspaceTransactionInterruptedError("Keep the committed legacy adoption receipt");
      } }), /committed journal/);
    }
    const committed = (await get(item.id, {}, { pmRoot: root })).item;
    assert.deepEqual(githubOwnedIdentityKeys(committed), [`${repo}#${source.number}`]);
    const committedVersion = String((await readHistorySnapshot(getHistoryPath(root, item.id), item.id)).entries.length);

    await restore(item.id, "1", { author: "fixture", message: "Restore the version before adoption" }, { pmRoot: root });
    const restored = (await get(item.id, {}, { pmRoot: root })).item;
    assert.equal(restored.body, native.body);
    assert.deepEqual(githubOwnedIdentityKeys(restored), []);
    const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([path]) => !path.startsWith("runtime/")));
    const before = durable();
    const gated = route === "gated command" || route === "gated API";
    let fetched = false;
    const run = () => route === "gated command"
      ? runImport(repo, root, parseImportOptions({ atomic: true, gate: true }), { fetchIssues: async () => {
        fetched = true;
        throw new Error("Recovery must finish before fetching");
      } })
      : resumeGithubImport(root, record, { gate: gated, requireGitGate: gated });

    await assert.rejects(run, { code: "github_import_owner_conflict" });
    assert.equal(fetched, false);
    assert.ok(JSON.stringify(durable()) === JSON.stringify(before), "Ownership refusal preserves the original item, history, journal and saved plan");

    await restore(item.id, committedVersion, { author: "fixture", message: "Restore the intended durable ownership" }, { pmRoot: root });
    const { result } = await captureStderr(async () => await run());
    assert.ok("recovered" in result && result.recovered);
    assert.equal(result.transactionId, transactionId);
    assert.deepEqual(readdirSync(join(root, "transactions", "pm-github")), []);
  }, route === "gated command"));
}

test("ownership inventory enumerates every call to the durable import target builder", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const inventory = readFileSync(new URL("../docs/identity-ownership-inventory.md", import.meta.url), "utf8");
  const calls = source.split("\n").flatMap((line, index) =>
    /\bgithubImportOwnershipTarget\(/.test(line) && !/function githubImportOwnershipTarget\(/.test(line) ? [index + 1] : []);
  assert.ok(calls.length > 1);
  const indexed = [...inventory.matchAll(/`index\.ts:(\d+)` githubImportOwnershipTarget\(\)/g)].map(match => Number(match[1]));
  assert.deepEqual(indexed.sort((left, right) => left - right), calls);
});

test("comment-lock TTL documentation scopes the fallback to an unusable owner PID", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const description = /\/\*\* ([^\n]+) \*\/\nexport const IMPORT_LOCK_TTL_MS_DEFAULT/.exec(source)?.[1];
  assert.match(description ?? "", /no usable owner PID/i);
});

/** Store the same native document at its released Markdown path. */
async function storeMarkdownMirror(root: string, id: string): Promise<void> {
  const itemPath = join(root, "tasks", `${id}.toon`);
  const { document } = await readLocatedItem({ id, type: "Task", itemPath, item_format: "toon" });
  writeFileSync(join(root, "tasks", `${id}.md`), serializeItemDocument(document, { format: "json_markdown" }));
  rmSync(itemPath);
}

for (const route of ["replay", "locked write"] as const) test(`atomic format move checks the live source path (${route})`, async () => tracker(async root => {
  const repo = "fixture/issues";
  const { item } = await createImportMirror({ title: "Existing mirror", type: "Task", tags: `gh:${repo}#7`,
    expectedResult: "/" + "tmp/retained-on-format-move" }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(issue(repo), repo, parseImportOptions({ type: "Task" }), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([file]) => !file.startsWith("runtime/")));
  if (route === "replay") {
    // Update-only content rows omit the type, but can still convert the source file.
    await assert.rejects(() => importGithubAtomic(root, repo, [entry], { updateOnly: true, onTransition: context => {
      if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Keep the original update-only plan");
    } }), /interrupted/);
    const [journal] = await listUnfinishedGithubImports(root);
    const record = (await readGithubImportPlan(root, journal!.transactionId))!;
    await storeMarkdownMirror(root, item.id);
    const before = durable();
    await assert.rejects(() => resumeGithubImport(root, record), { code: "github_import_preflight_failed" });
    assert.ok(JSON.stringify(durable()) === JSON.stringify(before), "Format refusal preserves the journal, plan, item and history");
  } else {
    const history = readFileSync(join(root, "history", `${item.id}.jsonl`), "utf8");
    await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onPlanStaged: () => storeMarkdownMirror(root, item.id) }), /changed after relocation preflight/);
    assert.ok(durable()[`tasks/${item.id}.md`]);
    assert.equal(durable()[`tasks/${item.id}.toon`], undefined);
    assert.equal(readFileSync(join(root, "history", `${item.id}.jsonl`), "utf8"), history);
  }
}));

test("refresh replays a pending Markdown conversion with the source allowlist", async () => tracker(async root => {
  const repo = "fixture/issues";
  const retained = "/" + "tmp/retained-on-refresh";
  const { item } = await createImportMirror({ title: "Original Task", type: "Task", tags: `gh:${repo}#7`,
    expectedResult: retained }, { pmRoot: root });
  const entry = (await prepareGithubImport(issue(repo), repo, parseImportOptions({ type: "Task" }), undefined, item, undefined,
    { items: [item], releases: [], timeline: async () => [] }))!;
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { updateOnly: true, onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Keep the pending refresh plan");
  } }), /interrupted/);
  const [pending] = await listUnfinishedGithubImports(root);
  assert.ok(pending);
  await storeMarkdownMirror(root, item.id);
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([file]) => !file.startsWith("runtime/")));
  const before = durable();
  await withMockGithub((_request, response) => jsonResponse(response, 200, { data: { repository: { i7: null } } }), async server => {
    await assert.rejects(() => runRefresh(repo, root, { atomic: true }), { code: "github_import_preflight_failed", message: /item relocation/ });
    assert.equal(server.requests.length, 0);
    assert.deepEqual(durable(), before);

    const hash = createHash("sha256").update(retained).digest("hex");
    writeFileSync(join(root, "..", GATE_ALLOWLIST_FILENAME), JSON.stringify({ [hash]: { reason: "Synthetic fixture path reviewed for retention." } }));
    const result = await runRefresh(repo, root, { atomic: true });
    assert.equal(result.resumed, 1);
    const after = durable();
    assert.ok(after[`tasks/${item.id}.toon`]);
    assert.equal(after[`tasks/${item.id}.md`], undefined);
    assert.equal(after[`transactions/pm-github/${pending.transactionId}.json`], undefined);
    assert.equal((await get(item.id, {}, { pmRoot: root })).item.expected_result, retained);
  });
}, true));

test("atomic relocation replay scans live retained fields before mutating a plain tracker", async () => tracker(async root => {
  const repo = "fixture/issues";
  const source = issue(repo);
  const { item } = await createImportMirror({ title: "Original Task", type: "Task", tags: `gh:${repo}#7` }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({ type: "Issue" }), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Retain before moving the item");
  } }), /interrupted/);
  const [pending] = await listUnfinishedGithubImports(root);
  const plan = (await readGithubImportPlan(root, pending!.transactionId))!;
  const stale = "/" + "tmp/retained-on-replay";
  await mutateItem({ pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update",
    mutate: document => {
      document.metadata.expected_result = stale;
      return { changedFields: ["expected_result"] };
    } });
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([file]) => !file.startsWith("runtime/")));
  const before = durable();
  await assert.rejects(() => resumeGithubImport(root, plan), { code: "github_import_preflight_failed" });
  assert.deepEqual(durable(), before);
  assert.equal((await get(item.id, {}, { pmRoot: root })).item.type, "Task");
}));

for (const unsafeIndex of [0, 1]) test(`refresh checks every selected relocation before replay (unsafe plan ${unsafeIndex + 1})`, async () => tracker(async root => {
  const repo = "fixture/issues";
  const issueNumbers = new Map<string, number>();
  const isolated: string[] = [];
  for (const number of [7, 8]) {
    const source = { ...issue(repo), number, html_url: `https://github.com/${repo}/issues/${number}` };
    const { item } = await createImportMirror({ title: `Original Task ${number}`, type: "Task", tags: `gh:${repo}#${number}` }, { pmRoot: root });
    issueNumbers.set(item.id, number);
    const match = (await get(item.id, {}, { pmRoot: root })).item;
    const entry = (await prepareGithubImport(source, repo, parseImportOptions({ type: "Issue" }), undefined, match, undefined,
      { items: [match], releases: [], timeline: async () => [] }))!;
    await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onTransition: context => {
      if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Retain before moving the item");
    } }), /interrupted/);
    if (number === 7) {
      // Stage the other full import independently without auto-resuming the first.
      const [first] = await listUnfinishedGithubImports(root);
      for (const dir of ["sdk", "pm-github"]) {
        const file = join(root, "transactions", dir, `${first!.transactionId}.json`);
        renameSync(file, `${file}.fixture`);
        isolated.push(file);
      }
    }
  }
  for (const file of isolated) renameSync(`${file}.fixture`, file);
  const pending = await listUnfinishedGithubImports(root);
  assert.equal(pending.length, 2);
  const unsafe = pending[unsafeIndex]!;
  const safe = pending[1 - unsafeIndex]!;
  const unsafeId = unsafe.itemIds[0]!;
  const safeId = safe.itemIds[0]!;
  await mutateItem({ pmRoot: root, id: unsafeId, settings: await readSettings(root), author: "fixture", op: "update",
    mutate: document => {
      document.metadata.expected_result = "/" + "tmp/retained-on-batch-replay";
      return { changedFields: ["expected_result"] };
    } });
  const durable = () => Object.fromEntries(Object.entries(snapshot(root)).filter(([file]) => !file.startsWith("runtime/")));
  const before = durable();
  await withMockGithub((_request, response) => jsonResponse(response, 200, { data: { repository: { i7: null, i8: null } } }), async server => {
    await assert.rejects(() => runRefresh(repo, root, { atomic: true }), error => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "github_import_preflight_failed");
      const report = JSON.parse(error.message) as { findings: { item_id: string; field: string }[] };
      assert.ok(report.findings.length > 0);
      assert.ok(report.findings.every(hit => hit.item_id === unsafeId && hit.field === "expected_result"));
      return true;
    });
    assert.equal(server.requests.length, 0);
    assert.ok(JSON.stringify(durable()) === JSON.stringify(before), "Every item, history, journal and saved plan must survive a batch refusal byte for byte");

    const result = await runRefresh(repo, root, { atomic: true }, { numbers: [issueNumbers.get(safeId)!] });
    assert.equal(result.resumed, 1, "An unsafe plan outside the selected scope must not block a safe replay");
    assert.equal((await get(safeId, {}, { pmRoot: root })).item.type, "Issue");
    assert.equal((await get(unsafeId, {}, { pmRoot: root })).item.type, "Task");
    const path = `transactions/pm-github/${unsafe.transactionId}.json`;
    assert.equal(durable()[path], before[path]);
    assert.equal(durable()[`transactions/pm-github/${safe.transactionId}.json`], undefined);
  });
}));

test("atomic relocation rejects a local edit after preflight under the native lock", async () => tracker(async root => {
  const repo = "fixture/issues";
  const source = issue(repo);
  const { item } = await createImportMirror({ title: "Original Task", type: "Task", tags: `gh:${repo}#7` }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({ type: "Issue" }), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  const stale = "/" + "tmp/added-by-peer";
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], {
    onPlanStaged: async () => {
      await mutateItem({ pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update",
        mutate: document => {
          document.metadata.expected_result = stale;
          return { changedFields: ["expected_result"] };
        } });
    },
  }), /changed after relocation preflight/);
  const stored = (await get(item.id, {}, { pmRoot: root })).item;
  assert.equal(stored.type, "Task");
  assert.equal(stored.title, "Original Task");
  assert.equal(stored.expected_result, stale);
}));

for (const mode of ["restore", "resume", "peer edit", "raw edit", "removed", "after finalize"] as const) test(`atomic relocation compensation preserves the correct item version (${mode})`, async () => tracker(async root => {
  const repo = "fixture/issues";
  const { item } = await createImportMirror({ title: "Original Task", type: "Task", tags: `gh:${repo}#7` }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const corpus = { items: [match], releases: [], timeline: async () => [] };
  const first = (await prepareGithubImport(issue(repo), repo, parseImportOptions({ type: "Issue" }), undefined, match, undefined, corpus))!;
  const next = { ...issue(repo), number: 8, html_url: `https://github.com/${repo}/issues/8` };
  const second = (await prepareGithubImport(next, repo, parseImportOptions({}), undefined, undefined, undefined, corpus))!;
  const failure = "Fixture failed after relocating the first mirror";
  const destination = join(root, "issues", `${item.id}.toon`);
  const failureStep = mode === "after finalize" ? /^\d+-finalize-/ : /^\d+-update-/;
  await assert.rejects(() => importGithubAtomic(root, repo, [first, second], { onTransition: async context => {
    if (context.transition === "step_compensating") {
      if (mode === "resume") throw new WorkspaceTransactionInterruptedError("Retain the rollback");
      if (mode === "removed") rmSync(destination);
      if (mode === "raw edit") {
        const { document } = await readLocatedItem({ id: item.id, type: "Issue", itemPath: destination, item_format: "toon" });
        document.metadata.title = "Offline edit after the move";
        writeFileSync(destination, serializeItemDocument(document, { format: "toon" }));
      }
    }
    if (context.transition === "step_recorded" && failureStep.test(context.stepId ?? "")) {
      assert.equal((await get(item.id, {}, { pmRoot: root })).item.type, "Issue");
      if (mode === "peer edit") await mutateItem({
        pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update",
        mutate: document => {
          document.metadata.title = "Local edit after the move";
          return { changedFields: ["title"] };
        },
      });
      throw new Error(failure);
    }
  } }), mode === "restore" ? new RegExp(`completed its normal compensation path.*${failure}`) :
    /completed its normal compensation path|compensation was incomplete/);
  if (mode === "resume") {
    const [journal] = await listUnfinishedGithubImports(root);
    assert.ok(journal);
    const record = (await readGithubImportPlan(root, journal.transactionId))!;
    await assert.rejects(() => resumeGithubImport(root, record, { onTransition: context => {
      if (context.transition === "compensated") throw new WorkspaceTransactionInterruptedError("Pause after rollback");
    } }), /Pause after rollback/);
  }
  if (mode === "removed") {
    assert.ok(!snapshot(root)[`issues/${item.id}.toon`]);
    assert.ok(!snapshot(root)[`tasks/${item.id}.toon`]);
    return;
  }
  const stored = (await get(item.id, {}, { pmRoot: root })).item;
  const history = await readHistorySnapshot(getHistoryPath(root, item.id), item.id);
  if (mode === "peer edit" || mode === "raw edit") {
    assert.equal(stored.type, "Issue");
    assert.equal(stored.title, mode === "peer edit" ? "Local edit after the move" : "Offline edit after the move");
    assert.equal(history.entries.at(-1)?.op, "update");
  } else {
    assert.equal(stored.type, "Task");
    assert.equal(stored.title, "Original Task");
    assert.equal(history.entries.at(-1)?.op, "restore");
    assert.deepEqual(await listUnfinishedGithubImports(root), []);
  }
}));

test("default preflight scans the same mirror projection as atomic staging", async () => tracker(async root => {
  const repo = "fixture/issues";
  const stale = "/" + "tmp/stale-projection";
  const { item } = await createImportMirror({ title: "Previous mirror", type: "Task", tags: `gh:${repo}#7`,
    body: stale, expectedResult: stale }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(issue(repo), repo, parseImportOptions({ type: "Task" }), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  for (const field of ["body", "title", "sourceBody"] as const) {
    for (const unsafe of [false, true]) {
      const prepared = { ...entry, ...(unsafe ? { [field]: stale } : {}) };
      const preflight = scanGithubImportPreflight(root, [prepared]);
      assert.equal(preflight.verdict, unsafe ? "fail" : "pass");
      if (unsafe) {
        assert.ok(preflight.diagnostic!.findings.every(finding => finding.item_id === item.id && finding.field === field));
        await assert.rejects(() => importGithubAtomic(root, repo, [prepared]), { code: "github_import_preflight_failed" });
      }
    }
  }
  const result = await importGithubAtomic(root, repo, [entry]);
  assert.equal(result.updated, 1);
  assert.equal((await get(item.id, {}, { pmRoot: root })).item.body, entry.body);
  const preserved = scanGithubImportPreflight(root, [{ ...entry, preserveContent: true }]);
  assert.equal(preserved.verdict, "fail");
  assert.ok(preserved.diagnostic!.findings.some(finding => finding.item_id === item.id && finding.field === "body"));
}));

test("a released full-match snapshot can replay a clean replacement in a non-git tracker", async () => tracker(async root => {
  const repo = "fixture/issues";
  const source = issue(repo);
  const stale = "/" + "tmp/older-mirror";
  const { item } = await createImportMirror({ title: "Older title", type: "Issue", tags: `gh:${repo}#7`, body: stale }, { pmRoot: root });
  const match = (await get(item.id, {}, { pmRoot: root })).item;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), undefined, match, undefined,
    { items: [match], releases: [], timeline: async () => [] }))!;
  await assert.rejects(importGithubAtomic(root, repo, [entry], { onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Retain before writing");
  } }), /interrupted/);
  const [pending] = await listUnfinishedGithubImports(root);
  const plan = (await readGithubImportPlan(root, pending!.transactionId))!;
  assert.ok(!JSON.stringify(plan).includes(stale));
  assert.deepEqual(githubOwnedIdentityKeys(plan.entries[0]!.match!), [`${repo}#7`]);
  // Released plans saved the complete matched item.
  plan.entries[0]!.match = match;
  writeFileSync(join(root, "transactions/pm-github", `${pending!.transactionId}.json`), JSON.stringify(plan));
  const result = await runImport(repo, root, parseImportOptions({ atomic: true }), {
    fetchIssues: async () => { throw new Error("Recovery must use the recorded clean source"); },
  });
  assert.equal(Reflect.get(result, "replayedOriginalPlan"), true);
  assert.equal((await get(item.id, {}, { pmRoot: root })).item.body, source.body);
}));

test("passing saved preflight permits exact replay without git", async () => tracker(async root => {
  const entry = (await prepareGithubImport(issue(), "fixture/issues", parseImportOptions({ atomic: true }), undefined, undefined, undefined,
    { items: [], releases: [], timeline: async () => [] }))!;
  await assert.rejects(() => importGithubAtomic(root, "fixture/issues", [entry], { onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Clean preflight fixture");
  } }), /interrupted/);
  const { result } = await captureStderr(() => runImport("fixture/issues", root, parseImportOptions({ atomic: true }), { fetchIssues: async () => { throw new Error("Original plan must replay"); } }));
  assert.ok("replayedOriginalPlan" in result && result.replayedOriginalPlan);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
}));

for (const changed of [false, true]) test(`refresh recovers committed side data before fetching fresh input (${changed})`, async () => tracker(async root => {
  const source = issue();
  const item = await local(root, { github_url: source.html_url });
  const entry = (await prepareGithubImport(source, "fixture/issues", parseImportOptions({ "comments-mode": "annotations" }), undefined, item,
    async () => [{ id: 77, body: "Original planned annotation", created_at: source.updated_at, user: { login: "fixture" } }],
    { items: [item], releases: [], timeline: async () => [] }))!;
  await assert.rejects(() => importGithubAtomic(root, "fixture/issues", [entry], { updateOnly: true, onTransition: context => {
    if (context.transition === "committed") throw new WorkspaceTransactionInterruptedError("Committed before side data");
  } }), /committed journal/);
  assert.doesNotMatch(JSON.stringify((await comments(item.id, {}, { pmRoot: root })).comments), /Original planned annotation/);
  const updatedAt = changed ? "2025-03-01T00:00:00Z" : source.updated_at;
  await withMockGithub((request, response) => jsonResponse(response, 200, request.url === "/graphql" ? { data: { repository: { i7: {
    number: 7, title: changed ? "New source title" : source.title, body: source.body, state: "OPEN", stateReason: null,
    createdAt: source.created_at, updatedAt, closedAt: null, url: source.html_url, author: null,
    labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  } } } } : []), async () => {
    const result = await runRefresh("fixture/issues", root, {});
    assert.equal((await comments(item.id, {}, { pmRoot: root })).comments.filter(note => JSON.stringify(note).includes("Original planned annotation")).length, 1);
    assert.equal((await get(item.id, {}, { pmRoot: root })).item.github_updated_at, updatedAt);
    assert.equal(result.resumed, 1);
    assert.equal(result.updated, changed ? 1 : 0);
  });
  assert.equal((await comments(item.id, {}, { pmRoot: root })).comments.filter(note => JSON.stringify(note).includes("Original planned annotation")).length, 1);
  assert.equal((await get(item.id, {}, { pmRoot: root })).item.github_updated_at, updatedAt);
  assert.deepEqual(readdirSync(join(root, "transactions/pm-github")), []);
}));


test("repository normalization handles adversarial suffixes while preserving released keys", () => {
  assert.equal(normalizeGithubRepository(" FIXTURE/ISSUES" + "/".repeat(50000)), "fixture/issues");
  assert.equal(normalizeGithubRepository("FIXTURE/REPO,PART"), "fixture/repo,part");
  assert.equal(normalizeGithubRepository("fixture/issues/pull"), "fixture/issues/pull");
  // Bound the old quadratic failure in a child; the shared helper runs in linear time.
  const helper = new URL("../github-url.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { normalizeGithubRepository } from ${JSON.stringify(helper)}; const value = "fixture/issues" + "/".repeat(200000) + "x"; if (normalizeGithubRepository(value) !== value) process.exitCode = 1;`],
    { timeout: 8000, encoding: "utf8" });
  assert.equal(result.status, 0, "Repository suffix normalization must finish within its bounded child process");
});
