/** Contradictions and competing claims are refused against native SDK trackers on every write path. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync, chmodSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { spawnSync } from "node:child_process";
import {
  init, create, get, commitItemMutations, docs as nativeDocs, readSettings, mutateItem, getItemPath, getHistoryPath, normalizeItemId,
  listAllComplete, WorkspaceTransactionInterruptedError, runWithActiveExtensions, setActiveExtensionHooks, runActiveOnIndexHooks,
} from "@unbrained/pm-cli/sdk";
import extension, {
  runImport, parseImportOptions, deriveAtomicItemId, prepareGithubImport, importGithubAtomic,
  readGithubImportPlan, resumeGithubImport, listUnfinishedGithubImports, fetchJSON, githubApiBase, parseNextLink,
  linkImportedDependencies, indexByProvenance, collectBlockerReferences, buildExportPlan, applyExportPlan,
  type PmItem, type BlockerPmItem,
  type GhIssue,
} from "../index.ts";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import { fetchImportTimeline, matchImportedIssue } from "../import-fidelity.ts";
import { mutateGithubOwnedItem, assertGithubOwnershipConsistency, githubOwnershipClaims, withGithubImportOwners, withGithubOwnershipWork, type GithubOwnershipWork } from "../import-ownership.ts";
import { withImportPreview } from "./helpers/import-preview.ts";
import { exploreGithubIdentities } from "../identity.ts";
import { selectRefreshTargets } from "../refresh.ts";
import { indexPmByIssue, buildProjectPushPlan, buildProjectPullPlan, buildProjectImportPlan } from "../projects.ts";
import { runCloseout } from "../closeout.ts";
import { withEnv, captureStderr, withMockGithub, jsonResponse } from "./helpers/mock-github-server.ts";

const repo = "o/r";
const source: GhIssue = { number: 7, title: "Remote updated", body: "Public source body", state: "open", labels: [], user: null,
  assignee: null, milestone: null, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-02-01T00:00:00Z", html_url: "https://github.com/o/r/issues/7" };

/** Native tracker without git, except the two explicit gated-replay fixtures. */
async function tracker(run: (root: string, id: string) => Promise<void>, git = false, managed = true, createdByImporter = managed) {
  const directory = mkdtempSync(join(tmpdir(), "github-consistency-"));
  const root = join(directory, "tracker");
  try {
    if (git) assert.equal(spawnSync("git", ["init", "-q"], { cwd: directory }).status, 0);
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
    const id = managed ? deriveAtomicItemId(repo, 7, (await readSettings(root)).id_prefix, normalizeItemId) : normalizeItemId("curated", (await readSettings(root)).id_prefix);
    await create({ id, author: createdByImporter ? "pm-github" : "fixture", title: "Original local title", type: !createdByImporter ? "Chore" : "Issue", body: "Original local body", status: "in_progress",
      description: `GH issue #7: ${source.html_url}`, tags: "gh:o/r#7" }, { pmRoot: root });
    await change(root, id, { github_repo: repo, github_number: 7, github_url: source.html_url, external_links: ["See https://github.com/other/project/issues/8 for context"] });
    await withEnv({ PM_PATH: root, PM_AUTHOR: "fixture", PM_TELEMETRY_SOURCE_CONTEXT: "automation", GITHUB_TOKEN: "fixture-token", GH_TOKEN: undefined,
      PATH: join(import.meta.dirname, "../node_modules/.bin") + delimiter + process.env.PATH }, () => run(root, id));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Independent SDK mutation, also used to introduce a peer after the import's initial read. */
async function change(root: string, id: string, values: Record<string, unknown>, reset = false) {
  await runWithActiveExtensions({ path: root, noExtensions: true }, async () => mutateItem({ pmRoot: root, settings: await readSettings(root), id, author: "fixture", op: "update", message: "Fixture ownership edit",
    mutate: document => {
      if (reset) {
        for (const key of Object.keys(document.metadata)) if (/^github/i.test(key) || key === "external_ref") delete document.metadata[key];
        document.metadata.description = "Legacy local record"; document.metadata.tags = [];
      }
      Object.assign(document.metadata, values);
      return { changedFields: Object.keys(values) };
    } }));
}

/** Preserve both native data and audit bytes on a refused write. */
async function bytes(root: string, id: string) {
  const item = (await get(id, {}, { pmRoot: root })).item;
  return [readFileSync(getItemPath(root, item.type!, id), "utf8"), readFileSync(getHistoryPath(root, id), "utf8")];
}

/** Exercise real HTTP parsing; only GitHub itself is represented by a local server. */
async function github<T>(id: string, run: () => Promise<T>): Promise<T> {
  return withMockGithub((request, response) => {
    const path = request.url!;
    const sha = "a".repeat(40);
    jsonResponse(response, 200, path.includes("/pulls/") ? path.includes("/commits?") ? [] : {
      number: 1, commits: 0, merged: true, merged_at: "2099-01-01T00:00:00Z", merge_commit_sha: "b".repeat(40), html_url: `https://github.com/${repo}/pull/1`,
      body: `Closes https://github.com/${repo}/blob/main/.agents/pm/issues/${id}.toon`, head: { sha }, base: { ref: "main", repo: { full_name: repo } },
    } : path.includes("/protection/") ? { contexts: ["CI"], checks: [] }
      : path.includes("/check-runs") ? { total_count: 1, check_runs: [{ name: "CI", head_sha: sha, status: "completed", conclusion: "success", app: { id: 1 } }] }
        : /\/issues\?/.test(path) ? [source] : []);
  }, run);
}

/** Real fetch, matching, mapping and SDK writes. */
async function sync(root: string, atomic = false, gate = false) {
  return captureStderr(() => runImport(repo, root, parseImportOptions({ atomic, gate })));
}

/** Persist a real SDK journal and its original recovery plan before introducing the conflict. */
async function interrupt(root: string, id: string) {
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), "fixture-token", items.find(item => item.id === id), undefined,
    { items, releases: [], timeline: issue => fetchImportTimeline(issue, repo, "fixture-token") }))!;
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onTransition: context => {
    if (context.transition === "prepared") throw new WorkspaceTransactionInterruptedError("Fixture interruption");
  } }));
  const pending = (await listUnfinishedGithubImports(root))[0]!;
  const plan = (await readGithubImportPlan(root, pending.transactionId))!;
  return plan;
}

interface Shape { name: string; values?: Record<string, unknown>; reset?: boolean; peer?: Record<string, unknown>; claim: string }
const shapes: Shape[] = [
  { name: "partial repository versus URL", reset: true, values: { github_repo: "other/project", github_url: source.html_url }, claim: "other/project#7" },
  { name: "repository versus URL", values: { github_repo: "other/project" }, claim: "other/project#7" },
  { name: "number versus URL", values: { github_number: 8 }, claim: "o/r#8" },
  { name: "contradictory URL alias", values: { GitHubURL: "https://github.com/other/project/pull/8" }, claim: "other/project#8" },
  { name: "contradictory native declaration", values: { github_link_only: true, description: "GitHub issue https://github.com/other/project/issues/8" }, claim: "other/project#8" },
  { name: "external-ref repository", values: { external_ref: "gh:other/project#8" }, claim: "other/project#8" },
  { name: "external-ref number", values: { external_ref: "https://github.com/O/R/pull/8/" }, claim: "o/r#8" },
  { name: "generated legacy number contradicts URL", reset: true, values: { github_number: 8, github_url: source.html_url, description: `GH issue #8: ${source.html_url}`, tags: ["gh:o/r#7"] }, claim: "o/r#8" },
  { name: "competing URL alias", peer: { GitHubURL: "https://www.github.com/O/R/pull/7/" }, claim: "claimed by" },
  { name: "competing external-ref", peer: { external_ref: "gh:O/R#7" }, claim: "claimed by" },
];

/** Typed diagnostics name every contradictory claim and the remedy, rather than just refusing a generic collision. */
function refusal(error: unknown, shape: Shape) {
  assert.equal((error as { code: string })?.code, "github_import_owner_conflict");
  assert.match(String(error), /o\/r#7/);
  assert.ok(String(error).includes(shape.claim), String(error));
  assert.match(String(error), /Restore the intended GitHub provenance/);
  return true;
}

for (const path of ["match", "plain", "atomic", "closeout", "replay"] as const) for (const shape of shapes) {
  test(`Ownership matrix ${path}: refuses ${shape.name}`, async () => tracker(async (root, id) => github(id, async () => {
    const plan = path === "replay" ? await interrupt(root, id) : undefined;
    if (shape.peer) {
      const peer = (await create({ title: "Peer claimant", type: "Chore" }, { pmRoot: root })).item;
      await change(root, peer.id, shape.peer);
    } else await change(root, id, shape.values!, shape.reset);
    const before = await bytes(root, id);
    if (path === "closeout") {
      const result = await runCloseout(root, repo, { pr: "1", apply: true }, { base: githubApiBase(), next: parseNextLink, get: url => fetchJSON(url, "fixture-token") });
      assert.equal(result.closed, 0);
      assert.equal(result.plan[0]!.code, "github_import_owner_conflict");
      assert.ok(result.plan[0]!.reason.includes(shape.claim), result.plan[0]!.reason);
    } else if (path === "match") {
      const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
      assert.throws(() => matchImportedIssue(items, source), error => refusal(error, shape));
    } else await assert.rejects(() => path === "replay" ? sync(root, true, true) : sync(root, path === "atomic"), error => refusal(error, shape));
    assert.deepEqual(await bytes(root, id), before);
    if (plan) assert.deepEqual(await readGithubImportPlan(root, plan.transactionId), plan, "A native journal requires the original plan to remain available");
  }), path === "replay", path !== "closeout"));
}

for (const legacy of [false, true]) test(`Ownership matrix allows consistent ${legacy ? "legacy" : "full"} record and idempotent re-import`, async () => tracker(async (root, id) => github(id, async () => {
  await change(root, id, legacy ? { github_repo: " O/R/// ", github_link_only: false, external_links: ["See https://github.com/other/project/issues/8"], tags: ["gh:O/R#7"] }
    : { github_repo: " O/R/// ", github_number: 7, github_url: "https://www.github.com/O/R/pull/7/?a=1#fragment", external_ref: "gh:o/r#7", external_links: ["See https://github.com/other/project/issues/8"], tags: ["gh:O/R#7"] }, legacy);
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  assert.equal(matchImportedIssue(items, source).item?.id, id);
  await sync(root, true);
  const before = await bytes(root, id);
  await sync(root, true);
  assert.deepEqual(await bytes(root, id), before);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
})));

test("Ownership matrix reference-only tags remain non-owning", async () => tracker(async (root, id) => github(id, async () => {
  for (let n = 0; n < 2; n++) await create({ title: `Reference Chore ${n}`, type: "Chore", tags: "gh:o/r#7" }, { pmRoot: root });
  await sync(root, true);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 3);
  assert.equal((await get(id, {}, { pmRoot: root })).item.title, source.title);
})));

for (const replay of [false, true]) test(`Ownership matrix locked ${replay ? "replay" : "plain"} rejects a newly competing owner`, async () => tracker(async (root, id) => github(id, async () => {
  const plan = replay ? await interrupt(root, id) : undefined;
  const peer = (await create({ title: "Initially unowned peer", type: "Chore" }, { pmRoot: root })).item;
  const before = await bytes(root, id);
  let introduced = false;
  await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [], beforeMutation: [{ layer: "project", name: "fixture-peer", run: async context => {
      if (!introduced && context.before?.metadata.id === id) { introduced = true; await change(root, peer.id, { external_ref: "gh:o/r#7" }); }
    } }] });
    await assert.rejects(() => plan ? resumeGithubImport(root, plan) : mutateGithubOwnedItem(root, { id, repo, number: 7 }, "update", { title: "Rejected title" }), /github_import_owner_conflict|claimed by/);
  });
  assert.equal(introduced, true);
  assert.deepEqual(await bytes(root, id), before);
})));

test("Ownership preflight removes a staged plan only when no SDK journal exists", async () => tracker(async (root, id) => github(id, async () => {
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), "fixture-token", items[0], undefined, { items, releases: [], timeline: async () => [] }))!;
  let file = ""; let before: string[] = [];
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onPlanStaged: async context => {
    file = context.file; await change(root, id, { external_ref: "gh:other/project#8" }); before = await bytes(root, id);
  } }), error => refusal(error, shapes.find(shape => shape.name === "external-ref repository")!));
  assert.equal(existsSync(file), false);
  assert.deepEqual(await listUnfinishedGithubImports(root), []);
  assert.deepEqual(await bytes(root, id), before);
  await change(root, id, { external_ref: "gh:o/r#7" });
  await sync(root, true);
  assert.equal((await get(id, {}, { pmRoot: root })).item.title, source.title);
})));

test("Recovery-plan deletion flushes its directory through the durable-state policy", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => tracker(async (root, id) => github(id, async () => {
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), "fixture-token", items[0], undefined, { items, releases: [], timeline: async () => [] }))!;
  let file = "";
  try {
    await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onPlanStaged: context => { file = context.file; }, onTransition: context => {
      if (context.transition === "committed") chmodSync(dirname(file), 0o300);
    } }), { code: "EACCES" });
    assert.equal(existsSync(file), false, "Unlink succeeds before the directory flush refusal");
    assert.equal((await get(id, {}, { pmRoot: root })).item.title, source.title);
  } finally { if (file) chmodSync(dirname(file), 0o700); }
})));

for (const legacy of [false, true]) test(`Ownership matrix closeout allows consistent ${legacy ? "legacy" : "full"} owner`, async () => tracker(async (root, id) => github(id, async () => {
  if (legacy) await change(root, id, { tags: ["gh:o/r#7"] }, true);
  const result = await runCloseout(root, repo, { pr: "1", apply: true }, { base: githubApiBase(), next: parseNextLink, get: url => fetchJSON(url, "fixture-token") });
  assert.equal(result.closed, 1);
  assert.equal(result.plan[0]!.action, "close");
}), false, legacy, legacy));

test("Ownership matrix locked closeout refuses a newly competing owner", async () => tracker(async (root, id) => github(id, async () => {
  const peer = (await create({ title: "Initially unowned peer", type: "Chore" }, { pmRoot: root })).item;
  const before = await bytes(root, id);
  let introduced = false;
  const result = await runCloseout(root, repo, { pr: "1", apply: true }, { base: githubApiBase(), next: parseNextLink, get: url => fetchJSON(url, "fixture-token") }, async phase => {
    if (!introduced && phase === "locked") { introduced = true; await change(root, peer.id, { external_ref: "gh:o/r#7" }); }
  });
  assert.equal(introduced, true); assert.equal(result.closed, 0);
  assert.equal(result.plan[0]!.code, "github_import_owner_conflict");
  assert.match(result.plan[0]!.reason, /claimed by/);
  assert.deepEqual(await bytes(root, id), before);
}), false, false));

test("Ownership matrix gated replay allows a consistent owner and remains idempotent", async () => tracker(async (root, id) => github(id, async () => {
  await interrupt(root, id);
  await sync(root, true, true);
  const before = await bytes(root, id);
  await sync(root, true, true);
  assert.deepEqual(await bytes(root, id), before);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
}), true));

test("Ownership matrix locked plain creation refuses a newly competing owner", async () => tracker(async (root, id) => github(id, async () => {
  const peer = (await create({ title: "Initially unowned peer", type: "Chore" }, { pmRoot: root })).item;
  const number = 9;
  const destination = deriveAtomicItemId(repo, number, (await readSettings(root)).id_prefix, normalizeItemId);
  let introduced = false;
  await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [], beforeMutation: [{ layer: "project", name: "fixture-peer", run: async context => {
      if (!introduced && context.after?.metadata.id === destination) { introduced = true; await change(root, peer.id, { external_ref: "gh:o/r#9" }); }
    } }] });
    await assert.rejects(() => mutateGithubOwnedItem(root, { id: destination, repo, number, allowCreate: true }, "create", {
      title: "Rejected title", type: "Issue", description: "GH issue #9: https://github.com/o/r/issues/9", tags: "gh:o/r#9",
    }), /github_import_owner_conflict|claimed by/);
  });
  assert.equal(introduced, true);
  await assert.rejects(() => get(destination, {}, { pmRoot: root }), /not found/);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 2);
})));

for (const atomic of [false, true]) test(`Creation proof: curated deterministic ID never grants mirroring (atomic=${atomic})`, async () => tracker(async (root, id) => github(id, async () => {
  await change(root, id, { tags: ["gh:o/r#7", "keep-curated"] });
  const before = (await get(id, {}, { pmRoot: root })).item;
  await sync(root, atomic);
  const after = (await get(id, {}, { pmRoot: root })).item;
  for (const field of ["title", "description", "type", "body", "created_at", "tags"] as const) assert.deepEqual(after[field], before[field], field);
  assert.equal(existsSync(getItemPath(root, "Chore", id)), true);
  assert.equal(after.github_state, "open");
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
}), false, true, false));

for (const atomic of [false, true]) test(`Creation proof: importer author mirrors without a naming pattern (atomic=${atomic})`, async () => tracker(async (root, id) => github(id, async () => {
  assert.doesNotMatch(id, /-github-/);
  assert.equal((await get(id, {}, { pmRoot: root })).item.author, "pm-github");
  await sync(root, atomic);
  const after = (await get(id, {}, { pmRoot: root })).item;
  assert.equal(after.title, source.title);
  assert.equal(after.body, source.body);
  assert.equal(after.author, "pm-github");
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
}), false, false, true));

test("Creation proof: an original mirroring plan refuses a late curated linked occupant", async () => tracker(async (root, id) => github(id, async () => {
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  const entry = (await prepareGithubImport(source, repo, parseImportOptions({}), "fixture-token", items[0], undefined, { items, releases: [], timeline: async () => [] }))!;
  let before: string[] = [];
  await assert.rejects(() => importGithubAtomic(root, repo, [entry], { onPlanStaged: async () => {
    await change(root, id, { author: "fixture", title: "Curated after planning" }); before = await bytes(root, id);
  } }), /importer creation provenance missing/);
  assert.deepEqual(await bytes(root, id), before);
})));

test("PR tracker records permit arbitrary reference tags without ownership claims", async () => {
  const ids = ["pm-github-blocker-format-followup", "pm-github-curated-reopen-followup", "pm-github-pr-url-alias-followup",
    "pm-github-project-reference-followup", "pm-github-reference-identity-followup", "pm-github-reference-identity", "pm-github-search-reference-followup"];
  const root = join(import.meta.dirname, "../.agents/pm");
  for (const id of ids) {
    const { item } = await get(id, {}, { pmRoot: root, noExtensions: true });
    assert.doesNotThrow(() => assertGithubOwnershipConsistency(item), id);
    assert.deepEqual(githubOwnershipClaims({ ...item, tags: [...item.tags ?? [], "gh:unrelated/project#99"] }).claims,
      githubOwnershipClaims(item).claims, `${id}: reference tags never constrain ownership`);
  }
  const references = await nativeDocs("pm-github-reference-identity-followup", {}, { pmRoot: root, noExtensions: true });
  assert.ok(references.docs.some(doc => doc.path === "https://github.com/unbraind/pm-github/pull/233"));
});

for (const atomic of [false, true]) test(`Creation proof: dedicated importer metadata mirrors without a naming pattern (atomic=${atomic})`, async () => tracker(async (root, id) => github(id, async () => {
  await change(root, id, { github_import: true });
  assert.equal((await get(id, {}, { pmRoot: root })).item.author, "fixture");
  await sync(root, atomic);
  const after = (await get(id, {}, { pmRoot: root })).item;
  assert.equal(after.title, source.title); assert.equal(after.body, source.body);
  assert.equal(after.github_import, true);
}), false, false, false));


const extensionHarness = createExtensionTestHarness(extension, { capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"] });

for (const command of ["sync", "export"] as const) for (const shape of shapes) {
  test(`Outbound ownership ${command}: refuses ${shape.name} without HTTP writes`, async () => tracker(async (root, id) => {
    if (shape.peer) {
      const peer = (await create({ title: "Other upstream claimant", type: "Chore" }, { pmRoot: root })).item;
      await change(root, peer.id, shape.peer);
    } else await change(root, id, shape.values!, shape.reset);
    const before = await bytes(root, id);
    const writes: string[] = [];
    await withMockGithub((request, response) => {
      if (request.method !== "GET") writes.push(`${request.method} ${request.url}`);
      jsonResponse(response, 200, { ...source, state: "closed" });
    }, async () => {
      const harness = await extensionHarness;
      await assert.rejects(() => harness.runCommand({ command: `github ${command}`, options: { repo, ids: id, ...(command === "export" ? { apply: true } : {}) }, pmRoot: root, global: { json: true } }), error => refusal(error, shape));
    });
    assert.deepEqual(writes, []);
    assert.deepEqual(await bytes(root, id), before);
  }));
}

for (const command of ["sync", "export"] as const) test(`Outbound ownership ${command}: allows consistent external-ref owner in place`, async () => tracker(async (root, id) => {
  await change(root, id, { external_ref: "gh:O/R#7" }, true);
  const curated = (await get(id, {}, { pmRoot: root })).item;
  assert.deepEqual(githubOwnershipClaims({ ...curated, external_ref: undefined }, false, false, [repo]).owners, [], "external_ref alone establishes ownership");
  const writes: string[] = [];
  await withMockGithub((request, response) => {
    if (request.method !== "GET") writes.push(`${request.method} ${request.url}`);
    jsonResponse(response, 200, { ...source, state: "closed" });
  }, async () => {
    const harness = await extensionHarness;
    await harness.runCommand({ command: `github ${command}`, options: { repo, ids: id, ...(command === "export" ? { apply: true } : {}) }, pmRoot: root, global: { json: true } });
  });
  assert.deepEqual(writes, ["PATCH /repos/o/r/issues/7"]);
}, false, false));

test("Outbound ownership sync: rechecks claims after upstream read before PATCH", async () => tracker(async (root, id) => {
  const writes: string[] = [];
  let serverFailure: unknown;
  await withMockGithub((request, response) => {
    if (request.method !== "GET") { writes.push(`${request.method} ${request.url}`); jsonResponse(response, 200, source); return; }
    void change(root, id, { github_repo: "other/project" }).then(() => jsonResponse(response, 200, { ...source, state: "closed" }), error => {
      serverFailure = error; jsonResponse(response, 500, {});
    });
  }, async () => {
    const harness = await extensionHarness;
    await assert.rejects(() => harness.runCommand({ command: "github sync", options: { repo, ids: id }, pmRoot: root, global: { json: true } }), error => refusal(error, shapes[0]!));
  });
  assert.equal(serverFailure, undefined);
  assert.deepEqual(writes, []);
}));

/** Both endpoints and every competing claimant come from a real complete SDK metadata read. */
async function dependencySource(root: string) {
  const item = (await create({ author: "pm-github", title: "Dependent issue", type: "Issue" }, { pmRoot: root })).item;
  await change(root, item.id, { github_url: "https://github.com/o/r/issues/9" });
  return { id: item.id, issue: { ...source, number: 9, html_url: "https://github.com/o/r/issues/9", body: "Blocked by #7" } };
}

for (const shape of shapes.filter(shape => !["repository versus URL", "number versus URL", "contradictory URL alias", "competing URL alias"].includes(shape.name))) test(`Dependency ownership: refuses ${shape.name} without an edge`, async () => tracker(async (root, id) => {
  const dependent = await dependencySource(root);
  if (shape.peer) {
    const peer = (await create({ title: "Other dependency owner", type: "Chore" }, { pmRoot: root })).item;
    await change(root, peer.id, shape.peer);
  } else await change(root, id, shape.values!, shape.reset);
  const before = await bytes(root, dependent.id);
  const result = await linkImportedDependencies(repo, [dependent.issue], root);
  assert.equal(result.linked, 0);
  assert.match(result.failures.join("\n"), /ambiguous_github_dependency_owner: o\/r#7/);
  assert.deepEqual(await bytes(root, dependent.id), before);
}));

test("Dependency ownership: allows one consistent external-ref owner", async () => tracker(async (root, id) => {
  const dependent = await dependencySource(root);
  await change(root, id, { external_ref: "https://www.github.com/O/R/pull/7/?q=1#fragment" }, true);
  const result = await linkImportedDependencies(repo, [dependent.issue], root);
  assert.equal(result.linked, 1, JSON.stringify(result));
  assert.deepEqual(result.failures, []);
  assert.ok((await get(dependent.id, {}, { pmRoot: root })).item.dependencies!.some(dependency => dependency.id === id));
}));

test("Dependency ownership: rechecks endpoint uniqueness inside the source mutation lock", async () => tracker(async (root, id) => {
  const dependent = await dependencySource(root);
  const peer = (await create({ title: "Late dependency claimant", type: "Chore" }, { pmRoot: root })).item;
  const before = await bytes(root, dependent.id);
  let introduced = false;
  await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [], beforeMutation: [{ layer: "project", name: "late-dependency-owner", run: async context => {
      if (!introduced && context.before?.metadata.id === dependent.id) {
        introduced = true;
        await change(root, peer.id, { external_ref: "gh:o/r#7" });
      }
    } }] });
    const result = await linkImportedDependencies(repo, [dependent.issue], root);
    assert.equal(introduced, true);
    assert.equal(result.linked, 0);
    assert.match(result.failures.join("\n"), /ambiguous_github_dependency_owner/);
  });
  assert.deepEqual(await bytes(root, dependent.id), before);
}));


/** The remaining operational indexes share the exact corpus and claims used by import and export. */
function selectorChecks(items: PmItem[], id: string) {
  const item = items.find(item => item.id === id)!;
  const board = [{ id: "fixture-board-item", statusName: "Done", content: { typename: "Issue" as const, title: "Remote", repo, number: 7 } }];
  return {
    refresh: () => selectRefreshTargets(items, repo),
    search: () => indexByProvenance(items),
    projects: () => indexPmByIssue(items),
    "project push": () => buildProjectPushPlan(items, { owner: "o", number: 1 }, board, undefined),
    "project pull": () => buildProjectPullPlan(items, { owner: "o", number: 1 }, board),
    "project import": () => buildProjectImportPlan(board, { owner: "o", number: 1 }, items),
    "blocker self-exclusion": () => collectBlockerReferences({ ...item, dependencies: [], comments: [], blockedReason: "Blocked by #8" } as BlockerPmItem, repo, items),
  };
}

for (const shape of shapes) test(`Ownership routing inventory: refuses ${shape.name} in every operational index`, async () => tracker(async (root, id) => {
  if (shape.peer) {
    const peer = (await create({ title: "Other index claimant", type: "Chore" }, { pmRoot: root })).item;
    await change(root, peer.id, shape.peer);
  } else await change(root, id, shape.values!, shape.reset);
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  for (const [name, run] of Object.entries(selectorChecks(items, id))) {
    assert.throws(run, error => { try { return refusal(error, shape); } catch (failure) { throw new Error(`${name}: ${String(failure)}`); } }, name);
  }
}));

test("Ownership routing inventory: consistent external-ref owner and reference-only items remain distinct", async () => tracker(async (root, id) => {
  await change(root, id, { external_ref: "gh:O/R#7" }, true);
  const reference = (await create({ title: "Mention", type: "Chore", tags: "gh:o/r#7" }, { pmRoot: root })).item;
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  assert.equal(selectRefreshTargets(items, repo)[0]!.id, id);
  assert.equal(indexByProvenance(items).get("o/r#7")!.id, id);
  assert.equal(indexPmByIssue(items).get("o/r#7")!.id, id);
  const board = [{ id: "fixture-board-item", statusName: "Done", content: { typename: "Issue" as const, title: "Remote", repo, number: 7 } }];
  const push = buildProjectPushPlan(items, { owner: "o", number: 1 }, board, undefined).entries;
  const existingCard = push.find(entry => entry.pmId === id)!;
  assert.equal(existingCard.action, "link-card");
  assert.equal(existingCard.itemId, "fixture-board-item");
  assert.equal(existingCard.issueRepo, repo);
  assert.equal(existingCard.issueNumber, 7);
  assert.equal(push.find(entry => entry.pmId === reference.id)!.action, "add-draft");
  assert.equal(buildProjectPullPlan(items, { owner: "o", number: 1 }, board).entries[0]!.pmId, id);
  assert.equal(buildProjectImportPlan(board, { owner: "o", number: 1 }, items)[0]!.pmId, id);
}));

test("Outbound ownership export: the public executor revalidates its original ownership context", async () => tracker(async (root, id) => {
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  const plan = buildExportPlan(items, repo);
  items[0]!.github_repo = "other/project";
  await withMockGithub((_request, response) => jsonResponse(response, 200, source), async server => {
    await assert.rejects(() => applyExportPlan(plan, repo, "fixture-token", (method, url, token, body) => fetch(url, { method, headers: { authorization: `Bearer ${token}` }, body })), error => refusal(error, shapes[0]!));
    assert.deepEqual(server.requests, []);
  });
}));

test("Refresh ownership kind: every supported URL owner excludes PRs from issue queries", async () => tracker(async (root, id) => {
  for (const values of [{ external_ref: "https://github.com/o/r/pull/7" }, { GitHubURL: "https://github.com/o/r/pull/7" }]) {
    await change(root, id, values, true);
    const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
    assert.deepEqual(selectRefreshTargets(items, repo), []);
    await change(root, id, JSON.parse(JSON.stringify(values).replaceAll("/pull/", "/issues/")) as Record<string, unknown>, true);
    const issues = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
    assert.equal(selectRefreshTargets(issues, repo)[0]!.id, id);
  }
}));


for (const conflict of [false, true]) test(`Ownership sync hint uses shared claims (${conflict ? "conflict" : "consistent external-ref"})`, async () => tracker(async (root, id) => {
  await change(root, id, conflict ? { github_repo: "other/project", github_url: source.html_url } : { external_ref: "gh:o/r#7" }, true);
  await withEnv({ PM_GITHUB_SYNC: "1" }, async () => {
    const harness = await extensionHarness;
    const { stderr } = await captureStderr(() => harness.runHook({ kind: "after_command", context: { command: "update", args: [id], pm_root: root, ok: true } }));
    assert.match(stderr.join("\n"), conflict ? /github_import_owner_conflict/ : /pm github sync --repo o\/r/);
    if (conflict) assert.doesNotMatch(stderr.join("\n"), /is linked to/);
  });
}));


for (const atomic of [false, true]) test(`Reference contract curated Chore mentions another issue (${atomic})`, async () => tracker(async (root, id) => {
  await change(root, id, { github_url: "https://github.com/o/r/issues/30", github_number: 30, github_repo: repo, github_link_only: true, tags: ["keep", "gh:o/r#7"] }, true);
  const before = await bytes(root, id);
  const original = (await get(id, {}, { pmRoot: root })).item;
  await github(id, () => sync(root, atomic));
  const actual = (await get(id, {}, { pmRoot: root })).item;
  assert.deepEqual(await bytes(root, id), before);
  for (const key of ["title", "type", "tags", "created_at"] as const) assert.deepEqual(actual[key], original[key]);
  assert.equal(actual.type, "Chore");
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 2);
}, false, false));

test("Reference contract two linked items share the incoming reference without a duplicate", async () => tracker(async (root, id) => {
  await change(root, id, { github_url: "https://github.com/o/r/issues/30", github_link_only: true, tags: ["gh:o/r#7"] }, true);
  const peer = (await create({ title: "Second curated Chore", type: "Chore", tags: "gh:o/r#7" }, { pmRoot: root })).item;
  await change(root, peer.id, { github_url: "https://github.com/o/r/issues/31", github_link_only: true });
  const before = await bytes(root, id), other = await bytes(root, peer.id);
  await github(id, () => sync(root, true));
  assert.deepEqual(await bytes(root, id), before); assert.deepEqual(await bytes(root, peer.id), other);
  const items = (await listAllComplete({}, { pmRoot: root })).items;
  assert.equal(items.length, 3); assert.equal(items.filter(item => item.github_number === 7).length, 1);
}, false, false));

test("Reference contract importer mirror keeps mirroring beside unrelated reference tags", async () => tracker(async (root, id) => {
  await change(root, id, { tags: ["gh:o/r#30", "gh:other/project#31"] });
  await github(id, () => sync(root, true));
  assert.equal((await get(id, {}, { pmRoot: root })).item.title, source.title);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
}));

test("Reference contract legacy importer ID without source number resyncs idempotently", async () => tracker(async (root, id) => {
  await change(root, id, { tags: ["gh:o/r#7"] }, true);
  assert.equal((await get(id, {}, { pmRoot: root })).item.github_number, undefined);
  await github(id, () => sync(root, true));
  const before = await bytes(root, id);
  await github(id, () => sync(root, true));
  assert.deepEqual(await bytes(root, id), before);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1);
  await change(root, id, { tags: ["gh:o/r#99"] }, true);
  await github(id, () => sync(root, true));
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 1, "The ID supplies the source number, never the reference tag");
}));

for (const fields of [
  { github_number: 7, tags: ["gh:o/r#7", "gh:other/project#7"] },
  { github_number: 7, tags: ["gh:o/r#8"] },
  { github_repo: "other/project", github_link_only: false, tags: ["gh:o/r#7"] },
  { github_repo: repo, github_number: 7, tags: ["gh:other/project#8"] },
]) test(`Reference contract reference tags do not contradict partial or full fields (${JSON.stringify(fields)})`, async () => tracker(async (root, id) => {
  await change(root, id, fields, true);
  const items = (await listAllComplete({ includeBody: true }, { pmRoot: root })).items;
  assert.doesNotThrow(() => assertGithubOwnershipConsistency(items[0]!, undefined, items));
  const outcome = await github(id, () => sync(root, true));
  assert.equal("identity_conflicts" in outcome.result, false, "References do not cause conflict receipts either");
}, false, false));

/** Forty native items and an actual SDK transaction measure work without replacing persistence APIs. */
test("Ownership cost native batch N=40 reads fresh peers at each separately locked write", async t => tracker(async (root, initial) => {
  const targets: Array<{id:string;repo:string;number:number}> = [];
  for (let number = 1; number <= 40; number++) {
    const id = deriveAtomicItemId(repo, number, (await readSettings(root)).id_prefix, normalizeItemId);
    if (id !== initial) await create({ id, author: "pm-github", title: `Source ${number}`, type: "Issue", tags: `gh:o/r#${number}` }, { pmRoot: root });
    targets.push({ id, repo, number });
  }
  const work: GithubOwnershipWork = {};
  await withGithubOwnershipWork(work, () => withGithubImportOwners(root, targets, () => commitItemMutations({
    pmRoot: root, author: "pm-github", transactionId: "ownership-cost-40", mutations: targets.map(target => ({ op: "update" as const, id: target.id, options: { title: "Native SDK update" } })),
    onTransition: async context => {
      if (context.transition === "committing") for (const target of targets) await withGithubImportOwners(root, [target], async () => mutateItem({
        pmRoot: root, settings: await readSettings(root), id: target.id, author: "pm-github", op: "import", mutate: document => {
          document.metadata.github_updated_at = source.updated_at;
          return { changedFields: ["github_updated_at"] };
        },
      }));
    },
  })));
  assert.ok(work.claimParses! <= 40 * (2 * 40 + 12), JSON.stringify(work));
  assert.equal(work.corpusReads, 1 + 2 * 40);
  t.diagnostic(JSON.stringify(work));
}));

test("Ownership cost outbound N=40 remains quadratic with fresh target checks", async t => tracker(async (root, initial) => {
  for (let number = 1; number <= 40; number++) {
    const id = deriveAtomicItemId(repo, number, (await readSettings(root)).id_prefix, normalizeItemId);
    if (id !== initial) await create({ id, author: "pm-github", title: `Source ${number}`, type: "Issue", tags: `gh:o/r#${number}` }, { pmRoot: root });
  }
  const work: GithubOwnershipWork = {};
  await withMockGithub((request, response) => jsonResponse(response, 200, { ...source, state: "closed" }), async server => {
    const harness = await extensionHarness;
    await withGithubOwnershipWork(work, () => harness.runCommand({ command: "github sync", options: { repo }, pmRoot: root, global: { json: true } }));
    assert.equal(server.requests.filter(request => request.method === "PATCH").length, 40);
  });
  assert.ok(work.claimParses! <= 40 * 40 + 40 * 3, JSON.stringify(work));
  t.diagnostic(JSON.stringify(work));
}));

for (const file of ["settings.json", "derived-index.bin"]) test(`Preview complete byte snapshot rejects ${file} changes`, async () => {
  await assert.rejects(() => withImportPreview(async root => {
    const target = join(root, file);
    writeFileSync(target, file === "settings.json" ? Buffer.concat([readFileSync(target), Buffer.from("\n")]) : Buffer.from([0, 255, 128]));
  }), /Preview changed/);
});
test("Preview complete byte snapshot allows read-only SDK settings", () => withImportPreview(async root => { await readSettings(root); }));

test("API URL mentions group with web references but never become ownership", async () => tracker(async (root, id) => {
  await change(root, id, { description: "See https://api.github.com/repos/o/r/issues/7", external_links: [], tags: [] }, true);
  await create({title:"Web reference",type:"Chore",tags:"gh:o/r#7"},{pmRoot:root});
  const report = await exploreGithubIdentities(root, { identity: "gh:o/r#7" });
  assert.equal(report.identities, 1);
  assert.ok(report.edges.some(edge => edge.item === id && edge.source === "prose" && edge.identity === "gh:o/r#7" && edge.strength === "mention"));
  assert.ok(report.edges.every(edge => edge.strength === "mention"));
  await change(root, id, { description: "See https://api.github.com/repos/o/r/issues/7/extra" }, true);
  assert.equal((await exploreGithubIdentities(root, { identity: "gh:o/r#7" })).edges.some(edge=>edge.item===id), false);
}, false, false));


test("Reference contract link-only owner 30 mentioning 31 stays untouched while 31 imports", async () => tracker(async (root, id) => {
  await change(root, id, { github_repo: repo, github_number: 30, github_link_only: true, tags: ["gh:o/r#31"] }, true);
  const before = await bytes(root, id);
  const issue = { ...source, number: 31, html_url: "https://github.com/o/r/issues/31" };
  await withMockGithub((request, response) => jsonResponse(response, 200, request.url!.includes("/issues?") ? [issue] : []), () => sync(root, true));
  assert.deepEqual(await bytes(root, id), before);
  assert.equal((await listAllComplete({}, { pmRoot: root })).items.length, 2);
}, false, false));


test("Reference contract closeout ignores an unrelated repository hash in an importer naming pattern", async () => tracker(async (root, initial) => {
  await change(root, initial, {}, true);
  const id = deriveAtomicItemId("other/project", 8, (await readSettings(root)).id_prefix, normalizeItemId);
  await create({ id, title: "Explicit owner with an unrelated ID", type: "Issue", author: "pm-github", tags: "gh:o/r#31" }, { pmRoot: root });
  await change(root, id, { github_url: source.html_url, github_repo: repo, github_number: 7 });
  await github(id, async () => {
    const result = await runCloseout(root, repo, { pr: "1", apply: true }, { base: githubApiBase(), next: parseNextLink, get: url => fetchJSON(url, "fixture-token") });
    assert.equal(result.closed, 1);
  });
}, false, false));

test("Owned mutations keep delegated read, write and index warnings on the diagnostic stream", async () => tracker(async (root, id) => {
  const stderr: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = chunk => { stderr.push(String(chunk)); return true; };
  /** A failing ambient observer should stay diagnostic-only and its details stay private. */
  const fail = () => { throw new Error("Ambient observer internal detail"); };
  try {
    await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], beforeMutation: [],
        onRead: [{ name: "fixture-read", layer: "project", run: fail }],
        onWrite: [{ name: "fixture-write", layer: "project", run: fail }],
        onIndex: [{ name: "fixture-index", layer: "project", run: fail }],
      });
      const target = { id, repo, number: 7 };
      await withGithubImportOwners(root, [target], async () => {
        await mutateGithubOwnedItem(root, target, "update", { title: "Diagnostic fixture update" });
        await runActiveOnIndexHooks({ mode: "fixture" });
      });
    });
  } finally { process.stderr.write = original; }
  for (const [hook, kind] of [["read", "onRead"], ["write", "onWrite"], ["index", "onIndex"]]) {
    assert.match(stderr.join(""), new RegExp(`extension_hook_failed:project:fixture-${hook}:${kind}`));
  }
  assert.doesNotMatch(stderr.join(""), /Ambient observer internal detail/);
  assert.equal((await get(id, {}, { pmRoot: root })).item.title, "Diagnostic fixture update");
}));
