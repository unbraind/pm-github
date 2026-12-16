/** Exercise native REST export with real trackers and a synthetic repository. */
import assert from "node:assert/strict";
import test from "node:test";
import fs, { copyFileSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { acquireLockLease, runWithActiveExtensions, setActiveExtensionServices, init, create, deleteItem, createPmCliExpectedError, EXIT_CODE, get, getItemPath, getHistoryPath, listAllComplete, update, mutateItem, readSettings } from "@unbrained/pm-cli/sdk";
import { decode } from "@toon-format/toon";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyExportPlan, applyOutcomeError, buildExportPlan, decodeCompletePmItems, parseImportOptions, runImport, type ExportApplyResult, type GhIssue } from "../index.ts";
import { createExportIssue, exportBindingFile, readExportBinding, readExportBindings } from "../export-binding.ts";
import { githubHttpRefusal } from "../github-http-error.ts";
import { captureStderr, jsonResponse, withMockGithub, withEnv } from "./helpers/mock-github-server.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";

const repo = "fixture/repo";
const harness = createExtensionTestHarness(extension, { capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"] });

/** Give each case a plain directory with a native tracker and no git dependency. */
async function tracker(run: (root: string, id: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "github-export-"));
  const root = join(directory, "tracker");
  try {
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
    const { item } = await create({ title: "Native issue", type: "Task" }, { pmRoot: root, noExtensions: true });
    await withEnv({ GITHUB_TOKEN: "fixture", PM_PATH: root, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" }, () => run(root, item.id));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Snapshot both durable streams, retaining byte equality rather than comparing projections. */
async function itemBytes(root: string, id: string) {
  const item = (await get(id, {}, { pmRoot: root })).item;
  return { item: readFileSync(getItemPath(root, item.type!, id), "utf8"), history: readFileSync(getHistoryPath(root, id), "utf8") };
}

test("a confirmed export binding links the imported issue to its exported item", async () => tracker(async (root, id) => {
  // Export the unlinked native item; the synthetic transport returns issue 81.
  await withMockGithub(async (_request, response) => jsonResponse(response, 201, { number: 81 }), async () => {
    const h = await harness;
    const applied = (await h.runExporter({ exporter: "github", pmRoot: root, global: { json: true }, options: { repo, ids: id, apply: true } })).result as ExportApplyResult;
    assert.equal(applied.created, 1);
  });
  assert.deepEqual(readExportBinding(root, repo, id), { repo, id, number: 81 });
  const issue: GhIssue = {
    number: 81, title: "Native issue", body: "", state: "open", state_reason: null, labels: [], user: null, assignee: null, milestone: null,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", html_url: `https://github.com/${repo}/issues/81`,
  };
  const importing = () => captureStderr(() => runImport(repo, root, parseImportOptions({ state: "all", atomic: true }),
    { resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueComments: async () => [] })).then(held => held.result as Record<string, unknown>);
  // The exported issue imports back onto exactly its exported owner, not a duplicate.
  const first = await importing();
  assert.equal(first.imported, 0);
  assert.equal(first.updated, 1);
  const corpus = decodeCompletePmItems(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true }));
  assert.equal(corpus.length, 1);
  assert.equal(corpus[0]!.id, id);
  assert.equal(corpus[0]!.github_url, `https://github.com/${repo}/issues/81`);
  // A repeat import is an entirely read-only no-op, byte for byte.
  const before = await itemBytes(root, id);
  const second = await importing();
  assert.equal(second.unchanged, true);
  assert.deepEqual(await itemBytes(root, id), before);
  // The export/import cycle leaves the next export an update, not a refusal.
  assert.equal(buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root })[0]!.action, "update");
}));

test("the binding scan skips foreign, pending and vanished records and refuses unreadable entries", async () => tracker(async (root, id) => {
  // A pending reservation (delivery still ambiguous) never links anything.
  const reservation = await createExportIssue(root, repo, id, async () => { throw new Error("transport lost"); });
  assert.equal(reservation.outcome, "ambiguous");
  assert.deepEqual(readExportBindings(root, repo), []);
  // Foreign repositories, foreign extensions and vanished records never affect this one.
  writeFileSync(exportBindingFile(root, "other/repo", "peer"), JSON.stringify({ repo: "other/repo", id: "peer", number: 5 }));
  writeFileSync(join(root, "github-exports", "notes.txt"), "not a binding");
  const directory = join(root, "github-exports");
  const gone = join(directory, "gone.json");
  symlinkSync(join(root, "nowhere"), gone);
  assert.throws(() => readExportBindings(root, repo), /Could not read the GitHub export binding record gone.json/);
  rmSync(gone);

  // Bun does not rebind named built-in exports. Under Node, force the
  // disappearance immediately after enumeration instead of racing a timer.
  if (!process.versions.bun) {
    writeFileSync(gone, "{}");
    const readDirectory = fs.readdirSync;
    fs.readdirSync = ((path: string) => {
      const files = readDirectory(path);
      if (path === directory) rmSync(gone);
      return files;
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    try { assert.deepEqual(readExportBindings(root, repo), []); }
    finally { fs.readdirSync = readDirectory; syncBuiltinESMExports(); }
  }
  // Every JSON record must identify a valid repository and belong at its canonical path.
  const forged = exportBindingFile(root, repo, "forged");
  for (const invalid of [null, {}, { repo: 1 }, { repo: "" }, { repo: "no-slash" }, { repo: "fixture/.." },
    { repo: "Fixture/Repo", id: "forged", number: 5 }, { repo, id: "forged", number: "eighty-one" },
    { repo: "other/repo", id: "forged", number: 5 }]) {
    writeFileSync(forged, JSON.stringify(invalid));
    assert.throws(() => readExportBindings(root, repo), /Invalid GitHub export binding record/);
  }
  rmSync(forged);
  // A record path that cannot be read fails closed too.
  mkdirSync(join(root, "github-exports", "trap.json"));
  assert.throws(() => readExportBindings(root, repo), /Could not read the GitHub export binding record/);
  rmSync(join(root, "github-exports", "trap.json"), { recursive: true });
  // A bindings location that is not a directory fails closed.
  rmSync(join(root, "github-exports"), { recursive: true });
  writeFileSync(join(root, "github-exports"), "not a directory");
  assert.throws(() => readExportBindings(root, repo), /Could not read the GitHub export bindings for/);
}));

test("pending reservations and stale records never link an import", async () => tracker(async (root, id) => {
  const reservation = await createExportIssue(root, repo, id, async () => { throw new Error("transport lost"); });
  assert.equal(reservation.outcome, "ambiguous");
  // A binding whose item no longer exists is stale, not authority.
  writeFileSync(exportBindingFile(root, repo, "fixture-gone"), JSON.stringify({ repo, id: "fixture-gone", number: 92 }));
  const issue: GhIssue = {
    number: 92, title: "Native issue", body: "", state: "open", state_reason: null, labels: [], user: null, assignee: null, milestone: null,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", html_url: `https://github.com/${repo}/issues/92`,
  };
  const preimport = decodeCompletePmItems(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true }));
  const held = await captureStderr(() => runImport(repo, root, parseImportOptions({ state: "all", atomic: true }),
    { resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueComments: async () => [],
      // An anonymous corpus row must survive the binding index without authority.
      readItems: () => [{}, ...preimport] }));
  assert.equal((held.result as Record<string, unknown>).imported, 1);
  const corpus = decodeCompletePmItems(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true }));
  assert.equal(corpus.length, 2);
  assert.equal(corpus.find(item => item.id === id)!.github_url, undefined);
}));

/** Model an issues endpoint with no native identity or citation besides its canonical URL. */
function remoteIssue(number: number): GhIssue {
  return { number, title: "Remote issue", body: "", state: "open", state_reason: null, labels: [], user: null, assignee: null, milestone: null,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", html_url: `https://github.com/${repo}/issues/${number}` };
}

for (const owner of ["Linear", "explicit link-only", "GitHub"] as const) {
  const linkOnly = owner !== "GitHub";
  const scenario = `a bound GitHub closure ${linkOnly ? "does not close" : "closes"} the ${owner} item`;
  test(scenario, async () => tracker(async (root, id) => {
    await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update", mutate: doc => {
      doc.metadata.status = "open";
      if (owner === "Linear") {
        doc.metadata.linear_url = "https://linear.app/fixture/issue/ENG-81";
        return { changedFields: ["status", "linear_url"] };
      }
      if (linkOnly) doc.metadata.github_link_only = true;
      return { changedFields: linkOnly ? ["status", "github_link_only"] : ["status"] };
    } });
    const before = (await get(id, {}, { pmRoot: root })).item;
    assert.equal(before.status, "open");
    assert.equal(before.github_url, undefined);
    assert.equal(before.github_link_only, owner === "explicit link-only" ? true : undefined);
    const closedAt = new Date(Date.parse(before.created_at!) + 1000).toISOString();
    const issue: GhIssue = { ...remoteIssue(81), body: "No provider backlink", state: "closed", state_reason: "completed",
      created_at: before.created_at!, updated_at: closedAt, closed_at: closedAt };
    await createExportIssue(root, repo, id, async () => ({ number: issue.number }));

    const result = await runImport(repo, root, parseImportOptions({ state: "all", atomic: true }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueTimeline: async () => [],
    });
    assert.ok("imported" in result);
    assert.equal(result.imported, 0);
    assert.equal(result.updated, 1);
    const after = (await get(id, {}, { pmRoot: root })).item;
    assert.equal(after.status, linkOnly ? before.status : "closed");
    assert.equal(after.closed_at, linkOnly ? before.closed_at : closedAt);
    assert.equal(after.completed_at, linkOnly ? before.completed_at : closedAt);
    assert.equal(after.github_url, issue.html_url);
    assert.equal(after.github_state, "closed");
    assert.equal(after.github_closed_at, closedAt);
    assert.equal(after.github_link_only, linkOnly);
  }));
}

test("a dangling binding directory refuses an import before it can duplicate a native item", async () => tracker(async (root, id) => {
  assert.deepEqual(readExportBindings(root, repo), []);
  await createExportIssue(root, repo, id, async () => ({ number: 84 }));
  const directory = join(root, "github-exports");
  const missingTarget = join(root, "restored-exports");
  const backup = join(root, "backup-exports");
  renameSync(directory, backup);
  symlinkSync(missingTarget, directory, "dir");
  const before = await itemBytes(root, id);
  const importing = () => runImport(repo, root, parseImportOptions({ atomic: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [remoteIssue(84)], fetchIssueComments: async () => [],
  });
  await assert.rejects(importing, /Could not read the GitHub export bindings for/);
  assert.deepEqual(await itemBytes(root, id), before);
  assert.deepEqual((await listAllComplete({}, { pmRoot: root })).items.map(item => item.id), [id]);

  renameSync(backup, missingTarget);
  const restored = await importing();
  assert.ok("imported" in restored);
  assert.equal(restored.imported, 0);
  assert.equal(restored.updated, 1);
}));

for (const atomic of [false, true]) test(`an export confirmed after the import scan fences the stale create (atomic=${atomic})`, async () => tracker(async (root, id) => {
  const started = signal(), finish = signal();
  const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  const exporting = applyExportPlan(plan, repo, undefined, async () => {
    started.resolve();
    await finish.promise;
    return { number: 83 };
  });
  const issue = remoteIssue(83);
  const importing = (onTimeline: () => Promise<void>) => runImport(repo, root, parseImportOptions({ atomic }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueTimeline: async () => { await onTimeline(); return []; },
  });
  try {
    await waitForSend(started.promise, exporting);
    assert.equal(readExportBinding(root, repo, id)?.number, null);
    await assert.rejects(() => importing(async () => {
      finish.resolve();
      assert.equal((await exporting).created, 1);
    }), { code: "github_import_owner_conflict" });
  } finally { finish.resolve(); await exporting; }
  const corpus = await listAllComplete({}, { pmRoot: root, noExtensions: true });
  assert.deepEqual(corpus.items.map(item => item.id), [id]);
  const retry = await importing(async () => {});
  assert.ok("updated" in retry);
  assert.equal(retry.updated, 1);
  assert.equal((await get(id, {}, { pmRoot: root })).item.github_url, issue.html_url);
}));

test("the documented pending recovery links the verified URL before import", async () => tracker(async (root, id) => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  const pending = readme.split("\n\n").find(paragraph => paragraph.startsWith("A pending record"))!;
  assert.match(pending, /set `github_url` on the original pm item[\s\S]*before importing/i);
  assert.match(pending, /can create a second pm item/i);
  assert.match(readme, /With a confirmed issue number,[^\n]+links[^\n]+automatically/);
  const issue = remoteIssue(84);
  const receipt = await createExportIssue(root, repo, id, async () => { throw new Error("reply lost"); });
  assert.equal(receipt.outcome, "ambiguous");
  await relink(root, id, issue.number);
  await runImport(repo, root, parseImportOptions({}), { resolveToken: () => undefined, fetchIssues: async () => [issue] });
  const corpus = await listAllComplete({}, { pmRoot: root, noExtensions: true });
  assert.deepEqual(corpus.items.map(item => item.id), [id]);
  assert.equal(corpus.items[0]!.github_url, issue.html_url);
}));

for (const atomic of [false, true]) test(`confirmed export binding wins over citation adoption (atomic=${atomic})`, async () => tracker(async (root, id) => {
  const issue = remoteIssue(81);
  const citing = (await create({ type: "Task", title: "Unrelated citing work", body: `Issue: ${issue.html_url}` }, { pmRoot: root })).item;
  const before = await itemBytes(root, citing.id);
  const importing = (dryRun: boolean) => runImport(repo, root, parseImportOptions({ atomic, "adopt-cited": true, "dry-run": dryRun }),
    { resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueTimeline: async () => [] });

  const unbound = await importing(true);
  assert.ok("wouldAdopt" in unbound);
  assert.equal(unbound.wouldAdopt, 1, "the citation would otherwise adopt");
  await createExportIssue(root, repo, id, async () => ({ number: issue.number }));
  const preview = await importing(true);
  assert.ok("wouldAdopt" in preview);
  assert.equal(preview.wouldAdopt, 0);
  assert.equal(preview.wouldImport, 0);
  const result = await importing(false);
  assert.ok("updated" in result);
  assert.equal(result.updated, 1);
  assert.equal((await get(id, {}, { pmRoot: root })).item.github_url, issue.html_url);
  assert.deepEqual(await itemBytes(root, citing.id), before);
}));

test("the documented binding link never replaces an existing native GitHub owner", async () => tracker(async (root, id) => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  assert.match(readme, /automatically if the item has no native GitHub owner or already owns that same issue/);
  assert.match(readme, /a second import cannot replace its first native GitHub owner/);
  const issue = remoteIssue(81);
  const foreign = { ...issue, html_url: "https://github.com/other/repo/issues/81" };
  const importing = (target: string, remote: GhIssue) => runImport(target, root, parseImportOptions({ atomic: true }),
    { resolveToken: () => undefined, fetchIssues: async () => [remote], fetchIssueTimeline: async () => [] });
  await createExportIssue(root, repo, id, async () => ({ number: issue.number }));
  await createExportIssue(root, "other/repo", id, async () => ({ number: foreign.number }));
  await importing(repo, issue);
  const before = await itemBytes(root, id);
  await assert.rejects(() => importing("other/repo", foreign), { code: "github_import_owner_conflict" });
  assert.deepEqual(await itemBytes(root, id), before);
}));

test("duplicate bindings refuse the selected issue and allow an unrelated issue", async () => tracker(async (root, id) => {
  const second = await create({ title: "Second item", type: "Task" }, { pmRoot: root, noExtensions: true });
  await createExportIssue(root, repo, id, async () => ({ number: 91 }));
  await createExportIssue(root, repo, second.item.id, async () => ({ number: 91 }));
  const issue: GhIssue = {
    number: 91, title: "Native issue", body: "", state: "open", state_reason: null, labels: [], user: null, assignee: null, milestone: null,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", html_url: `https://github.com/${repo}/issues/91`,
  };
  const before = await Promise.all([id, second.item.id].map(itemId => itemBytes(root, itemId)));
  await assert.rejects(() => runImport(repo, root, parseImportOptions({ state: "all", atomic: true }),
    { resolveToken: () => undefined, fetchIssues: async () => [issue], fetchIssueComments: async () => [] }),
    { code: "github_import_owner_conflict" });
  assert.deepEqual(await Promise.all([id, second.item.id].map(itemId => itemBytes(root, itemId))), before);
  const corpus = decodeCompletePmItems(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true }));
  assert.equal(corpus.length, 2);
  assert.ok(corpus.every(item => item.github_url === undefined));

  await withMockGithub((_req, res) => jsonResponse(res, 200, remoteIssue(92)), async server => {
    const unrelated = await runImport(repo, root, parseImportOptions({ issue: "92", atomic: true }),
      { resolveToken: () => undefined, fetchIssueTimeline: async () => [], fetchIssueComments: async () => [] });
    assert.ok("imported" in unrelated);
    assert.equal(unrelated.imported, 1);
    assert.deepEqual(server.requests.map(req => req.url), [`/repos/${repo}/issues/92`]);
  });
  assert.deepEqual(await Promise.all([id, second.item.id].map(itemId => itemBytes(root, itemId))), before);
}));

for (const stage of ["planning", "apply"] as const) for (const atomic of [false, true]) {
  test(`an export binding conflicts with another native issue owner (${stage}, atomic=${atomic})`, async () => tracker(async (root, id) => {
    const native = (await create({ title: "Native owner", type: "Task" }, { pmRoot: root, noExtensions: true })).item;
    const issue = remoteIssue(81);
    await relink(root, native.id, issue.number);
    const bind = () => createExportIssue(root, repo, id, async () => ({ number: issue.number }));
    if (stage === "planning") await bind();
    const before = await Promise.all([id, native.id].map(itemId => itemBytes(root, itemId)));
    for (const dryRun of stage === "planning" ? [true, false] : [false]) {
      await assert.rejects(() => runImport(repo, root, parseImportOptions({ atomic, "dry-run": dryRun }), {
        resolveToken: () => undefined,
        fetchIssues: async () => [issue],
        fetchIssueTimeline: async () => { if (stage === "apply") await bind(); return []; },
      }), { code: "github_import_owner_conflict" });
    }
    assert.deepEqual(await Promise.all([id, native.id].map(itemId => itemBytes(root, itemId))), before);
  }));
}

test("a definitive export refusal follows the documented generic failure path", async () => tracker(async (root, id) => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  assert.match(readme, /reports `github_export_ambiguous` with the affected rows only if at least one create has an `ambiguous` outcome/);
  assert.match(readme, /definitive refusals such as HTTP 422 exits through the generic failure path/);
  await withMockGithub((_req, res) => jsonResponse(res, 422, {}), async server => {
    const h = await harness;
    await assert.rejects(() => h.runExporter({ exporter: "github", pmRoot: root, global: { json: true }, options: { repo, ids: id, apply: true } }),
      (error: Error & { exitCode?: number; code?: string; context?: { code?: string; details?: { creates?: unknown[] } } }) => {
        assert.equal(error.exitCode, EXIT_CODE.GENERIC_FAILURE);
        assert.match(error.message, /no issue writes were confirmed/);
        assert.doesNotMatch(error.message, /github_export_ambiguous/);
        assert.notEqual(error.code, "github_export_ambiguous");
        assert.notEqual(error.context?.code, "github_export_ambiguous");
        assert.deepEqual(error.context?.details?.creates ?? [], []);
        return true;
      });
    assert.deepEqual(server.requests.map(req => req.method), ["POST"]);
    assert.equal(readExportBinding(root, repo, id), undefined);
    const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
    const receipt = await applyExportPlan(plan, repo, undefined, async () => new Response("{}", { status: 422 }));
    assert.deepEqual([receipt.created, receipt.updated, receipt.failed], [0, 0, 1]);
    assert.deepEqual(receipt.creates, []);
    assert.match(receipt.failures[0]!.error, /HTTP 422/);
  });
}));

test("an empty export and an all-already-bound replay both succeed without writes", async () => tracker(async (root, id) => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  assert.match(readme, /An empty plan and an all-`already_bound` replay both exit successfully/);
  const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  await createExportIssue(root, repo, id, async () => ({ number: 17 }));
  const rejectSend = async () => assert.fail("Unexpected export request");
  const empty = await applyExportPlan([], repo, undefined, rejectSend);
  const replay = await applyExportPlan(plan, repo, undefined, rejectSend);
  assert.deepEqual(replay.creates?.map(row => row.outcome), ["already_bound"]);
  for (const [entries, result] of [[[], empty], [plan, replay]] as const) {
    assert.deepEqual([result.created, result.updated, result.failed], [0, 0, 0]);
    assert.equal(applyOutcomeError([...entries], result, repo), undefined);
  }
}));

test("the ownership inventory routes status PATCH and tracked export separately", () => {
  const ledger = readFileSync(join(import.meta.dirname, "..", "docs", "identity-ownership-inventory.md"), "utf8");
  const rows = ledger.split("\n");
  const guard = rows.find(line => line.startsWith("| `index.ts` / `assertCurrentUpstreamTarget` |"))!;
  const sync = rows.find(line => line.startsWith("| `index.ts` / `runSync` |"))!;
  assert.match(guard, /before a status PATCH/);
  assert.match(sync, /through the fresh upstream read and status PATCH/);
  assert.doesNotMatch(guard + sync, /POST|export/);
  const exportRow = ledger.split("\n").find(line => line.startsWith("| `index.ts` / `applyTrackedExportEntry` |"))!;
  assert.match(exportRow, /confirmed bindings.*POST or PATCH/);
  const importRow = ledger.split("\n").find(line => line.startsWith("| `index.ts` / `withCurrentImportBindings` |"))!;
  assert.match(importRow, /confirmed export binding/);
  assert.match(importRow, /Pending reservations \(number: null\).*cannot select or claim an import target/);
});

test("two prebuilt native plans fence one POST and bind its returned issue across retries", async () => tracker(async (root, id) => {
  const plan = () => buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  const first = plan(), second = plan();
  let posts = 0;
  const send = async (method: string) => { assert.equal(method, "POST"); posts++; return new Response('{"number":17}'); };
  const results = await Promise.all([applyExportPlan(first, repo, undefined, send), applyExportPlan(second, repo, undefined, send)]);
  assert.equal(posts, 1);
  assert.deepEqual(results.flatMap(result => result.creates!).map(row => row.outcome).sort(), ["already_bound", "created"]);
  for (const result of results) assert.equal(result.creates![0]!.url, "https://github.com/fixture/repo/issues/17");
  assert.deepEqual(readExportBinding(root, "Fixture/Repo", id), { repo, id, number: 17 });
  assert.equal(plan()[0]!.action, "update");
  const stale = await applyExportPlan(JSON.parse(JSON.stringify(second)), repo, undefined, send);
  assert.equal(stale.creates![0]!.number, 17);
  assert.equal(posts, 1);
  await assert.rejects(() => applyExportPlan(first, "other/repo", undefined, send), /planned owner\/repo/);
  await assert.rejects(() => applyExportPlan(JSON.parse(JSON.stringify(first)), "other/repo", undefined, send), /different repository/);
  assert.throws(() => buildExportPlan([{ id, github_repo: repo, github_number: 18 }], repo, undefined, undefined, { pmRoot: root }), { code: "github_import_owner_conflict" });
  assert.throws(() => buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root, corpus: [{ id }, { id: "peer", github_repo: repo, github_number: 17 }] }), { code: "github_import_owner_conflict" });
}));

for (const fault of ["drop", "503", "redirect", "malformed"] as const) test(`ambiguous ${fault} never resends an issue POST`, async () => tracker(async (root, id) => {
  await withMockGithub((req, res) => {
    if (req.method === "PATCH") jsonResponse(res, 200, { number: 72 });
    else if (fault === "drop") res.destroy();
    else if (fault === "redirect") jsonResponse(res, 307, {}, { location: "/redirected" });
    else if (fault === "503") jsonResponse(res, 503, {}, { "retry-after": "0" });
    else jsonResponse(res, 201, { number: 0 });
  }, async server => {
    const h = await harness;
    const options = { repo, ids: id };
    const apply = () => h.runExporter({ exporter: "github", pmRoot: root, global: { json: true }, options: { ...options, apply: true } });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(apply, { code: "github_export_ambiguous" });
      assert.equal(server.requests.length, 1);
    }
    const preview = (await h.runExporter({ exporter: "github", pmRoot: root, options, global: { json: true } })).result;
    assert.equal((preview as { would_reconcile: number }).would_reconcile, 1);
    assert.equal((preview as { would_create: number }).would_create, 0);
    assert.equal(readExportBinding(root, repo, id)?.number, null);
    if (fault === "drop") {
      const held = await captureStderr(() => h.runExporter({ exporter: "github", pmRoot: root, global: { json: false }, options: { ...options, format: "md" } }));
      assert.match(held.stderr.join("\n"), /\[reconcile\]/);
      assert.match(held.stderr.join("\n"), /1 item\(s\) need delivery reconciliation/);
      await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update",
        mutate(document) { document.metadata.github_url = "https://github.com/fixture/repo/issues/72"; return { changedFields: ["github_url"] }; } });
      assert.equal(((await apply()).result as ExportApplyResult).updated, 1);
      assert.deepEqual(server.requests.map(req => req.method + " " + req.url), ["POST /repos/fixture/repo/issues", "PATCH /repos/fixture/repo/issues/72"]);
    }
  });
}));

test("anonymous corpus rows do not reserve issues and the pre-write callback can stop delivery", async () => tracker(async (root, id) => {
  const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root, corpus: [{}, { id }] });
  assert.equal(plan[0]?.action, "create");
  const seen: string[] = [];
  const send = async () => { seen.push("post"); return { number: 63 }; };
  await assert.rejects(() => applyExportPlan(plan, repo, undefined, send, entry => {
    assert.equal(entry.id, id);
    seen.push("refused");
    throw new Error("caller refused");
  }), /caller refused/);
  assert.equal(readExportBinding(root, repo, id), undefined);
  const applied = await applyExportPlan(plan, repo, undefined, send, () => { seen.push("allowed"); });
  assert.deepEqual(seen, ["refused", "allowed", "post"]);
  assert.equal(applied.creates?.[0]?.number, 63);
}));

test("a stale binding is still public when the other item is refused", async () => tracker(async (root, firstId) => {
  const second = await create({ title: "Second item", type: "Task" }, { pmRoot: root, noExtensions: true });
  let bound = "";
  await withMockGithub(async (_req, response, body) => {
    bound = JSON.parse(body).title === "Second item" ? firstId : second.item.id;
    await createExportIssue(root, repo, bound, async () => ({ number: 71 }));
    jsonResponse(response, 422, {});
  }, async server => {
    const h = await harness;
    await assert.rejects(() => h.runExporter({ exporter: "github", pmRoot: root, options: { repo, apply: true } }), (error: Error & { code?: string; context?: { details?: unknown } }) => {
      assert.equal(error.code, "github_export_failed");
      assert.match(error.message, /1 of 2 item\(s\) failed/);
      assert.deepEqual(error.context?.details, { repo, creates: [{ id: bound, outcome: "already_bound", number: 71, url: "https://github.com/fixture/repo/issues/71" }] });
      return true;
    });
    assert.equal(server.requests.length, 1);
  });
}));

/** Exercise an ordinary SDK mutation with the exact item lock and no extension guards. */
async function relink(root: string, id: string, number: number): Promise<void> {
  await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update",
    mutate(document) {
      document.metadata.github_url = `https://github.com/${repo}/issues/${number}`;
      return { changedFields: ["github_url"] };
    },
  });
}

test("native identity stays fenced through REST create, export PATCH and status PATCH", async () => tracker(async (root, id) => {
  await withEnv({ PM_LOCK_WAIT_MS: "0" }, async () => {
    const attempts: unknown[] = [];
    const methods: string[] = [];
    const send = async (method: string) => {
      methods.push(method);
      attempts.push(await relink(root, id, 92).then(() => "relinked", error => error.code));
      return { number: 91 };
    };
    const plan = () => buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
    const created = await applyExportPlan(plan(), repo, undefined, send);
    assert.deepEqual(attempts, ["lock_conflict"], "ordinary SDK relink reached the item during POST");
    assert.equal(created.creates?.[0]?.number, 91);
    const updated = await applyExportPlan(plan(), repo, undefined, send);
    assert.equal(updated.updated, 1);
    assert.deepEqual(attempts, ["lock_conflict", "lock_conflict"], "ordinary SDK relink reached the item during export PATCH");
    assert.deepEqual(methods, ["POST", "PATCH"]);

    await relink(root, id, 91);
    await withMockGithub(async (req, res) => {
      if (req.method === "PATCH") await send("status PATCH");
      jsonResponse(res, 200, { number: 91, state: "closed" });
    }, async server => {
      const h = await harness;
      await h.runCommand({ command: "github sync", pmRoot: root, global: { json: true }, options: { repo, ids: id } });
      assert.deepEqual(server.requests.map(req => req.method), ["GET", "GET", "PATCH"]);
    });
    assert.deepEqual(attempts, ["lock_conflict", "lock_conflict", "lock_conflict"], "ordinary SDK relink reached the item during status PATCH");
    await relink(root, id, 91);
  });
}));

test("status sync skips a contended item and patches its free peer", async () => tracker(async (root, id) => {
  const peer = (await create({ title: "Free peer", type: "Task" }, { pmRoot: root, noExtensions: true })).item;
  await relink(root, id, 85);
  await relink(root, peer.id, 86);
  const peerPath = `/repos/${repo}/issues/86`;
  await withEnv({ PM_LOCK_WAIT_MS: "0" }, async () => {
    const held = await acquireLockLease(root, id, 60, "fixture", false, false, 0);
    try {
      await withMockGithub((_req, res) => jsonResponse(res, 200, { state: "closed" }), async server => {
        const result = await (await harness).runCommand({ command: "github sync", pmRoot: root, options: { repo }, global: { json: true } });
        assert.deepEqual(result.result, { planned: 2, skipped: 1, synced: 1 });
        assert.equal(server.requests.filter(req => req.method === "GET" && req.url === peerPath).length, 2);
        assert.equal(server.requests.filter(req => req.method === "GET" && req.url === `/repos/${repo}/issues/85`).length, 1);
        assert.deepEqual(server.requests.filter(req => req.method === "PATCH").map(req => req.url), [peerPath]);
      });
    } finally { await held.release(); }
  });
}));

for (const upstream of ["open", "closed"] as const) test(`status sync reads the upstream state under the item lease (upstream=${upstream})`, async () => tracker(async (root, id) => {
  await relink(root, id, 87);
  await withEnv({ PM_LOCK_WAIT_MS: "0" }, async () => {
    const attempts: unknown[] = [];
    /** Model a competing writer changing local and upstream state between reads. */
    const mutateUpstream = async () => {
      try {
        const lease = await acquireLockLease(root, id, 60, "fixture", false, false, 0);
        await lease.release();
        await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update",
          mutate(document) { document.metadata.status = "closed"; return { changedFields: ["status"] }; },
        });
        attempts.push("acquired");
        return upstream === "closed" ? "open" : "closed";
      } catch (error) {
        attempts.push((error as { code?: string }).code);
        return upstream;
      }
    };
    await withMockGithub(async (req, res) => {
      const state = req.method === "GET" ? await mutateUpstream() : "closed";
      jsonResponse(res, 200, { state });
    }, async server => {
      const result = await (await harness).runCommand({ command: "github sync", pmRoot: root, options: { repo }, global: { json: true } });
      assert.deepEqual(server.requests.filter(req => req.method === "PATCH").map(req => JSON.parse(req.body)),
        upstream === "open" ? [{ state: "closed" }] : []);
      assert.deepEqual(result.result, { planned: 1, synced: upstream === "open" ? 1 : 0, skipped: upstream === "closed" ? 1 : 0 });
      assert.deepEqual(attempts, ["acquired", "lock_conflict"]);
    });
    await withMockGithub((_req, res) => jsonResponse(res, 200, { state: upstream }), async server => {
      const preview = await (await harness).runCommand({ command: "github sync", pmRoot: root, options: { repo, "dry-run": true }, global: { json: true } });
      assert.deepEqual(preview.result, { dryRun: true, planned: 1, wouldSync: upstream === "open" ? 1 : 0, skipped: upstream === "closed" ? 1 : 0 });
      assert.deepEqual(server.requests.map(req => req.method), ["GET"]);
    });
  });
}));

test("status sync skips a failed fresh upstream read", async () => tracker(async (root, id) => {
  await relink(root, id, 87);
  let reads = 0;
  await withMockGithub((_req, res) => {
    reads++;
    jsonResponse(res, reads === 1 ? 200 : 404, { state: "closed" });
  }, async server => {
    const result = await (await harness).runCommand({ command: "github sync", pmRoot: root, options: { repo }, global: { json: true } });
    assert.deepEqual(result.result, { planned: 1, synced: 0, skipped: 1 });
    assert.deepEqual(server.requests.map(req => req.method), ["GET", "GET"]);
  });
}));

test("status sync still propagates an ownership conflict after the initial GET", async () => tracker(async (root, id) => {
  await relink(root, id, 87);
  await withMockGithub(async (_req, res) => { await relink(root, id, 88); jsonResponse(res, 200, { state: "closed" }); }, async server => {
    await assert.rejects(() => harness.then(h => h.runCommand({ command: "github sync", pmRoot: root, options: { repo }, global: { json: true } })),
      { code: "github_import_owner_conflict" });
    assert.deepEqual(server.requests.map(req => req.method), ["GET"]);
  });
}));

for (const cause of ["ownership", "callback", "typed callback", "typed callback with details"] as const) test(`a later ${cause} refusal carries the confirmed create receipt for the earlier item`, async () => tracker(async (root, firstId) => {
  const second = (await create({ title: "Second", type: "Task" }, { pmRoot: root, noExtensions: true })).item;
  const third = (await create({ title: "Third", type: "Task" }, { pmRoot: root, noExtensions: true })).item;
  const plan = buildExportPlan([{ id: firstId }, second, third], repo, undefined, undefined, { pmRoot: root });
  const file = exportBindingFile(root, repo, firstId);
  const sends: string[] = [];
  await assert.rejects(() => applyExportPlan(plan, repo, undefined, async (method, url) => {
    sends.push(method + " " + url);
    rmSync(file);
    mkdirSync(file);
    return { number: 81 };
  }, async entry => {
    if (entry.id !== second.id) return;
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify({ repo, id: firstId, number: null }));
    if (cause === "callback") throw new Error("callback refused");
    if (cause === "typed callback") throw createPmCliExpectedError("callback refused", { exitCode: 2, context: { code: "fixture_refused" } });
    if (cause === "typed callback with details") throw createPmCliExpectedError("callback refused", { exitCode: 2,
      context: { code: "fixture_refused", details: { id: second.id, required: ["title"] } } });
    await relink(root, second.id, 82);
  }), (error: Error & { code?: string; exitCode?: number; context?: { details?: unknown } }) => {
    assert.equal(error.code, cause === "ownership" ? "github_import_owner_conflict" : cause === "callback" ? "github_export_interrupted" : "fixture_refused");
    assert.equal(error.exitCode, cause === "callback" ? 1 : 2);
    assert.deepEqual(error.context?.details, { repo, ...(cause === "typed callback with details" ? { original_details: { id: second.id, required: ["title"] } } : {}), creates: [
      { id: firstId, outcome: "binding_failed", number: 81, url: `https://github.com/${repo}/issues/81` },
    ] });
    return true;
  });
  assert.deepEqual(sends.map(call => call.split(" ")[0]), ["POST"]);
  assert.equal(readExportBinding(root, repo, second.id), undefined);
  assert.equal(readExportBinding(root, repo, third.id), undefined);
}));

/** Expose a transport checkpoint that the test can release explicitly. */
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Observe transport startup or report the owner's earlier failure or completion. */
async function waitForSend(started: Promise<void>, owner: Promise<unknown>): Promise<void> {
  await Promise.race([started, owner.then(() => { throw new Error("reservation owner completed before send"); })]);
}

test("the reservation start barrier reports early failure and early completion", async () => tracker(async (root, id) => {
  await createExportIssue(root, repo, id, async () => ({ number: 31 }));
  for (const [record, refusal] of [[{ repo, id, number: 31 }, /owner completed before send/], [{}, /Invalid GitHub export binding/]] as const) {
    writeFileSync(exportBindingFile(root, repo, id), JSON.stringify(record));
    const owner = createExportIssue(root, repo, id, async () => assert.fail());
    // Release the test checkpoint one event-loop turn after settlement, so a broken barrier fails promptly.
    const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve); });
    await assert.rejects(() => waitForSend(owner.then(nextTurn, nextTurn), owner), refusal);
  }
}));

test("exclusive reservation is visible before the first transport completes", async () => tracker(async (root, id) => {
  const started = signal(), resume = signal();
  let posts = 0;
  const send = async () => { posts++; started.resolve(); await resume.promise; return { number: 31 }; };
  const owner = createExportIssue(root, repo, id, send);
  try {
    await waitForSend(started.promise, owner);
    assert.equal(readExportBinding(root, repo, id)?.number, null);
    const concurrent = await createExportIssue(root, repo, id, async () => { posts++; return { number: 32 }; });
    assert.equal(concurrent.outcome, "ambiguous");
    assert.equal(posts, 1);
  } finally { resume.resolve(); await owner; }
  assert.equal(readExportBinding(root, repo, id)?.number, 31);
}));

// Node can rebind the filesystem's named ESM imports at the exact publication boundary.
const builtinRebindTest = process.versions.bun ? test.skip : test;
builtinRebindTest("reserving an export flushes a pre-existing directory and its parent before POST",
  { skip: process.platform === "win32" }, async () => tracker(async (root, id) => {
    const directory = join(root, "github-exports");
    mkdirSync(directory);
    const open = fs.promises.open;
    const flushed: string[] = [];
    fs.promises.open = async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      if (target === directory || target === root) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); flushed.push(target); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      let beforePost: string[] | undefined;
      const receipt = await createExportIssue(root, repo, id, async () => {
        beforePost = [...flushed];
        return { number: 12 };
      });
      assert.deepEqual(beforePost, [directory, root]);
      assert.equal(receipt.outcome, "created");
    } finally { Object.assign(fs.promises, { open }); syncBuiltinESMExports(); }
  }));

for (const successor of [false, true]) builtinRebindTest(`a parent flush failure never dispatches POST (successor=${successor})`,
  { skip: process.platform === "win32" }, async () => tracker(async (root, id) => {
    const file = exportBindingFile(root, repo, id);
    const fault = Object.assign(new Error("Parent directory flush failed"), { code: "EIO" });
    const peer = JSON.stringify({ repo, id, number: null, proof: "different attempt" });
    const open = fs.promises.open;
    let injected = false;
    let posts = 0;
    const send = async () => { posts++; return { number: 12 }; };
    fs.promises.open = async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      if (target === root && !injected) handle.sync = async () => {
        injected = true;
        assert.equal(readExportBinding(root, repo, id)?.number, null, "reservation published before parent flush");
        if (successor) {
          rmSync(file);
          writeFileSync(file, peer, { flag: "wx" });
        }
        throw fault;
      };
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(createExportIssue(root, repo, id, send), error => error === fault);
      assert.equal(posts, 0);
      if (successor) {
        assert.equal(readFileSync(file, "utf8"), peer);
        assert.equal((await createExportIssue(root, repo, id, send)).outcome, "ambiguous");
        assert.equal(posts, 0);
      } else {
        assert.equal(readExportBinding(root, repo, id), undefined);
        assert.equal((await createExportIssue(root, repo, id, send)).outcome, "created");
        assert.equal((await createExportIssue(root, repo, id, send)).outcome, "already_bound");
        assert.equal(posts, 1);
      }
    } finally { Object.assign(fs.promises, { open }); syncBuiltinESMExports(); }
  }));

builtinRebindTest("editing a create plan during reservation cannot dispatch a PATCH", async () => tracker(async (root, id) => {
  const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  const file = exportBindingFile(root, repo, id);
  const link = fs.promises.link;
  const requests: string[] = [];
  fs.promises.link = async (source, target) => {
    await link(source, target);
    if (target === file) Object.assign(plan[0]!, { action: "update", number: 92 });
  };
  syncBuiltinESMExports();
  try {
    const result = await applyExportPlan(plan, repo, undefined, async (method, url) => {
      requests.push(`${method} ${new URL(url).pathname}`);
      return { number: 93 };
    });
    assert.equal(plan[0]!.action, "update");
    assert.deepEqual(requests, [`POST /repos/${repo}/issues`]);
    assert.equal(result.created, 1);
    assert.equal(readExportBinding(root, repo, id)?.number, 93);
  } finally { Object.assign(fs.promises, { link }); syncBuiltinESMExports(); }
}));

test("an HTTP refusal survives failure to remove its reservation", async () => tracker(async (root, id) => {
  const refusal = githubHttpRefusal(422, "POST", "/issues", "fixture");
  const file = exportBindingFile(root, repo, id);
  await assert.rejects(() => createExportIssue(root, repo, id, async () => {
    rmSync(file);
    mkdirSync(file);
    throw refusal;
  }), { code: refusal.code, exitCode: refusal.exitCode, cause: refusal,
    message: /HTTP 422.*Could not remove the GitHub export reservation/ });
}));

builtinRebindTest("an HTTP refusal survives failure to flush reservation removal",
  { skip: process.platform === "win32" }, async () => tracker(async (root, id) => {
    const refusal = githubHttpRefusal(422, "POST", "/issues", "fixture");
    const directory = join(root, "github-exports");
    const open = fs.promises.open;
    try {
      await assert.rejects(() => createExportIssue(root, repo, id, async () => {
        fs.promises.open = async (target, flags, mode) => {
          if (target === directory) throw new Error("Directory flush failed");
          return open(target, flags, mode);
        };
        syncBuiltinESMExports();
        throw refusal;
      }), { code: refusal.code, exitCode: refusal.exitCode, cause: refusal,
        message: /HTTP 422.*Could not flush removal of the GitHub export reservation/ });
      assert.equal(readExportBinding(root, repo, id), undefined);
    } finally { Object.assign(fs.promises, { open }); syncBuiltinESMExports(); }
  }));

test("only a definitive refusal releases a create reservation", async () => tracker(async (root, id) => {
  const file = exportBindingFile(root, repo, id);
  await assert.rejects(() => createExportIssue(root, repo, id, async () => new Response('{"number":1}', { status: 404 })), { code: "github_api_http_404" });
  for (const body of [null, "invalid", Object.create({ number: 8 }) as object]) {
    assert.equal((await createExportIssue(root, repo, id, async () => body)).outcome, "ambiguous");
    rmSync(file);
  }
  const refuse = (status: number) => createExportIssue(root, repo, id, async () => { throw githubHttpRefusal(status, "POST", "/issues", "fixture"); });
  await assert.rejects(() => refuse(422), { code: "github_api_http_422" });
  assert.equal(readExportBinding(root, repo, id), undefined);
  assert.equal((await refuse(408)).outcome, "ambiguous");
  let retrySends = 0;
  assert.equal((await createExportIssue(root, repo, id, async () => { retrySends++; })).outcome, "ambiguous");
  assert.equal(retrySends, 0, "a pending reservation must hold the transport");
  for (const invalid of [null, { repo: "other/repo", id, number: 1 }, { repo, id: "other", number: 1 }, { repo, id, number: -1 }]) {
    writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => readExportBinding(root, repo, id), /Invalid GitHub export binding/);
  }
  writeFileSync(file, JSON.stringify({ repo, id, number: 19 }));
  assert.equal((await createExportIssue(root, repo, id, async () => assert.fail())).number, 19);
  rmSync(file); mkdirSync(file);
  assert.throws(() => readExportBinding(root, repo, id));
}));

test("detached, unscoped and obsolete plans respect the selected native tracker", async () => tracker(async (root, id) => {
  const draft = buildExportPlan([{ id }], undefined);
  const invalid = async () => assert.fail("Unexpected transport");
  for (const name of ["a/b/c", "a/.."]) await assert.rejects(() => applyExportPlan(draft, name, undefined, invalid), /owner\/repo/);
  await withEnv({ PM_GITHUB_API_BASE: "invalid" }, async () => {
    const invalidBase = await applyExportPlan(draft, repo, undefined, invalid);
    assert.match(invalidBase.failures[0]!.error, /valid absolute URL/);
    assert.equal(readExportBinding(root, repo, id), undefined);
  });
  const success = await applyExportPlan(draft, repo, undefined, async () => ({ status: 201, body: '{"number":21}' }));
  assert.equal(success.created, 1);
  const priorUpdate = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  const record = exportBindingFile(root, repo, id);
  rmSync(record);
  await assert.rejects(() => applyExportPlan(priorUpdate, repo, undefined, invalid), { code: "github_import_owner_conflict" });
  const raw = [{ ...draft[0]!, action: "update" as const }];
  await assert.rejects(() => applyExportPlan(raw, repo, undefined, invalid), /export action changed/);
  for (const id of [undefined, "fixture-missing", "forged/item", "forged\\item", "forged\0item"]) {
    const missing = [{ ...draft[0]!, id }];
    await assert.rejects(() => applyExportPlan(missing, repo, undefined, invalid, undefined, root), { code: "github_import_owner_conflict" });
  }
  const reconcile = [{ ...draft[0]!, action: "reconcile" as const }];
  assert.equal((await applyExportPlan(reconcile, repo, undefined, invalid)).creates![0]!.outcome, "ambiguous");
  const detached = [{ action: "reconcile" as const, payload: draft[0]!.payload }];
  assert.match((await applyExportPlan(detached, repo, undefined, invalid)).failures[0]!.error, /original tracker/);
  await update(id, { description: "GH issue #44: https://github.com/fixture/repo/issues/44" }, { pmRoot: root, noExtensions: true });
  await assert.rejects(() => applyExportPlan(draft, repo, undefined, invalid), { code: "github_import_owner_conflict" });
  rmSync(join(root, "github-exports"), { recursive: true });
  writeFileSync(join(root, "github-exports"), "unwritable");
  await assert.rejects(() => createExportIssue(root, repo, id, invalid), /Could not read/);
  await assert.rejects(() => createExportIssue(join(root, "github-exports", "nested"), repo, id, invalid), { code: "ENOTDIR" });
}));

test("confirmed remote identity survives a failed local confirmation in the receipt", async () => tracker(async (root, id) => {
  const plan = buildExportPlan([{ id }], repo, undefined, undefined, { pmRoot: root });
  const file = exportBindingFile(root, repo, id);
  const result = await applyExportPlan(plan, repo, undefined, async () => {
    rmSync(file); mkdirSync(file); // fail atomic replacement after the provider accepted the create
    return { number: 23 };
  });
  assert.equal(result.created, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.creates, [{ id, outcome: "binding_failed", number: 23, url: "https://github.com/fixture/repo/issues/23" }]);
  let sends = 0;
  const retry = await applyExportPlan(plan, repo, undefined, async () => { sends++; });
  assert.equal(retry.failed, 1);
  assert.equal(sends, 0);
}));

test("packed npm and Bun consumers report confirmed and ambiguous delivery in JSON and TOON", { timeout: 600_000 }, async () => {
  const pkg = join(import.meta.dirname, ".."), cli = join(pkg, "node_modules/@unbrained/pm-cli/dist/cli.js");
  await withPackedFixture(mkdtempSync(join(tmpdir(), "pm-export-package-")), async ({ root, env }) => {
    const pmRoot = join(root, ".agents/pm");
    const environment = { ...env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
    // Build into a private publish directory so parallel suites cannot replace
    // the tested artifact and a stale main cannot silently satisfy pack.
    const publication = join(root, "publication");
    for (const dir of ["dist", "docs", "scripts"]) mkdirSync(join(publication, dir), { recursive: true });
    for (const file of ["package.json", "manifest.json", "README.md", "CHANGELOG.md", "LICENSE",
      "docs/discussion-capture.md", "docs/discussion-capture-example.json", "scripts/prepare-merge-driver.ts"]) {
      copyFileSync(join(pkg, file), join(publication, file));
    }
    const main = join(publication, "dist/index.js");
    const stale = 'throw new Error("stale packed entrypoint");';
    writeFileSync(main, stale);
    const build = await boundedCli("npm", ["run", "build", "--", "--outDir", join(publication, "dist")], pkg, environment);
    assert.equal(build.code, 0, build.stderr || build.stdout);
    assert.notEqual(readFileSync(main, "utf8"), stale, "replace stale dist even when the main entrypoint exists");
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot, noExtensions: true });
    writeFileSync(join(root, "package.json"), "{}");
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    symlinkSync(cli, join(root, "node_modules/.bin/pm"));
    mkdirSync(join(root, "node_modules/@unbrained"), { recursive: true });
    symlinkSync(join(pkg, "node_modules/@unbrained/pm-cli"), join(root, "node_modules/@unbrained/pm-cli"));
    const packed = await boundedCli("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], publication, environment);
    assert.equal(packed.code, 0, packed.stderr);
    const [{ filename, files }] = JSON.parse(packed.stdout) as [{ filename: string; files: Array<{ path: string }> }];
    assert.ok(files.some(file => file.path === "dist/index.js"), "build the extension before packing its main entrypoint");
    const install = await boundedCli(cli, ["--path", pmRoot, "package", "install", join(root, filename), "--project"], root, environment);
    assert.equal(install.code, 0, install.stderr);
    let number = 40;
    await withMockGithub((_req, res, body) => {
      if (JSON.parse(body).title === "Dropped") res.destroy();
      else jsonResponse(res, 201, { number: ++number });
    }, async server => {
      for (const runner of ["npm", "bun"]) for (const format of ["json", "toon"]) {
        const label = `${runner} ${format}`;
        const prefix = runner === "npm" ? ["exec", "--offline", "--", "pm"] : ["--bun", cli];
        const ids = await Promise.all(["Confirmed", "Dropped"].map(async title => (await create({ type: "Task", title }, { pmRoot, noExtensions: true })).item.id));
        const run = (selected: string[]) => boundedCli(runner, [...prefix, "--path", pmRoot, "--output-format", format, "github", "export", "--repo", repo, "--ids", selected.join(","), "--apply"], root, { ...environment, PM_GITHUB_API_BASE: server.baseUrl });
        const start = server.requests.length;
        const mixed = await run(ids);
        assert.equal(mixed.code, 0, `${label}: ${mixed.stderr}`);
        const report: ExportApplyResult = format === "json" ? JSON.parse(mixed.stdout) : decode(mixed.stdout) as unknown as ExportApplyResult;
        assert.deepEqual([report.created, report.failed], [1, 1]);
        assert.ok(Array.isArray(report.creates), "receipt must expose create outcomes");
        assert.equal(report.creates!.find(row => row.id === ids[0])?.url, `https://github.com/${repo}/issues/${number}`);
        assert.equal(report.creates!.find(row => row.id === ids[1])?.outcome, "ambiguous");
        const replay = await run([ids[1]!]);
        assert.equal(replay.code, 1, `${label}: ${replay.stderr}`);
        assert.match(replay.stderr, /github_export_ambiguous/);
        assert.match(replay.stderr, new RegExp(ids[1]!));
        const changed = await run([ids[0]!]);
        assert.equal(changed.code, 0, `${label}: ${changed.stderr}`);
        assert.deepEqual(server.requests.slice(start).map(req => req.method), ["POST", "POST", "PATCH"]);
        assert.equal(server.requests.at(-1)!.url, `/repos/${repo}/issues/${number - 1}`);
        const pair = await Promise.all(["First candidate", "Second candidate"].map(async title => (await create({ type: "Task", title }, { pmRoot, noExtensions: true })).item));
        const moved = ++number, confirmed = ++number;
        let createdId: string | undefined;
        await withMockGithub(async (_req, res, body) => {
          const title = JSON.parse(body).title;
          createdId = pair.find(item => item.title === title)?.id;
          await relink(pmRoot, pair.find(item => item.id !== createdId)!.id, moved);
          jsonResponse(res, 201, { number: confirmed });
        }, async refusal => {
          const aborted = await boundedCli(runner, [...prefix, "--path", pmRoot, "--output-format", format, "github", "export",
            "--repo", repo, "--ids", pair.map(item => item.id).join(","), "--apply"], root, { ...environment, PM_GITHUB_API_BASE: refusal.baseUrl });
          assert.equal(aborted.code, 2, `${label}: ${aborted.stderr}`);
          const expected = { repo, creates: [
            { id: createdId, outcome: "created", number: confirmed, url: `https://github.com/${repo}/issues/${confirmed}` },
          ] };
          if (format === "json") {
            const start = aborted.stderr.search(/^\{$/m);
            assert.ok(start >= 0, aborted.stderr);
            const error = JSON.parse(aborted.stderr.slice(start));
            assert.equal(error.code, "github_import_owner_conflict");
            assert.deepEqual(error.details, expected);
          } else {
            assert.match(aborted.stderr, /GitHub import target/);
            const details = aborted.stderr.split("\nDetails:\n")[1]?.split("\n\n")[0];
            assert.ok(details, aborted.stderr);
            assert.deepEqual(JSON.parse(details), expected);
          }
          assert.equal(refusal.requests.length, 1);
        });
      }
    });
  });
});

test("exact export binding lookup refuses dangling records and dangling directories", async () => tracker(async (root, id) => {
  const file = exportBindingFile(root, repo, id);
  const directory = join(root, "github-exports");
  assert.equal(readExportBinding(root, repo, id), undefined);
  mkdirSync(directory);
  assert.equal(readExportBinding(root, repo, id), undefined);
  symlinkSync(join(root, "missing-record"), file);
  assert.throws(() => readExportBinding(root, repo, id), /Could not read the GitHub export binding/);
  rmSync(file);
  renameSync(directory, join(root, "saved"));
  symlinkSync(join(root, "missing-directory"), directory, "dir");
  assert.throws(() => readExportBinding(root, repo, id), /Could not read the GitHub export binding/);
  assert.throws(() => readExportBindings(root, repo), /Could not read the GitHub export bindings/);
  rmSync(directory);
  symlinkSync(join(root, "saved"), directory, "dir");
  assert.equal(readExportBinding(root, repo, id), undefined);
}));

for (const timing of ["planning", "locked read"] as const) {
  test(`status sync refuses a competing confirmed live export binding at ${timing}`, async () => tracker(async (root, id) => {
    const peer = (await create({ title: "Native linked item", type: "Task", status: "open" }, { pmRoot: root })).item;
    await mutateItem({ pmRoot: root, id: peer.id, settings: await readSettings(root), author: "fixture", op: "update", mutate: doc => {
      doc.metadata.github_url = `https://github.com/${repo}/issues/91`;
      return { changedFields: ["github_url"] };
    } });
    const addBinding = () => {
      mkdirSync(join(root, "github-exports"), { recursive: true });
      writeFileSync(exportBindingFile(root, repo, id), JSON.stringify({ repo, id, number: 91 }));
    };
    const h = await harness;
    const run = () => h.runCommand({ command: "github sync", args: [], pmRoot: root,
      options: { repo, ids: peer.id }, global: { json: true } });
    let reads = 0;
    if (timing === "planning") addBinding();
    await withMockGithub((_req, res) => {
      if (++reads === 2 && timing === "locked read") addBinding();
      jsonResponse(res, 200, { number: 91, state: "closed" });
    }, async server => {
      await assert.rejects(run(), /claimed by/);
      assert.equal(server.requests.filter(request => request.method === "PATCH").length, 0);
      assert.equal(reads, timing === "planning" ? 0 : 2);
    });
    rmSync(exportBindingFile(root, repo, id));
    await withMockGithub((_req, res) => jsonResponse(res, 200, { number: 91, state: "closed" }), async server => {
      const completed = await run();
      assert.equal((completed.result as { synced: number }).synced, 1);
      assert.equal(server.requests.filter(request => request.method === "PATCH").length, 1);
    });
  }));
}

test("a confirmed REST issue receipt survives failure to release its native lease", async () => tracker(async (root, id) => {
  const item = (await get(id, {}, { pmRoot: root })).item;
  const settings = await readSettings(root);
  const binding = exportBindingFile(root, repo, id);
  const plan = buildExportPlan([item], repo, undefined, undefined, { pmRoot: root });
  await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
    setActiveExtensionServices({ overrides: [{ layer: "project", name: "fixture-rest-lease-release", service: "lock_acquire",
      run: async ({ payload }) => {
        const { id: lockId, owner } = payload as { id?: string; owner?: string };
        if (lockId !== id || owner === "fixture") return { handled: false };
        const lease = await acquireLockLease(root, id, settings.locks.ttl_seconds, "fixture", false, false, settings.locks.wait_ms);
        return { handled: true, result: { ...lease, release: async () => {
          await lease.release();
          throw new Error("Fixture cannot release the REST lease");
        } } };
      },
    }] });
    const first = await applyExportPlan(plan, repo, "fixture", async () => {
      renameSync(binding, binding + ".retained");
      mkdirSync(binding);
      return { number: 17 };
    });
    assert.equal(first.creates?.[0]?.outcome, "binding_failed");
    assert.equal(first.creates[0].number, 17);
    assert.match(first.creates[0].cleanupError!, /lease cleanup failed.*cannot release/);
  });
  const retained = JSON.parse(readFileSync(binding + ".retained", "utf8")) as { number: number | null };
  assert.equal(retained.number, null);
}));

test("status sync refuses a native target deleted between the preliminary read and the item check", async () => tracker(async (root, id) => {
  await relink(root, id, 87);
  await withMockGithub(async (_req, res) => {
    await deleteItem(id, { message: "Fixture deleted the stale target" }, { pmRoot: root, noExtensions: true });
    jsonResponse(res, 200, { state: "closed" });
  }, async server => {
    const h = await harness;
    await assert.rejects(() => h.runCommand({ command: "github sync", pmRoot: root, options: { repo, ids: id }, global: { json: true } }),
      { code: "github_import_owner_conflict" });
    assert.deepEqual(server.requests.map(request => request.method), ["GET"]);
  });
}));
