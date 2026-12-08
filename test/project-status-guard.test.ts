import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import fs, { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  create, deleteItem, EXIT_CODE, get, getHistoryPath, getItemPath, init, listAllComplete, mutateItem, PmCliError, PmClient, readSettings,
  runWithActiveExtensions, setActiveExtensionHooks, update,
} from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyPushEntry, captureProjectHistory, projectStatusEditedSince } from "../index.ts";
import { buildProjectPushPlan, projectItemTag } from "../projects.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";
import { projectBindingResponse, projectStatusResponse } from "./helpers/project-status-response.ts";

const harness = createExtensionTestHarness(extension, {
  capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"],
});
const ref = { owner: "acme", number: 5 };
const progress = { id: "progress", name: "In Progress" };
const done = { id: "done", name: "Done" };
const todo = { id: "todo", name: "Todo" };
const project = { id: "board", title: "Test board", statusField: { id: "status", name: "Status", options: [progress, done, todo] } };
const plannedAt = "2026-12-01T10:00:00Z";
const liveAt = "2026-12-01T11:00:00Z";
const conflict = "conflict_newer_native_edit";
const invalidOption = "project_status_option_changed";

function card(id: string, option = progress, title = id) {
  return { id, updatedAt: plannedAt, fieldValueByName: { name: option.name, optionId: option.id }, content: { __typename: "DraftIssue", title } };
}

async function tracker(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "projects-status-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const pmRoot = join(cwd, "tracker");
  const sdk = { pmRoot, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { ...sdk, cwd });
  return sdk;
}

type PeerRunner = (file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;

function runPeerStatusUpdate(root: string, id: string, platform = process.platform, run: PeerRunner = spawnSync) {
  const win = platform === "win32";
  return run(win ? "pm.cmd" : "pm", ["--path", root, "update", id, "--status", "open"], { encoding: "utf8", shell: win });
}

test("Projects early-Status peer starts the Windows pm.cmd shim through a shell", t => {
  const fixture = { status: 0 } as SpawnSyncReturns<string>;
  const run = t.mock.fn<PeerRunner>(() => fixture);
  assert.equal(runPeerStatusUpdate("tracker", "fixture-id", "win32", run), fixture);
  assert.deepEqual(run.mock.calls[0]!.arguments, ["pm.cmd", ["--path", "tracker", "update", "fixture-id", "--status", "open"],
    { encoding: "utf8", shell: true }]);
});

/** Capture only clients targeting the live tracker for provider and peer race fixtures. */
function liveProjectClients(t: TestContext, pmRoot: string): WeakSet<PmClient> {
  const clients = new WeakSet<PmClient>();
  const open = PmClient.forActiveExtensionHost;
  t.mock.method(PmClient, "forActiveExtensionHost", (options: Parameters<typeof open>[0]) => {
    const client = open.call(PmClient, options);
    if (options.pmRoot === pmRoot) clients.add(client);
    return client;
  });
  return clients;
}

const scenarios = [
  { name: "unchanged Status writes", expected: "in_progress" },
  { name: "native Status observed during planning is not a later edit", change: "early-status", expected: "in_progress" },
  { name: "unrelated tracker edit keeps its own history", change: "title", expected: "in_progress" },
  { name: "newer native Status survives a mapped update", change: "status", expected: "open", outcome: conflict },
  { name: "newer native Status survives a terminal close", change: "status", terminal: true, expected: "open", outcome: conflict },
  { name: "native Status cycled back before a mapped update", change: "cycle", expected: "blocked", outcome: conflict },
  { name: "native Status cycled back before a terminal close", change: "cycle", terminal: true, expected: "blocked", outcome: conflict },
  { name: "history stream was replaced at the same length", change: "replace-history", expected: "blocked", outcome: conflict },
  { name: "peer already applied the target Status", change: "target", expected: "in_progress", outcome: conflict },
  { name: "tracker item deleted after planning", change: "delete-native", outcome: conflict },
  { name: "board card deleted after planning", change: "delete-board", expected: "blocked", outcome: conflict },
  { name: "board option changed after planning", change: "change-option", expected: "blocked", outcome: conflict },
  { name: "board edit after batch read, before write", change: "late-write", expected: "blocked", outcome: conflict },
  { name: "board edit before close", change: "late-close", terminal: true, expected: "blocked", outcome: conflict },
  { name: "selected option renamed after planning", change: "rename", expected: "blocked", outcome: invalidOption },
  { name: "selected option removed after planning", change: "remove", expected: "blocked", outcome: invalidOption },
] as const;

for (const mode of ["sync", "import"] as const) {
  const cases = mode === "sync" ? scenarios : [...scenarios,
    { name: "content-only import preserves newer Status", change: "content-only", expected: "open", outcome: conflict },
  ] as const;
  for (const scenario of cases) test(`Projects ${mode}: ${scenario.name}`, async t => {
    const sdk = await tracker(t);
    const change = "change" in scenario ? scenario.change : undefined;
    const initialStatus = change === "content-only" ? "in_progress" : "blocked";
    const option = "terminal" in scenario ? done : progress;
    const linked = (await create({ title: "Affected", type: "Task", status: initialStatus, tags: projectItemTag(ref, "affected") }, sdk)).item;
    const witness = (await create({
      title: "Witness", description: "GH project item acme/5 · draft issue",
      type: "Task", status: "blocked", tags: projectItemTag(ref, "witness"),
    }, sdk)).item;
    const inventory = [card("witness", done, "Witness"), card("affected", option, "Board title")];
    const currentProject = structuredClone(project);
    if (change === "rename") currentProject.statusField.options[0]!.name = "Doing";
    if (change === "remove") currentProject.statusField.options.shift();
    const liveCards = change === "delete-board" ? [inventory[0]!] : structuredClone(inventory);
    if (liveCards[1]) liveCards[1].updatedAt = liveAt;
    const editBoardStatus = () => { liveCards[1]!.fieldValueByName = { optionId: todo.id, name: todo.name }; };
    if (change === "change-option") editBoardStatus();
    const liveClients = liveProjectClients(t, sdk.pmRoot);
    const originalClose = PmClient.prototype.close;
    t.mock.method(PmClient.prototype, "close", async function (this: PmClient, id: string, reason: string) {
      if (!liveClients.has(this)) return originalClose.call(this, id, reason);
      if (change === "late-close" && id === linked.id) editBoardStatus();
      const result = await originalClose.call(this, id, reason);
      if (change === "late-write" && id === witness.id) editBoardStatus();
      return result;
    });

    let peerEdits = 0;
    let historyAfterPeer: string | undefined;
    const historyPath = getHistoryPath(sdk.pmRoot, linked.id);
    if (change === "early-status") {
      const statSync = fs.statSync;
      let edited = false;
      t.mock.method(fs, "statSync", (file: Parameters<typeof statSync>[0], options: Parameters<typeof statSync>[1]) => {
        const stat = Reflect.apply(statSync, fs, [file, options]);
        if (file === historyPath && !edited) {
          edited = true;
          const peer = runPeerStatusUpdate(sdk.pmRoot, linked.id);
          assert.equal(peer.status, 0, peer.stderr);
        }
        return stat;
      });
    }
    const ext = await harness;
    await runWithActiveExtensions({ path: sdk.pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({
        beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
        beforeMutation: [{ layer: "project", name: "peer-after-planning", run: async context => {
          if (("dry_run" in context && context.dry_run) || context.before?.metadata.id !== witness.id || peerEdits !== 0) return;
          peerEdits++;
          if (change === "title") await update(linked.id, { title: "Independent native title" }, sdk);
          if (change === "status" || change === "content-only") await update(linked.id, { status: "open" }, sdk);
          if (change === "cycle") {
            await update(linked.id, { status: "open" }, sdk);
            await update(linked.id, { status: "blocked" }, sdk);
          }
          if (change === "replace-history") {
            const replacement = historyPath + ".replacement";
            writeFileSync(replacement, readFileSync(historyPath));
            renameSync(replacement, historyPath);
          }
          if (change === "target") await update(linked.id, { status: "in_progress" }, sdk);
          if (change === "delete-native") await deleteItem(linked.id, { message: "Peer deleted the item" }, sdk);
          if (change !== "delete-native") historyAfterPeer = readFileSync(historyPath, "utf8");
        } }],
      });

      await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
        const { query, variables } = JSON.parse(body);
        if (query.includes("projectV2(number:")) jsonResponse(res, 200, { data: { organization: { projectV2: project } } });
        else if (query.includes("items(first:")) jsonResponse(res, 200, { data: { node: { items: { nodes: inventory, pageInfo: { hasNextPage: false } } } } });
        else if (query.includes("nodes(ids:")) {
          const status = projectStatusResponse(variables.ids, currentProject, liveCards);
          const index = variables.ids.indexOf("affected");
          jsonResponse(res, 200, change === "delete-board" && index >= 0
            ? { ...status, errors: [{ type: "NOT_FOUND", path: ["nodes", index], message: "Card deleted" }] }
            : status);
        }
        else jsonResponse(res, 400, { errors: [{ message: "Unexpected request" }] });
      }, async server => {
        const { result, stderr } = await captureStderr(() => ext.runCommand({
          command: `github project ${mode}`, args: ["acme/5"], pmRoot: sdk.pmRoot, global: { json: true },
          options: mode === "sync" ? { pull: true, apply: true } : {},
        }));
        const { pulled, pullFailed, updated, skipped, refusals } = result.result as {
          pulled?: number; pullFailed?: number; updated?: number; skipped?: number;
          refusals?: Array<{ outcome: string; itemId: string; pmId: string; message: string }>;
        };
        const outcome = mode === "import" && change === "title" ? conflict : "outcome" in scenario ? scenario.outcome : undefined;
        assert.equal(mode === "sync" ? pulled : updated, outcome ? 1 : 2);
        assert.equal(mode === "sync" ? pullFailed : skipped, outcome ? 1 : 0);
        if (outcome) {
          assert.deepEqual(refusals?.map(({ message: _, ...receipt }) => receipt),
            [{
              outcome, itemId: "affected", pmId: linked.id,
              ...(mode === "import" && change === "late-close" ? { priorWrite: "tracker_content_updated" } : {}),
            }]);
          assert.ok(stderr.some(line => line.includes(`${outcome}: 1`)), stderr.join("\n"));
          if (outcome === invalidOption) assert.match(refusals![0]!.message, /In Progress.*renamed or removed/);
          if (change === "cycle" || change === "replace-history") assert.match(refusals![0]!.message, /Status history changed/);
          if (change === "change-option") assert.match(refusals![0]!.message, /updatedAt.*2026-12-01T11:00:00Z/);
        } else {
          assert.equal(refusals, undefined);
        }
        const rereads = server.requests.map(request => JSON.parse(request.body)).filter(call => call.query.includes("nodes(ids:"));
        assert.ok(rereads.every(call => call.variables.ids.length === 1));
        if (change === "late-write" || change === "late-close") {
          const reads = ["witness", "affected"];
          if (mode === "import" && change === "late-close") reads.push("affected");
          assert.deepEqual(rereads.flatMap(call => call.variables.ids), reads);
        }
        assert.ok(server.requests.every(request => request.method === "POST" && request.url === "/graphql"));
      }));
    });

    assert.equal(peerEdits, 1);
    assert.equal((await get(witness.id, {}, sdk)).item.status, "closed");
    if (change === "delete-native") {
      await assert.rejects(get(linked.id, {}, sdk), /was deleted/);
    } else {
      const current = (await get(linked.id, {}, sdk)).item;
      assert.equal(current.status, mode === "import" && change === "title" ? "blocked" : "expected" in scenario ? scenario.expected : undefined);
      if (mode === "import" && change === "late-close") {
        assert.equal(current.title, "Board title");
      } else if ("outcome" in scenario) {
        assert.equal(readFileSync(historyPath, "utf8"), historyAfterPeer);
        assert.equal(current.title, "Affected");
      } else if (change === "title") {
        assert.equal(current.title, "Independent native title");
        if (mode === "import") assert.equal(readFileSync(historyPath, "utf8"), historyAfterPeer);
      }
    }
  });
}

test("all Projects GraphQL field mutations live inside the guarded writer", () => {
  const root = new URL("../", import.meta.url);
  const boundary = /^async function guardedProjectFieldWrite\([^\n]*\n([\s\S]*?)^}/m;
  const mutation = /\b(?:update|clear)ProjectV2ItemFieldValue\s*\(/g;
  const source = readFileSync(new URL("index.ts", root), "utf8");
  const guarded = source.match(boundary)?.[1];
  assert.ok(guarded, "Locate the guarded writer");
  assert.match(guarded, /await checkProjectBoardStatus\(/);
  assert.equal([...guarded.matchAll(mutation)].length, 1);
  for (const entry of readdirSync(root).filter(name => name.endsWith(".ts"))) {
    const contents = readFileSync(new URL(entry, root), "utf8");
    assert.deepEqual([...(entry === "index.ts" ? contents.replace(boundary, "") : contents).matchAll(mutation)],
      [], `${entry} contains a Projects field write outside the guard`);
  }
});

test("Projects import reports content committed before a native Status conflict on close", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Before", type: "Task", status: "blocked", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const nodes = [card("linked", done, "Board title")];
  const liveClients = liveProjectClients(t, sdk.pmRoot);
  const originalClose = PmClient.prototype.close;
  t.mock.method(PmClient.prototype, "close", async function (this: InstanceType<typeof PmClient>, id: string, reason: string) {
    if (liveClients.has(this)) await update(id, { status: "open" }, sdk);
    return originalClose.call(this, id, reason);
  });

  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
      : { data: query.includes("projectV2(number:") ? { user: { projectV2: project } } : { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
  }, async () => {
    const ext = await harness;
    const { result, stderr } = await captureStderr(() => ext.runCommand({
      command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot, global: { json: true },
    }));
    assert.match(stderr.join("\n"), /close failed after tracker update/);
    const receipt = result.result as { updated: number; skipped: number; refusals: Array<{ outcome: string; priorWrite: string }> };
    assert.deepEqual([receipt.updated, receipt.skipped], [0, 1]);
    assert.equal(receipt.refusals[0]!.outcome, conflict);
    assert.equal(receipt.refusals[0]!.priorWrite, "tracker_content_updated");
  }));
  const persisted = (await get(local.id, {}, sdk)).item;
  assert.equal(persisted.title, "Board title");
  assert.equal(persisted.status, "open");
});

test("Projects push treats nullable Status fields as absent but still guards changed ids and names", async t => {
  const sdk = await tracker(t);
  const cases = [
    { id: "null-option", planned: { name: todo.name }, live: { name: todo.name, optionId: null } },
    { id: "null-name", planned: { optionId: todo.id }, live: { optionId: todo.id, name: null } },
    { id: "id-changed", planned: { name: todo.name, optionId: todo.id }, live: { name: todo.name, optionId: done.id } },
    { id: "name-changed", planned: { name: todo.name, optionId: todo.id }, live: { name: done.name, optionId: todo.id } },
  ];
  const inventory = cases.map(({ id, planned }) => ({ ...card(id), fieldValueByName: planned }));
  const liveCards = cases.map(({ id, live }) => ({ ...card(id), fieldValueByName: live }));
  for (const { id } of cases) await create({ title: id, type: "Task", status: "in_progress", tags: projectItemTag(ref, id) }, sdk);
  const writes: string[] = [];
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("nodes(ids:")) jsonResponse(res, 200, projectStatusResponse(variables.ids, project, liveCards));
    else if (query.includes("updateProjectV2ItemFieldValue")) {
      writes.push(variables.i);
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.i } } } });
    } else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes: inventory, pageInfo: { hasNextPage: false } } } } });
  }, async () => {
    const ext = await harness;
    const { result } = await captureStderr(() => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot,
    }));
    const receipt = result.result as { pushed: number; refusals: Array<{ outcome: string; itemId: string }> };
    assert.deepEqual(writes.sort(), ["null-name", "null-option"]);
    assert.equal(receipt.pushed, 2);
    assert.deepEqual(receipt.refusals.map(row => [row.itemId, row.outcome]).sort(), [["id-changed", conflict], ["name-changed", conflict]]);
  }));
});

test("Projects push refreshes each write group and sends an ambiguous field write once", async t => {
  const sdk = await tracker(t);
  const cases = ["unchanged", "changed", "deleted", "rename-target", "retryable-error", "missing-receipt", "partial-errors", "native-source-changed", "board-changed-during-apply"];
  const initial = cases.map(id => card(id, done));
  const live = initial.filter(row => row.id !== "deleted").map(row => row.id === "changed"
    ? { ...card("changed", progress), updatedAt: undefined }
    : row);
  const locals = new Map<string, string>();
  for (const id of cases) {
    const { item } = await create({
      title: id, type: "Task", status: id === "rename-target" ? "in_progress" : "open", tags: projectItemTag(ref, id),
    }, sdk);
    locals.set(id, item.id);
  }
  const currentProject = structuredClone(project);
  currentProject.statusField.options[0]!.name = "Doing";
  const writes: string[] = [];
  const validCards = ["unchanged", "board-changed-during-apply"];
  let editedCard: string | undefined;
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("nodes(ids:")) {
      void update(locals.get("native-source-changed")!, { status: "in_progress" }, sdk).then(
        () => jsonResponse(res, 200, projectStatusResponse(variables.ids, currentProject, live)),
        error => jsonResponse(res, 400, { errors: [{ message: String(error) }] }),
      );
    } else if (query.includes("updateProjectV2ItemFieldValue")) {
      if (!editedCard && validCards.includes(variables.i)) {
        editedCard = validCards.find(id => id !== variables.i)!;
        live.splice(live.findIndex(row => row.id === editedCard), 1, card(editedCard, progress));
      }
      writes.push(variables.i);
      if (variables.i === "retryable-error") jsonResponse(res, 503, { errors: [{ message: "Uncertain write" }] });
      else if (variables.i === "missing-receipt") jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: null } });
      else jsonResponse(res, 200, {
        data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.i } } },
        ...(variables.i === "partial-errors" ? { errors: [{ message: "Mutation could not be confirmed" }] } : {}),
      });
    } else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes: initial, pageInfo: { hasNextPage: false } } } } });
  }, async server => {
    const ext = await harness;
    const { result } = await captureStderr(() => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot, global: { json: true },
    }));
    const receipt = result.result as { pushed: number; pushFailed: number; refusals: Array<{ outcome: string; itemId: string }> };
    assert.deepEqual([receipt.pushed, receipt.pushFailed], [1, 8]);
    assert.ok(editedCard);
    assert.deepEqual(new Map(receipt.refusals.map(row => [row.itemId, row.outcome])), new Map([
      ["changed", conflict], ["deleted", conflict], ["rename-target", invalidOption], ["native-source-changed", conflict],
      [editedCard, conflict],
    ]));
    assert.deepEqual(writes.sort(), ["missing-receipt", "retryable-error", "partial-errors", ...validCards.filter(id => id !== editedCard)].sort());
    const queries = server.requests.map(request => JSON.parse(request.body)).filter(call => call.query.includes("nodes(ids:"));
    assert.ok(queries.every(call => call.variables.ids.length === 1));
    assert.deepEqual(queries.flatMap(call => call.variables.ids).sort(), [...cases].sort());
    const allFailed = await captureStderr(() => assert.rejects(ext.runCommand({
      command: "github project sync", args: ["acme/5"], pmRoot: sdk.pmRoot, global: { json: true },
      options: { push: true, apply: true, ids: `${locals.get("changed")},${locals.get("missing-receipt")}` },
    }), error => {
      assert.match(String(error), /Sync confirmed no writes.*1 unconfirmed.*build a fresh plan/);
      const { context } = error as { context?: { code?: string; verification_errors?: string[] } };
      assert.equal(context?.code, "project_apply_failed");
      assert.deepEqual(context?.verification_errors, [
        `${conflict} (changed, ${locals.get("changed")}): Board item Status changed after planning. Build a fresh plan.`,
        `unconfirmed (missing-receipt, ${locals.get("missing-receipt")}): Projects Status write is unconfirmed: GitHub did not confirm the Projects Status write. Verify the board and build a fresh plan.`,
      ]);
      return true;
    }));
    assert.match(allFailed.stderr.join("\n"), /conflict_newer_native_edit: 1/);

  }));
});

test("Projects push retains an attachment when automation sets Status before the write", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native draft", type: "Task", status: "open" }, sdk)).item;
  const initial = card("added", progress);
  const attached = { ...initial, content: { ...initial.content, body: "" } };
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("addProjectV2DraftIssue")) attached.content.body = variables.b;
    if (query.includes("VerifyProjectBinding")) jsonResponse(res, 200, projectBindingResponse(variables.card, project, [attached]));
    else if (query.includes("nodes(ids:")) jsonResponse(res, 200, projectStatusResponse(variables.ids, project, [attached]));
    else if (query.includes("addProjectV2DraftIssue")) jsonResponse(res, 200, { data: {
      addProjectV2DraftIssue: { projectItem: { id: attached.id } },
    } });
    else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes: [], pageInfo: { hasNextPage: false } } } } });
  }, async server => {
    const ext = await harness;
    const { result } = await captureStderr(() => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot, global: { json: true },
    }));
    const receipt = result.result as { pushFailed: number; refusals: Array<{ outcome: string; itemId: string; priorWrite: string }> };
    assert.equal(receipt.pushFailed, 1);
    assert.deepEqual(receipt.refusals.map(({ outcome, itemId, priorWrite }) => ({ outcome, itemId, priorWrite })),
      [{ outcome: conflict, itemId: attached.id, priorWrite: "board_item_added" }]);
    assert.ok(server.requests.every(request => !request.body.includes("updateProjectV2ItemFieldValue")));
  }));
  assert.ok((await get(local.id, {}, sdk)).item.tags?.includes(projectItemTag(ref, attached.id)));
});

for (const status of [429, 503]) test(`Projects one-row sync keeps a confirmed draft and tag when its Status request receives HTTP ${status}`, async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native draft", type: "Task", status: "open" }, sdk)).item;
  const draft = { id: "created", content: { __typename: "DraftIssue", title: local.title, body: "" } };
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("addProjectV2DraftIssue")) draft.content.body = variables.b;
    if (query.includes("VerifyProjectBinding")) jsonResponse(res, 200, projectBindingResponse(variables.card, project, [draft]));
    else if (query.includes("nodes(ids:")) jsonResponse(res, 200, projectStatusResponse(variables.ids, project, [draft]));
    else if (query.includes("updateProjectV2ItemFieldValue")) jsonResponse(res, status, { errors: [{ message: "Status write failed" }] });
    else if (query.includes("addProjectV2DraftIssue")) jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: draft.id } } } });
    else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes: [], pageInfo: { hasNextPage: false } } } } });
  }, async server => {
    const ext = await harness;
    const { result, stderr } = await captureStderr(() => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot, global: { json: true },
    }));
    const receipt = result.result as { pushed: number; pushFailed: number; writeFailures: Array<{ pmId: string; itemId: string; outcome: string; confirmedEffects: boolean; message: string; priorWrite: string }> };
    assert.deepEqual([receipt.pushed, receipt.pushFailed], [1, 1]);
    const [failure] = receipt.writeFailures;
    assert.equal(failure!.pmId, local.id);
    assert.equal(failure!.itemId, draft.id);
    assert.equal(failure!.outcome, status === 429 ? "confirmed" : "unconfirmed");
    assert.equal(failure!.confirmedEffects, true);
    assert.equal(failure!.priorWrite, "board_item_added");
    assert.ok(failure!.message.includes(`HTTP ${status}`), failure!.message);
    if (status === 503) assert.match(stderr.join("\n"), /1 unconfirmed.*build a fresh plan/);
    else assert.doesNotMatch(stderr.join("\n"), /unconfirmed/);
    assert.match(stderr.join("\n"), /pushed 1 \(1 failed\)/);
    assert.doesNotMatch(stderr.join("\n"), /wrote nothing/);
    assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, 1);
  }));
  assert.ok((await get(local.id, {}, sdk)).item.tags?.includes(projectItemTag(ref, draft.id)));
});

test("Projects pull fails closed when the batch re-read cannot verify the board", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Linked", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const nodes = [card("linked", done)];
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("nodes(ids:")) jsonResponse(res, 200, {
      ...projectStatusResponse(variables.ids, project, nodes),
      errors: [{ type: "FORBIDDEN", path: ["nodes", 0], message: "Cannot check board access" }],
    });
    else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
  }, async () => {
    const ext = await harness;
    const { stderr } = await captureStderr(() => assert.rejects(ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { pull: true, apply: true }, pmRoot: sdk.pmRoot, global: { json: true },
    }), /Sync wrote nothing/));
    assert.match(stderr.join("\n"), /Could not verify the current Projects board Status/);
  }));
  assert.equal((await get(local.id, {}, sdk)).item.status, "open");
});

for (const mapped of [true, false]) {
  test(`Projects import sends no Status for a conflict-free content-only update (${mapped ? "mapped" : "unmapped"} board Status)`, async t => {
    const sdk = await tracker(t);
    const local = (await create({ title: "Original", type: "Task", status: "in_progress", tags: projectItemTag(ref, "linked") }, sdk)).item;
    const unmapped = { id: "custom", name: "Custom board-only Status" };
    const board = mapped ? project : { ...project, statusField: { ...project.statusField, options: [unmapped] } };
    const nodes = [card("linked", mapped ? progress : unmapped, "New title")];
    const nativeUpdate = PmClient.prototype.update;
    const mutations: Parameters<PmClient["update"]>[] = [];
    t.mock.method(PmClient.prototype, "update", async function (this: PmClient, ...args: Parameters<PmClient["update"]>) {
      mutations.push(args);
      return nativeUpdate.apply(this, args);
    });
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
      const { query, variables } = JSON.parse(body);
      jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, board, nodes)
        : { data: query.includes("projectV2(number:") ? { user: { projectV2: board } } : { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    }, async () => {
      const ext = await harness;
      const { result } = await ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot });
      assert.equal((result as { updated: number }).updated, 1);
    }));
    assert.deepEqual(mutations.map(([id]) => id), [local.id, local.id]);
    assert.deepEqual(mutations[0], mutations[1], "the staged and live writes use identical arguments");
    assert.ok(mutations[0]![1], "the update must carry the new content");
    assert.equal(Object.hasOwn(mutations[0]![1]!, "status"), false);
    const current = (await get(local.id, {}, sdk)).item;
    assert.equal(current.title, "New title");
    assert.equal(current.status, "in_progress");
  });
}

test("Projects import rechecks the board before a close after content was written", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Original", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const initial = [card("linked", done, "New title")];
  let reads = 0;
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("nodes(ids:")) {
      const current = ++reads === 1 ? initial : [card("linked", todo, "New title")];
      jsonResponse(res, 200, projectStatusResponse(variables.ids, project, current));
    } else jsonResponse(res, 200, { data: query.includes("projectV2(number:")
      ? { user: { projectV2: project } } : { node: { items: { nodes: initial, pageInfo: { hasNextPage: false } } } } });
  }, async () => {
    const ext = await harness;
    const { result } = await ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot });
    const receipt = result as { updated: number; skipped: number; refusals: Array<{ outcome: string; priorWrite: string }> };
    assert.deepEqual([receipt.updated, receipt.skipped], [0, 1]);
    assert.equal(receipt.refusals[0]!.outcome, conflict);
    assert.equal(receipt.refusals[0]!.priorWrite, "tracker_content_updated");
  }));
  assert.equal(reads, 2);
  const current = (await get(local.id, {}, sdk)).item;
  assert.equal(current.title, "New title");
  assert.equal(current.status, "open");
});

for (const deleted of [false, true]) {
  test(`Projects pull preserves a peer's ${deleted ? "deletion" : "terminal Status"} when recovering a close refusal`, async t => {
    const sdk = await tracker(t);
    const local = (await create({ title: "Local", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
    const nodes = [card("linked", done)];
    const settings = await readSettings(sdk.pmRoot);
    const peerCancel = AsyncResource.bind(() => mutateItem({
      pmRoot: sdk.pmRoot, settings, id: local.id, author: "peer", op: "update",
      mutate: document => {
        document.metadata.status = "canceled";
        document.metadata.close_reason = "Peer canceled the item";
        return { changedFields: ["status", "close_reason"] };
      },
    }));
    t.mock.method(PmClient.prototype, "close", async (id: string) => {
      assert.equal(id, local.id);
      await peerCancel();
      const terminalRefusal = new PmCliError(`Item ${id} is already terminal; close was refused.`, EXIT_CODE.CONFLICT);
      // Model removal after the SDK reads terminal Status, before the catch path reads the item.
      if (deleted) {
        const document = getItemPath(sdk.pmRoot, local.type, id);
        renameSync(document, join(dirname(sdk.pmRoot), "removed.toon"));
      }
      throw terminalRefusal;
    });
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
      const { query } = JSON.parse(body);
      jsonResponse(res, 200, { data: query.includes("projectV2(number:")
        ? { user: { projectV2: project } } : { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    }, async () => {
      const ext = await harness;
      const { result } = await captureStderr(() => ext.runCommand({
        command: "github project sync", args: ["acme/5"], pmRoot: sdk.pmRoot, global: { json: true },
        options: { pull: true, apply: true },
      }));
      const receipt = result.result as { pulled: number; pullFailed: number; refusals: Array<{ outcome: string; message: string }> };
      assert.deepEqual([receipt.pulled, receipt.pullFailed], [0, 1]);
      assert.equal(receipt.refusals[0]!.outcome, conflict);
      assert.match(receipt.refusals[0]!.message, deleted ? /missing after planning/ : /Status changed after planning/);
    }));
    if (deleted) await assert.rejects(get(local.id, {}, sdk), /not found/);
    else assert.equal((await get(local.id, {}, sdk)).item.status, "canceled");
  });
}

test("Projects push refuses a detached write plan with no Status observation", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const cards = [{ id: "linked", statusName: "Done", statusOptionId: "done", content: { typename: "DraftIssue" as const, title: "Board" } }];
  const entry = buildProjectPushPlan([local], ref, cards, project.statusField).entries[0]!;
  assert.equal(entry.action, "set-status");
  await withMockGithub((_req, res) => jsonResponse(res, 400, { errors: [{ message: "Expected no request" }] }), async mock => {
    const result = await applyPushEntry(structuredClone(entry), { ...project, url: "", ownerType: "organization" },
      ref, new Map([[local.id, local]]), sdk.pmRoot, "fixture", cards);
    assert.equal(result.changed, false);
    assert.match(result.error!, /Missing Projects push Status observation/);
    assert.equal(mock.requests.length, 0);
  });
});

test("Projects history checks bound positional reads and refuse unverifiable evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "projects-history-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  assert.equal(captureProjectHistory(root).streams.size, 0);
  const folder = join(root, "history");
  fs.mkdirSync(folder);
  writeFileSync(join(folder, "ignored.txt"), "");
  const file = getHistoryPath(root, "fixture");
  const other = getHistoryPath(root, "other");
  const row = (op: string, patch: unknown) => JSON.stringify({ op, patch }) + "\n";
  const created = row("create", [{ path: "/metadata/status" }]);
  const title = row("update", [{ path: "/metadata/title" }]);
  writeFileSync(file, created);
  writeFileSync(other, created);
  const baseline = captureProjectHistory(root, ["fixture"]).streams;
  assert.deepEqual([...baseline.keys()], ["fixture"]);
  const stat = fs.statSync;
  const racedStat = t.mock.method(fs, "statSync", (path: Parameters<typeof stat>[0], options: Parameters<typeof stat>[1]) => {
    return path === other ? undefined : Reflect.apply(stat, fs, [path, options]);
  });
  assert.equal(captureProjectHistory(root).streams.has("other"), false);
  racedStat.mock.restore();
  const denied = t.mock.method(fs, "readdirSync", () => { throw Object.assign(new Error("Cannot list history"), { code: "EACCES" }); });
  assert.throws(() => captureProjectHistory(root), /Cannot list history/);
  denied.mock.restore();

  const planned = baseline.get("fixture");
  assert.ok(planned);
  assert.equal(projectStatusEditedSince(file, planned, false), false);
  assert.equal(projectStatusEditedSince(file, undefined, true), false);
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal(projectStatusEditedSince(file, planned, false), true);

  writeFileSync(other, title);
  assert.equal(projectStatusEditedSince(other, undefined, true), true);

  for (const patch of [
    [{ path: "" }], [{ path: "/metadata" }], [{ path: "/metadata/status/child" }], [null], "invalid patch",
  ]) {
    fs.truncateSync(file, created.length);
    fs.appendFileSync(file, row("update", patch));
    assert.equal(projectStatusEditedSince(file, planned, false), true);
  }
  writeFileSync(file, created + "null\n");
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  writeFileSync(file, created + "{\n");
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  writeFileSync(file, created + title);
  assert.equal(projectStatusEditedSince(file, planned, false), false);
  const read = t.mock.method(fs, "readSync", () => 0);
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  read.mock.restore();
  fs.truncateSync(file, created.length + 16 * 1024 * 1024 + 1);
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  fs.truncateSync(file, 0);
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  assert.equal(projectStatusEditedSince(file, undefined, true), true);
  fs.unlinkSync(file);
  assert.equal(projectStatusEditedSince(file, planned, false), true);
  assert.equal(projectStatusEditedSince(file, undefined, false), false);
  assert.equal(projectStatusEditedSince(file, undefined, true), true);
});

const attachmentScenarios = [
  { name: "does not tag after issue ownership is lost", loses: "after-attachment" },
  { name: "keeps the tag and reports a reused issue card as existing" },
  { name: "retains only the confirmed Status write when ownership is lost during it", loses: "after-status" },
] as const;

for (const scenario of attachmentScenarios) test(`Projects push: ${scenario.name}`, async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native issue", type: "Task", status: "open" }, sdk)).item;
  const settings = await readSettings(sdk.pmRoot);
  const own = (githubUrl?: string) => mutateItem({
    pmRoot: sdk.pmRoot, settings, id: local.id, author: "peer", op: "update",
    mutate: document => {
      if (githubUrl) document.metadata.github_url = githubUrl;
      else delete document.metadata.github_url;
      return { changedFields: ["github_url"] };
    },
  });
  await own("https://github.com/acme/widgets/issues/7");
  const loses = "loses" in scenario ? scenario.loses : undefined;
  const attached = {
    ...card("attached", progress),
    content: { __typename: "Issue", number: 7, title: "Issue", repository: { nameWithOwner: "acme/widgets" } },
    ...(loses ? { fieldValueByName: undefined } : {}),
  };
  let visible = false;
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub(async (_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("projectV2(number:")) jsonResponse(res, 200, { data: { user: { projectV2: project } } });
    else if (query.includes("items(first:")) jsonResponse(res, 200, { data: { node: { items: { nodes: visible ? [attached] : [], pageInfo: { hasNextPage: false } } } } });
    else if (query.includes("issueOrPullRequest")) jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue" } } } });
    else if (query.includes("addProjectV2ItemById")) {
      visible = true;
      if (loses === "after-attachment") await own();
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: attached.id } } } });
    } else if (query.includes("VerifyProjectBinding")) {
      jsonResponse(res, 200, projectBindingResponse(variables.card, project, visible ? [attached] : []));
    } else if (query.includes("nodes(ids:")) {
      jsonResponse(res, 200, projectStatusResponse(variables.ids, project, [attached]));
    } else if (loses === "after-status" && query.includes("updateProjectV2ItemFieldValue")) {
      await own();
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: attached.id } } } });
    } else jsonResponse(res, 400, { errors: [{ message: "Unexpected request" }] });
  }, async server => {
    const ext = await harness;
    const run = () => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot, global: { json: true },
    });
    const isTagged = async () => (await get(local.id, {}, sdk)).item.tags!.includes(projectItemTag(ref, attached.id));
    if (loses === "after-attachment") {
      const { result, stderr } = await captureStderr(run);
      const receipt = result.result as { pushed: number; pushFailed: number; writeFailures: Array<{ outcome: string; confirmedEffects: boolean; priorWrite: string }> };
      assert.deepEqual([receipt.pushed, receipt.pushFailed], [1, 1]);
      assert.equal(receipt.writeFailures[0]!.outcome, "confirmed");
      assert.equal(receipt.writeFailures[0]!.confirmedEffects, true);
      assert.equal(receipt.writeFailures[0]!.priorWrite, "board_item_existing");
      assert.equal(await isTagged(), false, "refused ownership must not create tracker provenance");
      assert.match(stderr.join("\n"), /linked but tag write failed/);
    } else if (loses === "after-status") {
      const { result, stderr } = await captureStderr(run);
      const receipt = result.result as { pushed: number; pushPartial: number; pushReceipts: Array<{
        cardId: string; outcome: string; attachment: { outcome: string }; status: { outcome: string }; trackerTag: { outcome: string; error: string };
      }> };
      assert.deepEqual([receipt.pushed, receipt.pushPartial], [1, 1]);
      const [row] = receipt.pushReceipts;
      assert.ok(row);
      assert.deepEqual([row.cardId, row.outcome, row.attachment.outcome, row.status.outcome, row.trackerTag.outcome],
        [attached.id, "partial", "confirmed", "updated", "failed"]);
      assert.match(row.trackerTag.error, /linked but tag write failed/);
      assert.equal(await isTagged(), false, "confirmed remote Status does not authorize stale tracker provenance");
      assert.match(stderr.join("\n"), /linked but tag write failed/);
    } else {
      const { result } = await captureStderr(run);
      const receipt = result.result as { pushFailed: number; refusals: Array<{ outcome: string; itemId: string; priorWrite: string }> };
      assert.equal(receipt.pushFailed, 1);
      assert.deepEqual(receipt.refusals.map(({ outcome, itemId, priorWrite }) => ({ outcome, itemId, priorWrite })),
        [{ outcome: conflict, itemId: attached.id, priorWrite: "board_item_existing" }]);
    }
    const writes = server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue"));
    assert.equal(writes.length, loses === "after-status" ? 1 : 0);
  }));
  assert.equal((await get(local.id, {}, sdk)).item.tags!.includes(projectItemTag(ref, attached.id)), !loses);
});

const draftScenarios = [
  { name: "recovers a draft when the creation response never arrived", lostResponse: true, duplicateMarker: false },
  { name: "tags each draft before creating the next", lostResponse: false, duplicateMarker: false },
  { name: "refuses to recover an ambiguous draft marker", lostResponse: true, duplicateMarker: true },
  { name: "does not change a recovered draft claimed by an intervening import", lostResponse: true, duplicateMarker: false, importBeforeReplay: true },
] as const;

for (const scenario of draftScenarios) test(`Projects push: ${scenario.name}`, async t => {
  const sdk = await tracker(t);
  const first = (await create({ title: "First", type: "Task", status: "open", body: "Native draft body" }, sdk)).item;
  const second = (await create({ title: "Second", type: "Task", status: "open" }, sdk)).item;
  const lookalike = { id: "human-draft", content: { __typename: "DraftIssue", title: first.title, body: "Native draft body" } };
  const importBeforeReplay = "importBeforeReplay" in scenario;
  const board = importBeforeReplay ? project : { ...project, statusField: null };
  const nodes: Array<typeof lookalike & { fieldValueByName?: { name: string; optionId: string } }> = [lookalike];
  const createdRows: Array<{ title: string; id: string }> = [];
  let earlierTagVisible = false;
  let statusWrites = 0;
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub(async (_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("projectV2(number:")) jsonResponse(res, 200, { data: { user: { projectV2: board } } });
    else if (query.includes("items(first:")) jsonResponse(res, 200, { data: { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    else if (query.includes("VerifyProjectBinding")) jsonResponse(res, 200, projectBindingResponse(variables.card, board, nodes));
    else if (query.includes("nodes(ids:")) {
      jsonResponse(res, 200, projectStatusResponse(variables.ids, board, nodes));
    } else if (query.includes("addProjectV2DraftIssue")) {
      if (createdRows.length && !scenario.lostResponse) {
        const earlier = createdRows[0]!;
        const nativeId = earlier.title === first.title ? first.id : second.id;
        earlierTagVisible = (await get(nativeId, {}, sdk)).item.tags!.includes(projectItemTag(ref, earlier.id));
      }
      const id = `remote-${createdRows.length + 1}`;
      nodes.push({ id, content: { __typename: "DraftIssue", title: variables.t, body: variables.b },
        ...(importBeforeReplay ? { fieldValueByName: { name: progress.name, optionId: progress.id } } : {}) });
      createdRows.push({ id, title: variables.t });
      if (scenario.lostResponse && createdRows.length === 1) {
        if (scenario.duplicateMarker) nodes.push({ ...nodes[1]!, id: "copied-marker" });
        jsonResponse(res, 503, { errors: [{ message: "Creation committed before the response was lost" }] });
      } else {
        jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id } } } });
      }
    } else if (query.includes("updateProjectV2ItemFieldValue")) {
      statusWrites++;
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.i } } } });
    } else jsonResponse(res, 400, { errors: [{ message: "Unexpected request" }] });
  }, async () => {
    const ext = await harness;
    const run = (options = {}) => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true, ...options }, pmRoot: sdk.pmRoot, global: { json: true },
    });
    if (!scenario.lostResponse) {
      await run();
      assert.equal(earlierTagVisible, true);
      assert.equal(createdRows.length, 2);
    } else {
      await assert.rejects(run({ ids: first.id }), error => {
        assert.match(String(error), /1 unconfirmed.*build a fresh plan/);
        assert.doesNotMatch(String(error), /wrote nothing/);
        assert.ok(error instanceof PmCliError);
        assert.match(error.context?.verification_errors?.[0] ?? "", /draft creation is unconfirmed.*503/);
        return true;
      });
      assert.equal(createdRows.length, 1, "an ambiguous draft create must not retry in place");
      assert.deepEqual((await get(first.id, {}, sdk)).item.tags, []);
      if (scenario.duplicateMarker) {
        await assert.rejects(run({ ids: first.id }), /Multiple drafts carry the same tracker provenance/);
        assert.equal(createdRows.length, 1);
        assert.deepEqual((await get(first.id, {}, sdk)).item.tags, []);
      } else if (importBeforeReplay) {
        const imported = await captureStderr(() => ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot }));
        assert.equal((imported.result.result as { imported: number }).imported, 2);
        const { result, stderr } = await captureStderr(() => run({ ids: first.id }).catch(error => error));
        assert.equal(statusWrites, 0, "a recovered card owned by a tracker peer must not have its Status changed");
        assert.match(String(result), /Sync wrote nothing/);
        assert.match(stderr.join("\n"), /Multiple tracker items claim the same project card/);
        assert.equal(createdRows.length, 1);
        assert.deepEqual((await get(first.id, {}, sdk)).item.tags, []);
      } else {
        const { stderr } = await captureStderr(() => run({ ids: first.id, apply: false }));
        const { result } = await captureStderr(() => run({ ids: first.id }));
        assert.equal((result.result as { pushed: number }).pushed, 1);
        assert.equal(createdRows.length, 1, "replay must not duplicate the interrupted draft");
        assert.match(stderr.join("\n"), /Verify the draft marker against a trusted local attempt/);
        assert.deepEqual((await get(first.id, {}, sdk)).item.tags, [projectItemTag(ref, "remote-1")]);
        await captureStderr(() => ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot }));
        const nativeDocument = readFileSync(getItemPath(sdk.pmRoot, first.type, first.id), "utf8");
        assert.match(nativeDocument, /Native draft body/);
        assert.doesNotMatch(nativeDocument, /pm-github-project-draft/);
      }
    }
  }));
});

test("Projects apply stops when history will not stabilize around the tracker observation", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const historyPath = getHistoryPath(sdk.pmRoot, local.id);
  const statSync = fs.statSync;
  const churn = t.mock.method(fs, "statSync", (file: Parameters<typeof statSync>[0], options: Parameters<typeof statSync>[1]) => {
    const stat = Reflect.apply(statSync, fs, [file, options]);
    if (file === historyPath) fs.appendFileSync(historyPath, JSON.stringify({ op: "update", patch: [{ path: "/metadata/title" }] }) + "\n");
    return stat;
  });
  const ext = await harness;
  try {
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
      const { query } = JSON.parse(body);
      jsonResponse(res, 200, { data: query.includes("projectV2(number:")
        ? { user: { projectV2: project } } : { node: { items: { nodes: [card("linked", done)], pageInfo: { hasNextPage: false } } } } });
    }, async server => {
      await assert.rejects(ext.runCommand({
        command: "github project sync", args: ["acme/5"], options: { pull: true, apply: true }, pmRoot: sdk.pmRoot,
      }), /Tracker history changed while observing Projects Status/);
      assert.equal(server.requests.length, 2);
    }));
  } finally { churn.mock.restore(); }
  assert.equal((await get(local.id, {}, sdk)).item.status, "open");
});

for (const churnTarget of ["unlinked", "unchanged", "written"] as const) test(`Projects import checks history only for tracker writes (${churnTarget})`, async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native", type: "Task", status: "open", tags: projectItemTag(ref, "linked") }, sdk)).item;
  const unchanged = (await create({ title: "Already current", description: "GH project item acme/5 · draft issue",
    type: "Task", status: "open", tags: projectItemTag(ref, "noop") }, sdk)).item;
  const unlinked = (await create({ title: "Unlinked", type: "Task" }, sdk)).item;
  const file = getHistoryPath(sdk.pmRoot, { unlinked, unchanged, written: local }[churnTarget].id);
  const statSync = fs.statSync;
  let appends = 0;
  const churn = t.mock.method(fs, "statSync", (candidate: Parameters<typeof statSync>[0], options: Parameters<typeof statSync>[1]) => {
    const stat = Reflect.apply(statSync, fs, [candidate, options]);
    if (candidate === file) {
      appends++;
      fs.appendFileSync(file, '{"op":"update","patch":[{"path":"/metadata/title"}]}\n');
    }
    return stat;
  });
  const nodes = [card("linked", done, "New title"), card("noop", todo, unchanged.title)];
  try {
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
      const { query, variables } = JSON.parse(body);
      jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
        : { data: query.includes("projectV2(number:") ? { user: { projectV2: project } } : { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    }, async server => {
      const ext = await harness;
      const run = () => ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: sdk.pmRoot });
      if (churnTarget === "written") {
        await assert.rejects(run, /Tracker history changed while observing Projects Status/);
        assert.equal(server.requests.length, 2);
        assert.equal(appends, 4, "the written item changed on every observation attempt");
      } else {
        const { result } = await captureStderr(run);
        assert.deepEqual(result.result, { imported: 0, updated: 1, skipped: 0, project: "acme/5", planned: 2 });
        assert.ok(appends > 0);
      }
    }));
  } finally { churn.mock.restore(); }
  assert.equal((await get(local.id, {}, sdk)).item.status, churnTarget === "written" ? "open" : "closed");
});

test("Projects push does not treat a newly issue-owned item as an authorized draft", async t => {
  const sdk = await tracker(t);
  const local = (await create({ title: "Native draft", type: "Task", status: "open" }, sdk)).item;
  const settings = await readSettings(sdk.pmRoot);
  const draft = { id: "created-draft", content: { __typename: "DraftIssue", title: local.title } };
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub(async (_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("projectV2(number:")) jsonResponse(res, 200, { data: { user: { projectV2: project } } });
    else if (query.includes("items(first:")) jsonResponse(res, 200, { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    else if (query.includes("addProjectV2DraftIssue")) {
      await mutateItem({ pmRoot: sdk.pmRoot, settings, id: local.id, author: "peer", op: "update", mutate: document => {
        document.metadata.github_url = "https://github.com/acme/widgets/issues/7";
        return { changedFields: ["github_url"] };
      } });
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: draft.id } } } });
    } else if (query.includes("nodes(ids:")) {
      jsonResponse(res, 200, projectStatusResponse(variables.ids, project, [draft]));
    } else jsonResponse(res, 400, { errors: [{ message: "Unexpected request" }] });
  }, async server => {
    const ext = await harness;
    const { result, stderr } = await captureStderr(() => ext.runCommand({
      command: "github project sync", args: ["acme/5"], options: { push: true, apply: true }, pmRoot: sdk.pmRoot,
    }));
    const receipt = result.result as { pushed: number; pushFailed: number; writeFailures: Array<{ outcome: string; priorWrite: string }> };
    assert.deepEqual([receipt.pushed, receipt.pushFailed], [1, 1]);
    assert.equal(receipt.writeFailures[0]!.outcome, "confirmed");
    assert.equal(receipt.writeFailures[0]!.priorWrite, "board_item_added");
    assert.match(stderr.join("\n"), /linked but tag write failed.*original unowned project item/);
    assert.ok(server.requests.every(request => !request.body.includes("updateProjectV2ItemFieldValue")));
  }));
  assert.deepEqual((await get(local.id, {}, sdk)).item.tags, []);
});
test("Projects import preview predicts a seeded mixed board apply and repeat", async t => {
  const sdk = await tracker(t);
  const statuses = [[todo, "open"], [progress, "in_progress"], [done, "closed"]] as const;
  const nodes: ReturnType<typeof card>[] = [];
  const expected = new Map<string, { status: string; tag: string; priorId?: string }>();
  let seed = 0xb064b3;
  for (let i = 0; i < 9; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const [option, status] = statuses[(seed >>> 16) % statuses.length]!;
    const title = `Imported board row ${i}`, id = `mixed-${i}`, tag = projectItemTag(ref, id);
    nodes.push(card(id, option, title));
    const priorId = i % 2 ? (await create({ title: `Former row ${i}`, type: "Task", status: "blocked", tags: tag }, sdk)).item.id : undefined;
    expected.set(title, { status, tag, priorId });
  }
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
    const { query, variables } = JSON.parse(body);
    jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
      : { data: query.includes("projectV2(number:") ? { user: { projectV2: project } } : { node: { items: { nodes } } } });
  }, async () => {
    const ext = await harness;
    const run = async (dryRun: boolean) => (await captureStderr(() => ext.runCommand({
      command: "github project import", args: ["acme/5"], options: { "dry-run": dryRun }, pmRoot: sdk.pmRoot, global: { json: true },
    }))).result.result;
    assert.deepEqual(await run(true), { dryRun: true, project: "acme/5", wouldImport: 5, wouldUpdate: 4, planned: 9 });
    const isolated = await listAllComplete({}, sdk);
    assert.equal(isolated.items.length, 4);
    assert.ok(isolated.items.every(item => item.status === "blocked"));
    assert.deepEqual(await run(false), { imported: 5, updated: 4, skipped: 0, project: "acme/5", planned: 9 });
    const applied = await listAllComplete({}, sdk);
    assert.equal(applied.items.length, expected.size);
    for (const item of applied.items) {
      const row = expected.get(item.title);
      assert.ok(row);
      assert.equal(item.status, row.status);
      assert.ok(item.tags?.includes(row.tag));
      if (row.priorId) assert.equal(item.id, row.priorId);
    }
    assert.deepEqual(await run(true), { dryRun: true, project: "acme/5", wouldImport: 0, wouldUpdate: 0, planned: 9 });
    assert.deepEqual(await run(false), { imported: 0, updated: 0, skipped: 0, project: "acme/5", planned: 9 });
  }));
});
