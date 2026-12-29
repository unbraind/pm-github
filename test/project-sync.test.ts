import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { decode as decodeToon } from "@toon-format/toon";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";
import { acquireLockLease, runWithActiveExtensions, setActiveExtensionServices, schemaAddStatus, getHistoryPath, getItemPath, create as sdkCreate, deleteItem as sdkDelete, update as sdkUpdate, init as sdkInit, get as sdkGet, readSettings, mutateItem, resolvePmRoot, PmCliError, PmClient } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyPushEntry } from "../index.ts";
import { buildProjectPushPlan, projectDraftBody, projectItemTag } from "../projects.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";
import type { MockGithubHandler } from "./helpers/mock-github-server.ts";
import { nodeScenario } from "./helpers/node-scenario.ts";
import { appendedHistory } from "./helpers/history-assertions.ts";
import { projectBindingResponse, projectStatusResponse } from "./helpers/project-status-response.ts";

const harness = createExtensionTestHarness(extension, {
  capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"],
});
const REF = { owner: "acme", number: 5 };
const OPTIONS = [
  { id: "todo", name: "Todo" },
  { id: "doing", name: "In Progress" },
  { id: "done", name: "Done" },
  { id: "cancel", name: "Canceled" },
];
interface LocalItem {
  id: string;
  title: string;
  status: string;
  tags?: string[];
  body?: string;
  close_reason?: string;
}
interface BoardNode {
  id?: string;
  fieldValueByName?: { name: string; optionId: string };
  content?: Record<string, unknown> | null;
}
interface GraphqlCall {
  query: string;
  variables: Record<string, unknown>;
}

/** Run the installed PM CLI against a disposable workspace, checking setup. */
function pm(root: string, args: string[]): string {
  const result = spawnSync(process.platform === "win32" ? "pm.cmd" : "pm", ["--path", root, ...args], {
    encoding: "utf8", shell: process.platform === "win32",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/** Allocate a real tracker and remove it even after a failed assertion. */
function tracker(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  pm(root, ["init", "fixture"]);
  return root;
}

/** Read authoritative item state through the installed CLI. */
function items(root: string): LocalItem[] {
  const result = JSON.parse(pm(root, ["list", "--all", "--json", "--output-include", "full"])) as { items: LocalItem[] };
  return result.items;
}

/** Create a local item and return its generated identity. */
function create(root: string, title: string, tags: string[] = [], status = "open", extra: string[] = []): string {
  pm(root, ["create", "task", title, "--status", status, "--tags", JSON.stringify(tags), ...extra]);
  const item = items(root).find(item => item.title === title);
  assert.ok(item);
  return item.id;
}

/** Establish ownership explicitly; ordinary fixture creation only stores its reference tags. */
async function own(root: string, id: string, githubUrl: string): Promise<void> {
  await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
    document.metadata.github_url = githubUrl;
    return { changedFields: ["github_url"] };
  } });
}

/** Serve board discovery and inventory, handing actual mutations to the caller. */
function board(nodes: BoardNode[], mutate?: MockGithubHandler, statusField = true, added: string[] = []): MockGithubHandler {
  const project = { id: "board", title: "Fixture board", statusField: statusField ? { id: "status", name: "Status", options: OPTIONS } : null };
  const acknowledgedDrafts = new Map<string, BoardNode>();
  const currentNodes = () => nodes.map(card => {
    const acknowledged = card.id ? acknowledgedDrafts.get(card.id) : undefined;
    if (card.content?.__typename !== "DraftIssue" || card.content.body !== undefined || !acknowledged) return card;
    return { ...card, content: { ...acknowledged.content, ...card.content } };
  });
  return (req, res, body, base) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("VerifyProjectBinding")) {
      const current = currentNodes();
      const id = call.variables.card as string;
      const fallback = acknowledgedDrafts.get(id);
      jsonResponse(res, 200, projectBindingResponse(id, project, fallback ? [...current, fallback] : current));
    } else if (call.query.includes("projectV2(number:")) {
      jsonResponse(res, 200, { data: { organization: { projectV2: project } } });
    } else if (call.query.includes("items(first:")) {
      jsonResponse(res, 200, { data: { node: { items: { nodes: currentNodes(), pageInfo: { hasNextPage: false } } } } });
    } else if (call.query.includes("nodes(ids:")) {
      jsonResponse(res, 200, projectStatusResponse(call.variables.ids as string[], project, [...nodes, ...added.map(id => ({ id }))]));
    } else if (mutate) {
      if (call.query.includes("addProjectV2DraftIssue")) {
        // Keep the content sent by the fixture when it acknowledges draft creation.
        res.end = new Proxy(res.end, { apply(target, receiver, args) {
          if (typeof args[0] === "string" && /^[{]/.test(args[0])) {
            const id = JSON.parse(args[0]).data?.addProjectV2DraftIssue?.projectItem?.id;
            if (typeof id === "string" && id) {
              acknowledgedDrafts.set(id, { id, content: { __typename: "DraftIssue", id: `content-${id}`, body: call.variables.b } });
            }
          }
          return Reflect.apply(target, receiver, args);
        } });
      }
      mutate(req, res, body, base);
    } else {
      jsonResponse(res, 400, { errors: [{ message: "Unexpected mutation during preview" }] });
    }
  };
}

/** Confirm the durable binding and retained recovery proof. */
function assertDraftJournal(file: string, cardId: string): void {
  const { proof, ...binding } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(binding, { boardId: "board", cardId });
  assert.match(proof, /^[a-f0-9]{64}$/);
}

/** A linked draft with an explicit board status. */
function draft(id: string, name = "Done", optionId = "done"): BoardNode {
  return { id, fieldValueByName: { name, optionId }, content: { __typename: "DraftIssue", id: `content-${id}`, title: id } };
}

/** A board card whose wrapped issue can be verified after attachment. */
function issueCard(id: string, number = 7): BoardNode {
  return { id, content: { __typename: "Issue", number, title: "Native issue", repository: { nameWithOwner: "acme/widgets" } } };
}

/** Invoke the registered Projects command under a synthetic credential. */
async function sync(root: string, options: Record<string, unknown> = {}) {
  const ext = await harness;
  return withEnv({ GITHUB_TOKEN: "fixture" + "-token", GH_TOKEN: undefined }, () => ext.runCommand({
    command: "github project sync", args: ["acme/5"], options, pmRoot: root, global: { json: true },
  }));
}

/** Compare the stable summary separately from per-row evidence. */
function projectSyncSummary(result: unknown) {
  const { pushReceipts: _receipts, pushPartial: _partial, ...summary } = result as Record<string, unknown>;
  return summary;
}

test("Projects tracker links retain the intended persistence, settlement and deletion selectors", () => {
  const item = decodeToon(fs.readFileSync(new URL("../.agents/pm/issues/pm-github-github-ee4d59c27b67-303.toon", import.meta.url), "utf8")) as {
    tests: Array<{ command: string }>;
  };
  const commands = item.tests.map(({ command }) => command);
  for (const selector of [
    "draft journal retains the acknowledged card across a tracker tag refusal",
    "Projects draft settlement retains the acknowledgement after",
    "project sync reports a lost local item after attachment",
  ]) {
    assert.ok(commands.some(command => command.endsWith(`--test-name-pattern="${selector}" test/project-sync.test.ts`)), `missing linked selector: ${selector}`);
  }
  assert.ok(commands.every(command => !/Projects\.fixtures\.persist|draft settlement reports a deleted tracker item|restores the planned value|unreadable history directory/.test(command)));
});

test("project sync previews both directions without mutation, including unmapped statuses", async t => {
  const root = tracker(t);
  create(root, "Linked", [projectItemTag(REF, "linked")]);
  create(root, "Draft", [], "in_progress");
  const owned = create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  create(root, "Unmapped", [projectItemTag(REF, "unknown")], "blocked");
  const before = items(root);
  await withMockGithub(board([draft("linked"), draft("unknown", "Custom", "custom")]), async server => {
    const { stderr, result } = await captureStderr(() => sync(root));
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 3, statusSkipped: 1 }, pull: { actionable: 1, statusSkipped: 1 } });
    assert.match(stderr.join("\n"), /add draft @ In Progress/);
    assert.match(stderr.join("\n"), /add issue acme\/widgets#7 @ Todo/);
    assert.match(stderr.join("\n"), /maps to no board option/);
    assert.match(stderr.join("\n"), /maps to no pm status/);
    assert.equal(server.requests.length, 2);
  });
  assert.deepEqual(items(root), before);
});

for (const explicitOwner of [false, true]) test(`project sync keeps a valid reference-only item as a draft (explicit owner: ${explicitOwner})`, async t => {
  const root = tracker(t);
  const id = create(root, "Mentioned issue", ["gh:acme/widgets#7"]);
  if (explicitOwner) await own(root, id, "https://github.com/acme/widgets/issues/7");
  const stored = (await sdkGet(id, {}, { pmRoot: root })).item;
  assert.equal(stored.github_url, explicitOwner ? "https://github.com/acme/widgets/issues/7" : undefined);
  const before = items(root);
  await withMockGithub(board([]), async server => {
    const { stderr } = await captureStderr(() => sync(root, { push: true }));
    const plan = stderr.join("\n");
    assert.match(plan, explicitOwner ? /add issue acme\/widgets#7/ : /add draft/);
    assert.doesNotMatch(plan, explicitOwner ? /add draft/ : /add issue/);
    assert.equal(server.requests.length, 2);
  });
  assert.deepEqual(items(root), before);
});

test("project sync scopes previews, honors dry-run over apply, and rejects empty or unknown ids", async t => {
  const root = tracker(t);
  const id = create(root, "Scoped");
  create(root, "Other");
  await assert.rejects(sync(root, { ids: "" }), /requires at least one/);
  await withMockGithub(board([]), async server => {
    await assert.rejects(sync(root, { ids: "fixture-missing" }), /unknown pm item/);
    const result = await sync(root, { ids: id, apply: true, "dry-run": true, push: true });
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 1, statusSkipped: 0 }, pull: undefined });
    assert.equal(server.requests.length, 4);
  });
});

test("project sync applies draft and issue additions, status writes, and preserves local tags", async t => {
  const root = tracker(t);
  const retained = ["keep", "area,api", '["json"]'];
  const draftId = create(root, "Draft", retained, "in_progress", ["--body", "Local body"]);
  const issueId = create(root, "Issue", ["gh:acme/widgets#7", ...retained]);
  await own(root, issueId, "https://github.com/acme/widgets/issues/7");
  const linkedId = create(root, "Linked", [projectItemTag(REF, "linked"), ...retained]);
  const calls: GraphqlCall[] = [];
  const nodes = [draft("linked")];
  await withMockGithub(board(nodes, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    calls.push(call);
    if (call.query.includes("addProjectV2ItemById")) nodes.push(issueCard("new-issue"));
    const data = call.query.includes("addProjectV2DraftIssue") ? { addProjectV2DraftIssue: { projectItem: { id: "new-draft" } } }
      : call.query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue-node" } } }
      : call.query.includes("addProjectV2ItemById") ? { addProjectV2ItemById: { item: { id: "new-issue" } } }
      : { updateProjectV2ItemFieldValue: { projectV2Item: { id: call.variables.i } } };
    jsonResponse(res, 200, { data });
  }, true, ["new-draft"]), async () => {
    const result = await sync(root, { apply: true });
    assert.deepEqual(projectSyncSummary(result.result), { project: "acme/5", pushed: 3, pushFailed: 0, pulled: 0, pullFailed: 0, prefer: "pm" });
  });
  assert.equal(calls.filter(c => c.query.includes("updateProjectV2ItemFieldValue")).length, 3);
  const draftRequest = calls.find(c => c.query.includes("addProjectV2DraftIssue"))?.variables;
  assert.deepEqual({ ...draftRequest, b: undefined }, { p: "board", t: "Draft", b: undefined });
  assert.match(String(draftRequest?.b), /^Local body\n\n<!-- pm-github-project-draft:v1:[a-f0-9]{64}:[a-f0-9]{64} -->$/);
  assert.deepEqual(calls.find(c => c.query.includes("issueOrPullRequest"))?.variables, { o: "acme", n: "widgets", num: 7 });
  assert.deepEqual(calls.find(c => c.query.includes("addProjectV2ItemById"))?.variables, { p: "board", c: "issue-node" });
  const after = items(root);
  assert.deepEqual(new Set(after.find(i => i.id === draftId)?.tags), new Set([...retained, projectItemTag(REF, "new-draft")]));
  assert.ok(after.find(i => i.id === issueId)?.tags?.includes(projectItemTag(REF, "new-issue")));
  for (const item of after) for (const tag of retained) assert.ok(item.tags!.includes(tag));
  assert.deepEqual(new Set(after.find(i => i.id === linkedId)?.tags), new Set([projectItemTag(REF, "linked"), ...retained]));
});

test("project import applies configured terminal aliases with SDK lifecycle fidelity and stable pull previews", async t => {
  const root = tracker(t);
  await schemaAddStatus("verified", { alias: ["settled"], role: ["terminal", "terminal_done"] }, { pmRoot: root, noExtensions: true });
  const id = create(root, "Linked", [projectItemTag(REF, "linked")]);
  const nodes = [draft("linked"), draft("created")];
  await withMockGithub(board(nodes), async () => {
    const ext = await harness;
    const request = { command: "github project import", args: ["acme/5"], pmRoot: root, global: { json: true } };
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
      await assert.rejects(ext.runCommand({ ...request, options: { "status-map": ["settled=Done"] } }), { code: "extension_flag_value_invalid" });
      await ext.runCommand({ ...request, options: { "status-map": "settled=Done" } });
    });
    const written = items(root);
    assert.equal(written.length, 2);
    assert.ok(written.some(item => item.id === id));
    const client = { pmRoot: root, noExtensions: true };
    const createdOracle = (await sdkCreate({ title: "SDK create oracle", type: "Task", status: "settled", closeReason: "SDK verification" }, client)).item;
    const activeOracle = (await sdkCreate({ title: "SDK update oracle", type: "Task" }, client)).item;
    const updatedOracle = (await sdkUpdate(activeOracle.id, { status: "settled", closeReason: "SDK verification" }, client)).item;
    for (const item of written) {
      assert.equal(item.status, "verified");
      const oracle = item.id === id ? updatedOracle : createdOracle;
      assert.equal(typeof item.close_reason, typeof oracle.close_reason, "Configured terminal metadata must match the real SDK write contract.");
      if (oracle.close_reason !== undefined) assert.match(item.close_reason!, /GitHub project/);
    }
    const histories = written.map(item => fs.readFileSync(getHistoryPath(root, item.id), "utf8"));
    const documents = written.map(item => fs.readFileSync(getItemPath(root, "Task", item.id), "utf8"));
    for (const history of histories) assert.match(history, /GitHub project/);
    const preview = await sync(root, { pull: true, "status-map": "SETTLED=Done" });
    assert.deepEqual(preview.result, { dryRun: true, project: "acme/5", push: undefined, pull: { actionable: 0, statusSkipped: 0 } });
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
      const options = { "status-map": "settled=Done" };
      const planned = await ext.runCommand({ ...request, options: { ...options, "dry-run": true } });
      assert.deepEqual(planned.result, { dryRun: true, project: "acme/5", wouldImport: 0, wouldUpdate: 0, planned: 2 });
      const repeated = await ext.runCommand({ ...request, options });
      assert.deepEqual(repeated.result, { imported: 0, updated: 0, skipped: 0, project: "acme/5", planned: 2 });
    });
    for (const [index, item] of written.entries()) {
      assert.equal(fs.readFileSync(getHistoryPath(root, item.id), "utf8"), histories[index]);
      assert.equal(fs.readFileSync(getItemPath(root, "Task", item.id), "utf8"), documents[index]);
    }
  });
});

test("project import preserves literal tags when replacing an existing tag set", async t => {
  const root = tracker(t);
  const retained = [projectItemTag(REF, "linked"), "area,api", '["json"]'];
  const id = create(root, "Linked", retained);
  await withMockGithub(board([draft("linked", "Todo", "todo")]), async () => {
    const ext = await harness;
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => ext.runCommand({ command: "github project import", args: ["acme/5"], options: {}, pmRoot: root, global: { json: true } }));
  });
  assert.deepEqual(new Set(items(root).find(item => item.id === id)!.tags), new Set(retained));
});

test("project import skips an identical closed item and can update its body without closing again", async t => {
  const root = tracker(t);
  const ext = await harness;
  const request = { command: "github project import", args: ["acme/5"], pmRoot: root, global: { json: true } };
  const card = draft("closed-card", "Done", "done");
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
    await withMockGithub(board([draft("closed-card", "Todo", "todo")]), async () => {
      await ext.runCommand({ ...request, options: {} });
    });
    await withMockGithub(board([card]), async () => {
      const closure = await ext.runCommand({ ...request, options: {} });
      assert.deepEqual(closure.result, { imported: 0, updated: 1, skipped: 0, project: "acme/5", planned: 1 });
      const [item] = items(root);
      assert.equal(item?.status, "closed");
      const file = getItemPath(root, "Task", item.id);
      const history = getHistoryPath(root, item.id);
      const before = [fs.readFileSync(file, "utf8"), fs.readFileSync(history, "utf8")];
      const preview = await ext.runCommand({ ...request, options: { "dry-run": true } });
      assert.deepEqual(preview.result, { dryRun: true, project: "acme/5", wouldImport: 0, wouldUpdate: 0, planned: 1 });
      const repeat = await ext.runCommand({ ...request, options: {} });
      assert.deepEqual(repeat.result, { imported: 0, updated: 0, skipped: 0, project: "acme/5", planned: 1 });
      assert.deepEqual([fs.readFileSync(file, "utf8"), fs.readFileSync(history, "utf8")], before);
      const edited = { ...card, content: { ...card.content, body: "New board note." } };
      await withMockGithub(board([edited]), async () => {
        const apply = await ext.runCommand({ ...request, options: {} });
        assert.deepEqual(apply.result, { imported: 0, updated: 1, skipped: 0, project: "acme/5", planned: 1 });
      });
      assert.match(fs.readFileSync(file, "utf8"), /New board note\./);
      const appended = appendedHistory(before[1]!, fs.readFileSync(history, "utf8"));
      assert.deepEqual(appended.map(event => event.op), ["update"]);
    });
  });
});

test("project import records a status-only change and repairs a canceled reason only once", async t => {
  const root = tracker(t);
  const ext = await harness;
  const request = { command: "github project import", args: ["acme/5"], options: {}, pmRoot: root, global: { json: true } };
  const client = { pmRoot: root, noExtensions: true };
  const cardId = "lifecycle-card";
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
    await withMockGithub(board([draft(cardId, "Todo", "todo")]), () => ext.runCommand(request));
    const [item] = items(root);
    assert.ok(item);
    const history = getHistoryPath(root, item.id);
    const beforeStatus = fs.readFileSync(history, "utf8");
    await withMockGithub(board([draft(cardId, "In Progress", "doing")]), async () => {
      const result = await ext.runCommand(request);
      assert.equal((result.result as { updated: number }).updated, 1);
    });
    assert.equal((await sdkGet(item.id, {}, client)).item.status, "in_progress");
    assert.deepEqual(appendedHistory(beforeStatus, fs.readFileSync(history, "utf8")).map(event => event.op), ["update"]);

    await sdkUpdate(item.id, { status: "canceled", closeReason: "Local reason" }, client);
    const beforeReason = fs.readFileSync(history, "utf8");
    await withMockGithub(board([draft(cardId, "Canceled", "cancel")]), async () => {
      const result = await ext.runCommand(request);
      assert.equal((result.result as { updated: number }).updated, 1);
      assert.equal((await sdkGet(item.id, {}, client)).item.close_reason, "GitHub project acme/5 item closed");
      const afterReason = fs.readFileSync(history, "utf8");
      assert.deepEqual(appendedHistory(beforeReason, afterReason).map(event => event.op), ["update"]);
      const file = getItemPath(root, "Task", item.id);
      const document = fs.readFileSync(file, "utf8");
      const repeat = await ext.runCommand(request);
      assert.equal((repeat.result as { updated: number }).updated, 0);
      assert.equal(fs.readFileSync(file, "utf8"), document);
      assert.equal(fs.readFileSync(history, "utf8"), afterReason);
    });
  });
});

test("ambiguous Projects links refuse preview and apply without altering item or history bytes", async t => {
  const root = tracker(t);
  const first = draft("First", "In Progress", "doing");
  const second = draft("Second", "Todo", "todo");
  const id = create(root, "Linked", [projectItemTag(REF, "First"), projectItemTag(REF, "Second")]);
  const files = [getItemPath(root, "Task", id), getHistoryPath(root, id)];
  const before = files.map(file => fs.readFileSync(file, "utf8"));
  const ext = await harness;
  const request = { command: "github project import", args: ["acme/5"], pmRoot: root, global: { json: true } };
  const conflict = { code: "github_project_link_conflict" };
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
    for (const cards of [[first, second], [second, first]]) {
      await withMockGithub(board([draft("Unlinked"), ...cards]), async server => {
        await assert.rejects(ext.runCommand({ ...request, options: {} }), conflict);
        await assert.rejects(ext.runCommand({ ...request, options: { "dry-run": true } }), conflict);
        for (const options of [{ pull: true }, { pull: true, apply: true }]) {
          await assert.rejects(sync(root, options), conflict);
        }
        assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), before);
        assert.deepEqual(items(root).map(item => item.id), [id]);
        assert.equal(server.requests.filter(req => req.body.includes("mutation")).length, 0);
      });
    }
    await withMockGithub(board([first]), async () => {
      const result = await ext.runCommand({ ...request, options: {} });
      assert.equal((result.result as { updated: number }).updated, 1);
      const applied = files.map(file => fs.readFileSync(file, "utf8"));
      const repeat = await ext.runCommand({ ...request, options: {} });
      assert.equal((repeat.result as { updated: number }).updated, 0);
      assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), applied);
    });
  });
});

for (const prefer of ["pm", "github"]) {
  test(`project sync resolves simultaneous status conflicts in favor of ${prefer}`, async t => {
    const root = tracker(t);
    create(root, "Linked", [projectItemTag(REF, "linked"), "area,api", '["json"]']);
    let mutations = 0;
    await withMockGithub(board([draft("linked")], (_req, res) => {
      mutations++;
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "linked" } } } });
    }), async () => {
      const result = await sync(root, { push: true, pull: true, apply: true, prefer });
      assert.deepEqual(projectSyncSummary(result.result), { project: "acme/5", pushed: prefer === "pm" ? 1 : 0, pushFailed: 0, pulled: prefer === "github" ? 1 : 0, pullFailed: 0, prefer });
    });
    assert.equal(mutations, prefer === "pm" ? 1 : 0);
    const local = items(root)[0];
    assert.ok(local.tags!.includes("area,api") && local.tags!.includes('["json"]'));
    assert.equal(local.status, prefer === "pm" ? "open" : "closed");
    if (prefer === "github") assert.equal(local.close_reason, "GitHub project status → closed");
  });
}

for (const secondLive of [true, false]) test(`project sync pulls only from a unique live card (second card live=${secondLive})`, async t => {
  const root = tracker(t);
  const blocked = create(root, "Disputed", [projectItemTag(REF, "live"), projectItemTag(REF, "second")]);
  const eligible = create(root, "Unambiguous", [projectItemTag(REF, "eligible")], "in_progress");
  const pmRoot = resolvePmRoot(root, root);
  const files = [getItemPath(pmRoot, "Task", blocked), getHistoryPath(pmRoot, blocked)];
  const before = files.map(file => fs.readFileSync(file, "utf8"));
  const options = { push: true, pull: true, prefer: "pm", "status-map": "open=Unlisted,in_progress=Unlisted" };
  await withMockGithub(board([draft("live"), draft("eligible"), ...(secondLive ? [draft("second")] : [])]), async server => {
    const preview = (await sync(root, options)).result as { push: { blocked: Array<{ pmId: string }> }; pull: { actionable: number } };
    const { result } = await sync(root, { ...options, apply: true });
    const after = items(root);
    assert.equal(after.find(item => item.id === blocked)?.status, secondLive ? "open" : "closed");
    assert.equal(after.find(item => item.id === eligible)?.status, "closed");
    if (secondLive) assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), before);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    const receipt = result as {
      pushed: number; pushFailed: number; pulled: number; pullFailed: number;
      writeFailures: Array<{ direction: string; pmId: string; outcome: string; message: string }>;
      pushReceipts: Array<{ pmId: string; attachment: { outcome: string } }>;
    };
    assert.deepEqual([receipt.pushed, receipt.pushFailed, receipt.pulled, receipt.pullFailed], secondLive ? [0, 1, 1, 0] : [0, 0, 2, 0]);
    if (secondLive) {
      assert.deepEqual(receipt.writeFailures.map(({ direction, pmId, outcome }) => [direction, pmId, outcome]), [["push", blocked, "not_attempted"]]);
      assert.match(receipt.writeFailures[0]!.message, /Multiple project cards claim the same tracker item/);
      assert.equal(receipt.pushReceipts[0]!.attachment.outcome, "blocked");
      assert.deepEqual(preview.push.blocked.map(entry => entry.pmId), [blocked]);
    } else assert.equal(preview.push.blocked, undefined);
    assert.equal(preview.pull.actionable, secondLive ? 1 : 2);
  });
});

test("project sync does not pull Status after the push recheck refuses a tag repair", async t => {
  const root = tracker(t);
  const id = create(root, "Issue owner");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const linked = { ...draft("issue"), content: {
    __typename: "Issue", number: 7, title: "Issue", repository: { nameWithOwner: "acme/widgets" },
  } };
  const complete = board([linked]);
  let reads = 0;
  await withMockGithub((req, res, raw, base) => {
    if (raw.includes("items(first:") && ++reads === 2) {
      jsonResponse(res, 200, { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: false } } } },
        errors: [{ message: "Inventory incomplete" }] });
    } else complete(req, res, raw, base);
  }, async server => {
    let failed: unknown;
    try { await sync(root, { push: true, pull: true, apply: true, prefer: "pm", "status-map": "open=Unlisted" }); }
    catch (error) { failed = error; }
    const local = items(root)[0]!;
    assert.equal(local.status, "open");
    assert.deepEqual(local.tags ?? [], []);
    assert.ok(failed instanceof PmCliError);
    const failures = failed.context.details?.writeFailures as Array<{ direction: string; pmId: string; outcome: string; message: string }>;
    assert.deepEqual(failures.map(({ direction, pmId, outcome }) => [direction, pmId, outcome]), [["push", id, "not_attempted"]]);
    assert.match(failures[0]!.message, /Could not verify the complete Projects board inventory/);
    assert.equal(server.requests.some(request => /mutation|nodes\(ids:/.test(request.body)), false);
  });
});

test("project pull preserves canceled lifecycle metadata and reports a failed terminal close", async t => {
  const root = tracker(t);
  create(root, "Cancel", [projectItemTag(REF, "cancel")]);
  create(root, "Terminal", [projectItemTag(REF, "terminal")]);
  // Closing needs evidence here, which an item pulled from a board does not have.
  const file = path.join(root, "settings.json"), settings = JSON.parse(fs.readFileSync(file, "utf8")) as { governance: Record<string, unknown> };
  settings.governance = { ...settings.governance, preset: "custom", close_validation_default: "strict" };
  fs.writeFileSync(file, JSON.stringify(settings));
  await withMockGithub(board([draft("cancel", "Canceled", "cancel"), draft("terminal")]), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { pull: true, apply: true }));
    const { writeFailures, ...summary } = result.result as { writeFailures: Array<{ outcome: string }> };
    assert.deepEqual(summary, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 1, prefer: "pm" });
    assert.deepEqual(writeFailures.map(row => row.outcome), ["not_attempted"]);
    assert.match(stderr.join("\n"), /1 failed/);
  });
  const local = items(root).find(i => i.title === "Cancel");
  assert.equal(local?.status, "canceled");
  assert.equal(local?.close_reason, "GitHub project status → canceled");
});

test("project push continues after remote failures and fails when the entire batch fails", async t => {
  const root = tracker(t);
  const missing = create(root, "Missing issue", ["gh:acme/widgets#99"]);
  await own(root, missing, "https://github.com/acme/widgets/issues/99");
  const rejected = create(root, "Rejected draft");
  const noId = create(root, "No id draft");
  const ok = create(root, "Good draft");
  await withMockGithub(board([], (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("issueOrPullRequest")) jsonResponse(res, 200, { data: { repository: null } });
    else if (call.variables.t === "Rejected draft") jsonResponse(res, 200, { errors: [{ message: "Rejected by board" }] });
    else if (call.variables.t === "No id draft") jsonResponse(res, 200, { data: { addProjectV2DraftIssue: null } });
    else if (call.query.includes("updateProjectV2ItemFieldValue")) jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "good" } } } });
    else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "good" } } } });
  }, true, ["good"]), async () => {
    const { result, stderr } = await captureStderr(() => sync(root, { push: true, apply: true }));
    const { writeFailures, ...summary } = result.result as { writeFailures: Array<{ outcome: string }> };
    assert.deepEqual(projectSyncSummary(summary), { project: "acme/5", pushed: 1, pushFailed: 3, pulled: 0, pullFailed: 0, prefer: "pm" });
    assert.deepEqual(writeFailures.map(row => row.outcome).sort(), ["not_attempted", "unconfirmed", "unconfirmed"]);
    assert.match(stderr.join("\n"), /could not resolve node id/);
    assert.match(stderr.join("\n"), /returned no item id/);
    await assert.rejects(sync(root, { push: true, apply: true, ids: [missing, rejected, noId].join(",") }), error => {
      assert.ok(error instanceof PmCliError);
      assert.match(error.message, /Sync confirmed no writes; 3 operation.*2 unconfirmed/);
      const failures = error.context.details?.writeFailures as Array<{ pmId: string; outcome: string; confirmedEffects: boolean; message: string }>;
      const outcomes = new Map(failures.map(row => [row.pmId, row.outcome]));
      assert.deepEqual(outcomes, new Map([[missing, "not_attempted"], [rejected, "unconfirmed"], [noId, "unconfirmed"]]));
      assert.ok(failures.every(row => !row.confirmedEffects));
      assert.match(failures.find(row => row.pmId === missing)!.message, /could not resolve node id/);
      assert.ok(error.context.verification_errors?.some(message => message.includes(missing) && message.includes("could not resolve node id")));
      return true;
    });
  });
  assert.ok(items(root).find(i => i.id === ok)?.tags?.includes(projectItemTag(REF, "good")));
  assert.deepEqual(items(root).find(i => i.id === missing)?.tags, ["gh:acme/widgets#99"]);
});

test("project push attaches an issue without a Status field and rejects a missing attachment id", async t => {
  const root = tracker(t);
  const id = create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  let omitId = true;
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("addProjectV2ItemById") && !omitId) nodes.push(issueCard("attached"));
    const data = call.query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue" } } }
      : { addProjectV2ItemById: omitId ? {} : { item: { id: "attached" } } };
    jsonResponse(res, 200, { data });
  }, false), async server => {
    await assert.rejects(sync(root, { apply: true, push: true }), /Sync confirmed no writes.*1 unconfirmed/);
    omitId = false;
    const result = await sync(root, { apply: true, push: true });
    assert.equal((result.result as { pushed: number }).pushed, 1);
    assert.ok(server.requests.every(r => !r.body.includes("updateProjectV2ItemFieldValue")));
  });
  assert.ok(items(root).find(i => i.id === id)?.tags?.includes(projectItemTag(REF, "attached")));
});

for (const observation of ["missing", "different issue", "different card", "duplicate issue", "partial inventory"] as const) {
  test(`Projects attachment acknowledgement alone confirms no write (${observation})`, async t => {
    const { root, item, run } = await journalFixture(t, "Acknowledged attachment");
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    const nodes: BoardNode[] = [];
    let acknowledged = false;
    const provider = board(nodes, (_req, res, raw) => {
      const { query } = JSON.parse(raw) as GraphqlCall;
      if (query.includes("issueOrPullRequest")) {
        jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
        return;
      }
      assert.match(query, /addProjectV2ItemById/);
      acknowledged = true;
      if (observation === "different issue") nodes.push(issueCard("ack", 8));
      if (observation === "different card") nodes.push(issueCard("other"));
      if (observation === "duplicate issue") nodes.push(issueCard("ack"), issueCard("other"));
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: "ack" } } } });
    }, false);
    await withMockGithub((req, res, raw, base) => {
      if (acknowledged && observation === "partial inventory" && raw.includes("items(first:")) {
        jsonResponse(res, 200, { errors: [{ message: "Incomplete board inventory" }] });
      } else provider(req, res, raw, base);
    }, async server => {
      await assert.rejects(run(), error => {
        assert.ok(error instanceof PmCliError);
        assert.match(error.message, /confirmed no writes.*1 unconfirmed/);
        const details = error.context.details as { pushReceipts: Array<{ cardId: string; attachment: { outcome: string }; trackerTag: { outcome: string } }>;
          writeFailures: Array<{ outcome: string; confirmedEffects: boolean }> };
        const [receipt] = details.pushReceipts;
        assert.deepEqual([receipt!.cardId, receipt!.attachment.outcome, receipt!.trackerTag.outcome], ["ack", "unknown", "not_attempted"]);
        assert.deepEqual(details.writeFailures.map(({ outcome, confirmedEffects }) => [outcome, confirmedEffects]), [["unconfirmed", false]]);
        return true;
      });
      const mutations = server.requests.filter(request => request.body.includes("mutation"));
      assert.equal(mutations.length, 1);
      assert.match(mutations[0]!.body, /addProjectV2ItemById/);
    });
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
  });
}

for (const initialStatus of [503, 429]) test(`project attachment preserves the initial HTTP ${initialStatus} outcome`, async t => {
  const root = tracker(t);
  const id = create(root, "Issue to attach");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const nodes: BoardNode[] = [];
  let sends = 0;
  await withMockGithub(board(nodes, (_req, res, body) => {
    const { query } = JSON.parse(body) as GraphqlCall;
    if (query.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue" } } } });
      return;
    }
    assert.match(query, /addProjectV2ItemById/);
    const status = sends++ === 0 ? initialStatus : 429;
    if (status === 503) nodes.push({ id: "attached", content: {
      __typename: "Issue", number: 7, title: "Issue to attach", repository: { nameWithOwner: "acme/widgets" },
    } });
    jsonResponse(res, status, {}, { "Retry-After": "0" });
  }, false), async () => {
    const apply = () => sync(root, { apply: true, push: true });
    const expected = initialStatus === 503 ? "unconfirmed" : "not_attempted";
    await assert.rejects(apply(), error => {
      assert.ok(error instanceof PmCliError);
      const failures = error.context.details?.writeFailures as Array<{ outcome: string; confirmedEffects: boolean; message: string }>;
      assert.deepEqual(failures.map(row => row.outcome), [expected]);
      assert.equal(failures[0]!.confirmedEffects, false);
      assert.match(failures[0]!.message, new RegExp(`HTTP ${initialStatus}`));
      return true;
    });
    assert.equal(sends, 1, "an attachment must not retry without a fresh board read");
    if (initialStatus === 503) {
      const { result } = await apply();
      assert.equal((result as { pushed: number }).pushed, 1, "recovery writes only the absent tracker tag");
      assert.equal(sends, 1, "the fresh board inventory finds the association before another send");
    }
  });
});

test("empty project sync previews report nothing to push or pull", async t => {
  const root = tracker(t);
  await withMockGithub(board([]), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { "no-add-missing": true }));
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 0, statusSkipped: 0 }, pull: { actionable: 0, statusSkipped: 0 } });
    assert.match(stderr.join("\n"), /nothing to push/);
    assert.match(stderr.join("\n"), /nothing to pull/);
  });
});

for (const statusField of [true, false]) {
  test(`project sync reports a lost local item after attachment (${statusField ? "with" : "without"} board Status)`, async t => {
    const root = tracker(t);
    const id = create(root, "Concurrent deletion");
    await withMockGithub(board([], (_req, res, body) => {
      const call = JSON.parse(body) as GraphqlCall;
      if (call.query.includes("addProjectV2DraftIssue")) {
        pm(root, ["delete", id, "--message", "Fixture concurrent deletion"]);
        jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "remote-created" } } } });
      } else jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "remote-created" } } } });
    }, statusField, ["remote-created"]), async () => {
      const { stderr, result } = await captureStderr(() => sync(root, { apply: true }));
      const receipt = result.result as { pushed: number; pushFailed: number; refusals?: Array<{ outcome: string; priorWrite: string }> };
      assert.deepEqual([receipt.pushed, receipt.pushFailed], [1, 1]);
      if (statusField) {
        assert.equal(receipt.refusals?.[0]?.outcome, "conflict_newer_native_edit");
        assert.equal(receipt.refusals?.[0]?.priorWrite, "board_item_added");
      } else {
        assert.equal(receipt.refusals, undefined);
      }
      assert.match(stderr.join("\n"), /linked but tag write failed/);
    });
    assert.deepEqual(items(root), []);
  });
}

test("project sync validates the token and reference before contacting GitHub", async t => {
  const root = tracker(t);
  const ext = await harness;
  await assert.rejects(ext.runCommand({ command: "github project sync", args: ["invalid"], pmRoot: root }), /Usage:/);
  nodeScenario(`
    import assert from 'node:assert/strict';
    import { createExtensionTestHarness } from ${JSON.stringify(import.meta.resolve("@unbrained/pm-cli/sdk/testing"))};
    import extension from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    const ext = await createExtensionTestHarness(extension, { capabilities: ['commands', 'importers', 'schema', 'hooks', 'preflight', 'search'] });
    await assert.rejects(ext.runCommand({ command: 'github project sync', args: ['acme/5'], pmRoot: ${JSON.stringify(root)} }), /needs a GitHub token/);
  `, { GITHUB_TOKEN: undefined, GH_TOKEN: undefined, PATH: "" });
});

test("project sync previews additions without Status and a linked item without an option", async t => {
  const root = tracker(t);
  create(root, "Draft");
  const owned = create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }], undefined, false), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { push: true }));
    assert.equal((result.result as { push: { actionable: number } }).push.actionable, 2);
    assert.match(stderr.join("\n"), /add draft\n/);
    assert.match(stderr.join("\n"), /add issue acme\/widgets#7\n/);
  });
});

test("project sync reports missing mutation IDs without treating a malformed reference as ownership", async t => {
  const root = tracker(t);
  create(root, "Draft with missing remote id");
  create(root, "Malformed issue", ["gh:broken#7"]);
  await withMockGithub(board([], (_req, res) => jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: {} } } })), async () => {
    const { stderr } = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true }), /failed/));
    assert.match(stderr.join("\n"), /returned no item id/);
    assert.doesNotMatch(stderr.join("\n"), /could not resolve node id for broken#7/);
  });
});

test("project pull-only preview treats an absent board status as no information", async t => {
  const root = tracker(t);
  create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }]), async () => {
    const { result, stderr } = await captureStderr(() => sync(root, { pull: true }));
    assert.equal((result.result as { push?: unknown }).push, undefined);
    assert.match(stderr.join("\n"), /nothing to pull/);
  });
});

test("project push preview names a previously unset Status option", async t => {
  const root = tracker(t);
  create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }]), async () => {
    const { stderr } = await captureStderr(() => sync(root, { push: true }));
    assert.match(stderr.join("\n"), /\(none\) → Todo/);
  });
});


test("project push refuses a missing identity from the real attachment response", async t => {
  const root = tracker(t);
  const owned = create(root, "Linked issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  await withMockGithub(board([], (_req, res, body) => {
    const query = (JSON.parse(body) as GraphqlCall).query;
    jsonResponse(res, 200, { data: query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue" } } } : { addProjectV2ItemById: { item: {} } } });
  }), async () => {
    const { stderr } = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true }), /failed/));
    assert.match(stderr.join("\n"), /returned no item id/);
  });
});


test("project writers preserve 500 native comma atoms through import and sync without git", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-native-tags-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  fs.symlinkSync(path.join(import.meta.dirname, "../node_modules/.bin/pm"), path.join(bin, "pm"));
  const pmRoot = path.join(root, "tracker");
  await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot, cwd: root, noExtensions: true });
  const settings = await readSettings(pmRoot);
  const scope = { clearDeps: true, unset: ["parent", "sprint", "release", "goal", "objective"] };
  const imported = (await sdkCreate({ title: "Existing issue", type: "Task", ...scope }, { pmRoot })).item;
  const pushed = (await sdkCreate({ title: "Native draft", type: "Task", ...scope }, { pmRoot })).item;
  let seed = 0x3c0ffee;
  const native = Array.from({ length: 500 }, (_, index) => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    const words = ["One", "TWO", "Bug Fix", "scope:One", "constructor", "İ"];
    return ` ${words[(seed >>> 0) % words.length]}, Tag ${index} `;
  });
  for (const target of [imported, pushed]) await mutateItem({ pmRoot, settings, id: target.id, author: "fixture", op: "update", mutate: document => {
    document.metadata.tags = [...native, ...(target.id === imported.id ? ["gh:acme/widgets#7"] : [])];
    if (target.id === imported.id) document.metadata.github_url = "https://github.com/acme/widgets/issues/7";
    return { changedFields: ["tags"] };
  } });
  const beforeImport = (await sdkGet(imported.id, {}, { pmRoot })).item;
  const beforePush = (await sdkGet(pushed.id, {}, { pmRoot })).item;
  await withEnv({ PATH: bin, GIT_CEILING_DIRECTORIES: path.dirname(root), PM_AUTHOR: "fixture", GITHUB_TOKEN: "fixture" + "-token", GH_TOKEN: undefined }, async () => {
    const node: BoardNode = { id: "native-import", fieldValueByName: { name: "Todo", optionId: "todo" }, content: {
      __typename: "Issue", title: "Existing issue", number: 7, state: "OPEN", body: "",
      repository: { name: "widgets", owner: { login: "acme" }, nameWithOwner: "acme/widgets" },
    } };
    const expected = new Map([[imported.id, beforeImport.tags!], [pushed.id, beforePush.tags!]]);
    const boundaries = new Map([[imported.id, 0], [pushed.id, 0]]);
    // Give the peer its own extension context, independent of the import's hook.
    const applyPeerEdit = AsyncResource.bind(async (id: string, step: number) => {
      await mutateItem({ pmRoot, settings, id, author: "peer", op: "update", mutate: document => {
        document.metadata.tags = [...document.metadata.tags, `peer, step ${step}`];
        return { changedFields: ["tags"] };
      } });
      expected.set(id, (await sdkGet(id, {}, { pmRoot })).item.tags!);
    });
    /** Inject peer edits at provider boundaries where the SDK has yet to lock the item. */
    function interleaved(id: string, handler: MockGithubHandler): MockGithubHandler {
      return async (...args) => {
        const { query } = JSON.parse(args[2]) as GraphqlCall;
        // The targeted pre-write read runs inside the native lock. The board
        // race has its own fixture; a native peer cannot write at this seam.
        if (query.includes("VerifyProjectBinding")) { await handler(...args); return; }
        const step = boundaries.get(id)! + 1;
        boundaries.set(id, step);
        if (id !== imported.id || !query.includes("nodes(ids:")) await applyPeerEdit(id, step);
        await handler(...args);
      };
    }
    // The import's Status query runs under the item lock. Inject the planned
    // update's peer edit at SDK entry so it can commit before the lock is acquired.
    const nativeUpdate = PmClient.prototype.update;
    let nativeUpdates = 0;
    const updateBoundary = t.mock.method(PmClient.prototype, "update", async function (this: PmClient, ...args: Parameters<PmClient["update"]>) {
      if (args[0] === imported.id && ++nativeUpdates === 2) {
        assert.equal(boundaries.get(imported.id), 2);
        await applyPeerEdit(imported.id, 3);
      }
      return nativeUpdate.apply(this, args);
    });
    try {
      await withMockGithub(interleaved(imported.id, board([node])), async () => {
        await (await harness).runCommand({ command: "github project import", args: ["acme/5"], options: {}, pmRoot, global: { json: true } });
      });
    } finally {
      updateBoundary.mock.restore();
    }
    assert.equal(nativeUpdates, 2, "one staged update and one live update");
    const afterImport = (await sdkGet(imported.id, {}, { pmRoot })).item;
    assert.deepEqual(new Set(afterImport.tags), new Set([...expected.get(imported.id)!, projectItemTag(REF, "native-import")]));
    await withMockGithub(interleaved(pushed.id, board([], (_req, res, body) => {
      const data = body.includes("addProjectV2DraftIssue") ? { addProjectV2DraftIssue: { projectItem: { id: "native-push" } } }
        : { updateProjectV2ItemFieldValue: { projectV2Item: { id: "native-push" } } };
      jsonResponse(res, 200, { data });
    }, true, ["native-push"])), async () => {
      const result = await sync(pmRoot, { apply: true, push: true, ids: pushed.id });
      assert.equal((result.result as { pushed: number }).pushed, 1);
    });
    const afterPush = (await sdkGet(pushed.id, {}, { pmRoot })).item;
    assert.deepEqual(new Set(afterPush.tags), new Set([...expected.get(pushed.id)!, projectItemTag(REF, "native-push")]));
    assert.equal(boundaries.get(imported.id), 3);
    assert.equal(boundaries.get(pushed.id), 6, "push includes the live inventory refresh before attachment");
  });
});

test("two stale Projects push plans attach one card and write one tracker tag", async t => {
  const root = tracker(t);
  const id = create(root, "One draft");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const plans = [0, 1].map(() => buildProjectPushPlan([local], REF, [], undefined).entries[0]!);
  const nodes: BoardNode[] = [];
  const provider = board(nodes, (_req, res) => {
    const card = `draft-${nodes.length + 1}`;
    nodes.push(draft(card));
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: card } } } });
  });
  await withMockGithub((request, response, raw, base) => {
    const call = JSON.parse(raw) as GraphqlCall;
    if (call.query.includes("items(first:") && call.variables.cursor === null) {
      jsonResponse(response, 200, { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "page-two" } } } } });
    } else provider(request, response, raw, base);
  }, async server => {
    const outcomes = await Promise.all(plans.map(plan => applyPushEntry(plan, meta, REF, new Map([[id, local]]), root, "fixture", [])));
    assert.equal(nodes.length, 1, "Both plans began with an empty board, but only one may create a draft");
    assert.deepEqual(outcomes.map(result => result.steps.attachment.outcome).sort(), ["attached", "reused"]);
    assert.deepEqual(outcomes.map(result => result.steps.trackerTag.outcome).sort(), ["present", "written"]);
    assert.equal(server.requests.filter(request => request.body.includes('"cursor":"page-two"')).length, 2);
  });
  assert.deepEqual(items(root).find(item => item.id === id)?.tags, [projectItemTag(REF, "draft-1")]);
});

test("a stale tag does not block a replacement attachment from the live board", async t => {
  const root = tracker(t);
  const id = create(root, "Previously linked");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  const tag = projectItemTag(REF, "not-visible");
  await sdkUpdate(id, { addTags: [tag] }, { pmRoot: root });
  const cards: BoardNode[] = [];
  await withMockGithub(board(cards, (_req, res, raw) => {
    const { variables } = JSON.parse(raw) as GraphqlCall;
    cards.push({ id: "replacement", content: { __typename: "DraftIssue", body: variables.b } });
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "replacement" } } } });
  }, false), async server => {
    const preview = await captureStderr(() => sync(root, { push: true }));
    assert.match(preview.stderr.join("\n"), /add draft/);
    const result = await applyPushEntry(plan, meta, REF, new Map([[id, local]]), root, "fixture", []);
    assert.equal(result.changed, true);
    assert.equal(result.steps.trackerTag.outcome, "written");
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
  assert.deepEqual(items(root).find(item => item.id === id)?.tags, [projectItemTag(REF, "replacement")]);
});

test("a rejected Projects status reports the attached card and retry reuses it", async t => {
  const root = tracker(t);
  const id = create(root, "Retry status");
  const nodes: BoardNode[] = [];
  let rejectStatus = true;
  await withMockGithub(board(nodes, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("addProjectV2DraftIssue")) {
      nodes.push({ id: "attached", content: { __typename: "DraftIssue", title: "Retry status" } });
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "attached" } } } });
    } else if (rejectStatus) {
      jsonResponse(res, 429, { errors: [{ message: "Status refused" }] });
    } else {
      assert.equal(call.variables.i, "attached");
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "attached" } } } });
    }
  }), async server => {
    const first = (await sync(root, { push: true, apply: true })).result as {
      pushed: number; pushFailed: number; pushPartial: number; pushReceipts: Array<{
        pmId: string; cardId: string; outcome: string; attachment: { outcome: string }; status: { outcome: string }; trackerTag: { outcome: string };
      }>;
    };
    assert.deepEqual([first.pushed, first.pushFailed, first.pushPartial], [1, 1, 1]);
    const [receipt] = first.pushReceipts;
    assert.deepEqual([receipt.pmId, receipt.cardId, receipt.outcome], [id, "attached", "partial"]);
    assert.deepEqual([receipt.attachment.outcome, receipt.status.outcome, receipt.trackerTag.outcome], ["attached", "failed", "written"]);
    assert.deepEqual(items(root).find(item => item.id === id)?.tags, [projectItemTag(REF, "attached")]);
    rejectStatus = false;
    const retry = (await sync(root, { push: true, apply: true })).result as { pushReceipts: unknown[] };
    assert.deepEqual(retry.pushReceipts, [{
      pmId: id, cardId: "attached", outcome: "applied", attachment: { outcome: "reused" },
      status: { outcome: "updated" }, trackerTag: { outcome: "present" },
    }]);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, 2);
  });
});

test("a draft journal retains the acknowledged card across a tracker tag refusal", async t => {
  const root = tracker(t);
  const id = create(root, "Recover tag");
  const peer = create(root, "Competing claimant");
  const tag = projectItemTag(REF, "confirmed");
  const nodes: BoardNode[] = [];
  const key = createHash("sha256").update(JSON.stringify([REF.owner, REF.number, id])).digest("hex");
  const journal = path.join(resolvePmRoot(root, root), "runtime", "github-project-push", `${key}.json`);
  await withMockGithub(board(nodes, async (_req, res) => {
    nodes.push(draft("confirmed"));
    await sdkUpdate(peer, { addTags: [tag] }, { pmRoot: root });
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "confirmed" } } } });
  }, false), async server => {
    const args = { push: true, apply: true, ids: id };
    const first = (await sync(root, args)).result as { pushPartial: number; pushReceipts: [{ cardId: string; trackerTag: { outcome: string } }] };
    assert.equal(first.pushPartial, 1);
    assert.equal(first.pushReceipts[0].cardId, "confirmed");
    assert.equal(first.pushReceipts[0].trackerTag.outcome, "failed");
    assertDraftJournal(journal, "confirmed");
    await sdkUpdate(peer, { removeTags: [tag] }, { pmRoot: root });
    const retry = (await sync(root, args)).result as { pushReceipts: unknown[] };
    assert.deepEqual(retry.pushReceipts, [{ pmId: id, cardId: "confirmed", outcome: "applied",
      attachment: { outcome: "reused" }, status: { outcome: "skipped" }, trackerTag: { outcome: "written" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
  });
  assert.deepEqual(items(root).find(item => item.id === id)?.tags, [tag]);
  assert.equal(fs.existsSync(journal), false);
});

let projectsConsumerTarball: Buffer | undefined;

for (const launcher of ["npx", "bunx"] as const) {
  const availability = launcher === "bunx" ? spawnSync(launcher, ["--version"]) : undefined;
  const launcherMissing = (availability?.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  test(`packed npm and Bun consumers preserve Projects partial and total failure receipts (${launcher})`, {
    timeout: 300_000,
    skip: process.platform === "win32" ? "packed launcher fixture uses Unix npm and tar executables" :
      launcherMissing && "Bun is unavailable on PATH",
  }, async () => {
    if (availability) assert.equal(availability.status, 0, availability.error?.message ?? "bunx --version must succeed");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-consumer-"));
    const repository = path.resolve(import.meta.dirname, "..");
    await withPackedFixture(base, async ({ root, env }) => {
      /** Run local pack and extraction without contacting a registry or reading user credentials. */
      function setup(command: string, args: string[], cwd = repository) {
        const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      }
      if (!projectsConsumerTarball) {
        // Build in an isolated package directory so stale checkout output and parallel packs cannot affect this artifact.
        const packageRoot = path.join(base, "package");
        const dist = path.join(packageRoot, "dist");
        fs.mkdirSync(dist, { recursive: true });
        fs.writeFileSync(path.join(dist, "index.js"), 'throw new Error("Stale Projects consumer build");');
        setup("npm", ["run", "build", "--", "--outDir", dist]);
        const metadata = JSON.parse(fs.readFileSync(path.join(repository, "package.json"), "utf8")) as { files: string[] };
        // npm 10 may invoke prepare even with --ignore-scripts. The package's
        // own bootstrap recognizes npm pack and exits before touching the tracker.
        const stagingFiles = new Set(["package.json", "LICENSE", "scripts/prepare-merge-driver.ts", ...metadata.files]);
        for (const file of stagingFiles) {
          if (file.replace(/\/$/, "") === "dist") continue;
          fs.mkdirSync(path.dirname(path.join(packageRoot, file)), { recursive: true });
          fs.copyFileSync(path.join(repository, file), path.join(packageRoot, file));
        }
        const [{ filename }] = JSON.parse(setup("npm", ["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", base], packageRoot)) as [{ filename: string }];
        projectsConsumerTarball = fs.readFileSync(path.join(base, filename));
      }
      const archive = path.join(base, "projects-consumer.tgz");
      fs.writeFileSync(archive, projectsConsumerTarball);
      const pmRoot = path.join(root, ".agents", "pm");
      await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot, noExtensions: true });
      assert.equal(fs.existsSync(path.join(root, ".git")), false);
      const installed = path.join(pmRoot, "extensions", "pm-github");
      fs.mkdirSync(installed, { recursive: true });
      setup("tar", ["-xf", archive, "--strip-components=1", "-C", installed]);
      fs.symlinkSync(path.join(repository, "node_modules"), path.join(installed, "node_modules"), "dir");
      env.PATH = path.join(repository, "node_modules", ".bin") + path.delimiter + env.PATH;
      const launcherArgs = launcher === "bunx" ? ["--bun", "--no-install", "pm"] : ["--no-install", "pm"];
      for (const format of ["json", "toon"]) {
        const item = (await sdkCreate({ type: "Task", title: `Consumer ${launcher} ${format}` }, { pmRoot, noExtensions: true })).item;
        const cardId = `card-${launcher}-${format}`;
        await withMockGithub(board([], (_req, res, body) => {
          if (body.includes("addProjectV2DraftIssue")) {
            jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
          } else {
            jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Fixture Status refusal" }] });
          }
        }, true, [cardId]), async server => {
          const args = [...launcherArgs, "--path", pmRoot, "github", "project", "sync", "acme/5", "--push", "--apply", "--ids", item.id];
          if (format === "json") args.push("--json");
          const result = await boundedCli(launcher, args, repository, { ...env, PM_GITHUB_API_BASE: server.baseUrl }, 60_000);
          assert.equal(result.code, 0, result.stderr + result.stdout);
          const decoded = format === "json" ? JSON.parse(result.stdout) as unknown : decodeToon(result.stdout);
          const { pushed, pushPartial, pushReceipts } = decoded as { pushed: number; pushPartial: number; pushReceipts: unknown[] };
          assert.equal(pushed, 1);
          assert.equal(pushPartial, 1);
          const row = { pmId: item.id, cardId, outcome: "partial", attachment: { outcome: "attached" },
            status: { outcome: "failed", error: "Fixture Status refusal" }, trackerTag: { outcome: "written" } };
          assert.deepEqual(pushReceipts, [row]);
          assert.match(result.stderr, /1 partial/);
        });
        assert.deepEqual((await sdkGet(item.id, {}, { pmRoot })).item.tags, [projectItemTag(REF, cardId)]);
        const rejected = (await sdkCreate({ type: "Task", title: `Refused ${launcher} ${format}` }, { pmRoot, noExtensions: true })).item;
        await withMockGithub(board([], (_req, res) => {
          jsonResponse(res, 200, { data: null, errors: [{ type: "FORBIDDEN", message: "Fixture draft refused" }] });
        }, false), async server => {
          const args = [...launcherArgs, "--path", pmRoot, "github", "project", "sync", "acme/5", "--push", "--apply", "--ids", rejected.id];
          if (format === "json") args.push("--json");
          const result = await boundedCli(launcher, args, repository, { ...env, PM_GITHUB_API_BASE: server.baseUrl }, 60_000);
          assert.equal(result.code, 1, result.stderr + result.stdout);
          assert.equal(result.stdout, "");
          const block = result.stderr.match(format === "json" ? /^\{\r?\n[\s\S]*?^\}/m : /^  \{\r?\n[\s\S]*?^  \}/m);
          assert.ok(block, result.stderr);
          const error = JSON.parse(block[0]) as { details?: { pushReceipts: unknown[] }; pushReceipts?: unknown[] };
          assert.deepEqual((format === "json" ? error.details : error)?.pushReceipts, [{
            pmId: rejected.id, outcome: "failed", attachment: { outcome: "failed", error: "Fixture draft refused" },
            status: { outcome: "not_attempted" }, trackerTag: { outcome: "not_attempted" },
          }]);
        });
        assert.deepEqual((await sdkGet(rejected.id, {}, { pmRoot })).item.tags, []);
      }
    });
  });
}

test("an ambiguous Projects draft without a visible marker cannot be created twice", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
  const { item } = await sdkCreate({ type: "Task", title: "Uncertain draft" }, { pmRoot: root, noExtensions: true });
  await withMockGithub(board([], (_req, res) => jsonResponse(res, 503, {}), false), async server => {
    const run = () => sync(root, { apply: true, push: true, ids: item.id });
    await assert.rejects(run(), /1 unconfirmed/);
    const retry = await captureStderr(() => assert.rejects(run(), /1 unconfirmed/));
    assert.match(retry.stderr.join("\n"), /earlier draft attachment has no confirmed card ID/);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
  });
});

test("incomplete live Projects pagination cannot authorize an attachment", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-pagination-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
  const { item } = await sdkCreate({ type: "Task", title: "Do not attach" }, { pmRoot: root, noExtensions: true });
  const complete = board([], undefined, false);
  for (const pageInfo of [undefined, { hasNextPage: true }, { hasNextPage: true, endCursor: "loop" }]) {
    let reads = 0;
    await withMockGithub((req, res, raw, base) => {
      if (raw.includes("items(first:") && reads++ > 0) {
        jsonResponse(res, 200, { data: { node: { items: { nodes: [], pageInfo } } } });
      } else complete(req, res, raw, base);
    }, async server => {
      const probe = await captureStderr(() => assert.rejects(sync(root, { apply: true, push: true, ids: item.id }), /failed/));
      assert.match(probe.stderr.join("\n"), /inventory|pagination/);
      assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
    });
  }
});

/** Prepare a native Projects item and its isolated reservation path. */
async function journalFixture(t: TestContext, title: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
  const { item } = await sdkCreate({ type: "Task", title }, { pmRoot: root, noExtensions: true });
  const key = createHash("sha256").update(JSON.stringify([REF.owner, REF.number, item.id])).digest("hex");
  const journal = path.join(resolvePmRoot(root, root), "runtime", "github-project-push", `${key}.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  return { root, item, journal, run: () => sync(root, { apply: true, push: true, ids: item.id }) };
}

for (const observed of ["matching", "divergent", "wrong proof", "duplicate marker"] as const) {
  test(`Projects reconciles tagged drafts after a lost response (${observed})`, async t => {
    const { root, item, journal, run } = await journalFixture(t, "Recover a tagged draft");
    const nodes: BoardNode[] = [];
    await withMockGithub(board(nodes, (_req, res, raw) => {
      const { query, variables } = JSON.parse(raw) as GraphqlCall;
      if (query.includes("addProjectV2DraftIssue")) {
        const card = draft("recovered", "Todo", "todo");
        card.content!.body = variables.b;
        nodes.push(card);
        res.destroy();
      } else {
        assert.match(query, /updateProjectV2ItemFieldValue/);
        jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "recovered" } } } });
      }
    }), async server => {
      await assert.rejects(run(), /unconfirmed/);
      const tag = projectItemTag(REF, "recovered");
      await sdkUpdate(item.id, { addTags: [tag] }, { pmRoot: root });
      if (observed === "divergent") nodes[0]!.fieldValueByName = { optionId: "done", name: "Done" };
      if (observed === "wrong proof") nodes[0]!.content!.body = projectDraftBody(REF, item, "1".repeat(64));
      if (observed === "duplicate marker") nodes.push({ ...nodes[0], id: "copy" });
      if (observed === "wrong proof" || observed === "duplicate marker") {
        await assert.rejects(run(), observed === "wrong proof" ? /unconfirmed/ : /failed/);
        assert.ok(fs.existsSync(journal));
      } else {
        const result = (await run()).result as { pushed: number };
        assert.equal(result.pushed, observed === "divergent" ? 1 : 0);
        assert.equal(fs.existsSync(journal), false);
      }
      assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
      assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, observed === "divergent" ? 1 : 0);
      assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, [tag]);
    });
  });
}

for (const cleanupFails of [false, true]) {
  test(`Projects pre-dispatch reservation flush failure is fenced (cleanup fails=${cleanupFails})`, { skip: process.platform === "win32" }, async t => {
    const { journal, run } = await journalFixture(t, "Unsent draft");
    const open = fs.promises.open;
    const remove = fs.promises.rm;
    let fault = true;
    fs.promises.open = async (target, flags, mode) => {
      if (fault && target === path.dirname(journal) && fs.existsSync(journal)) {
        fault = false;
        throw new Error("Published reservation did not flush");
      }
      return open(target, flags, mode);
    };
    fs.promises.rm = async (target, options) => {
      if (cleanupFails && target === journal) throw new Error("Unsent reservation could not be removed");
      return remove(target, options);
    };
    try {
      await withMockGithub(board([], (_req, res) => {
        jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
      }, false), async server => {
        const failure = await captureStderr(() => assert.rejects(run(), /wrote nothing/));
        assert.match(failure.stderr.join("\n"), /Published reservation did not flush/);
        assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
        assert.equal(fs.existsSync(journal), cleanupFails);
        if (cleanupFails) {
          assert.match(failure.stderr.join("\n"), /Reservation cleanup failed/);
          await assert.rejects(run(), /unconfirmed/);
          assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
        } else {
          const result = (await run()).result as { pushed: number };
          assert.equal(result.pushed, 1);
          assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
        }
      });
    } finally { Object.assign(fs.promises, { open, rm: remove }); }
  });
}

test("Projects permits a fresh push after a reservation failed before publication", { skip: process.platform === "win32" }, async t => {
  const { journal, run } = await journalFixture(t, "Failed before publish");
  const link = fs.promises.link;
  let fault = true;
  fs.promises.link = async (source, target) => {
    if (fault && target === journal) {
      fault = false;
      throw new Error("Could not publish the reservation");
    }
    await link(source, target);
  };
  try {
    await withMockGithub(board([], (_req, res) => {
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
    }, false), async server => {
      const failure = await captureStderr(() => assert.rejects(run(), /wrote nothing/));
      assert.match(failure.stderr.join("\n"), /Could not publish the reservation/);
      assert.equal(fs.existsSync(journal), false);
      assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
      assert.equal(((await run()).result as { pushed: number }).pushed, 1);
      assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    });
  } finally { Object.assign(fs.promises, { link }); }
});

for (const live of ["stable", "removed", "reassigned"] as const) {
  test(`Projects set-status rechecks an untagged card before writing its tracker tag (${live})`, async t => {
    const { root, item, run } = await journalFixture(t, "Untagged issue");
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    const nodes = [{ ...issueCard("linked"), fieldValueByName: { name: "Done", optionId: "done" } }];
    let first = true;
    const provider = board(nodes, (_req, res, raw) => {
      const { query, variables } = JSON.parse(raw) as GraphqlCall;
      assert.match(query, /updateProjectV2ItemFieldValue/);
      assert.equal(variables.i, "linked");
      assert.equal(variables.o, "todo");
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "linked" } } } });
    });
    await withMockGithub((req, res, body, base) => {
      provider(req, res, body, base);
      if (first && body.includes("items(first:")) {
        first = false;
        if (live === "reassigned") nodes[0]!.content = issueCard("linked", 8).content;
        if (live === "removed") nodes.length = 0;
      }
    }, async server => {
      if (live === "stable") {
        const { result } = await run();
        const { pushReceipts } = result as { pushReceipts: Array<{ status: { outcome: string }; trackerTag: { outcome: string } }> };
        assert.deepEqual(pushReceipts.map(row => [row.status.outcome, row.trackerTag.outcome]), [["updated", "written"]]);
      } else await assert.rejects(run(), /wrote nothing/);
      const inventory = server.requests.filter(request => request.body.includes("items(first:"));
      assert.equal(inventory.length, live === "stable" ? 3 : 2);
      const boundary = server.requests.findIndex(request => request.body.includes("VerifyProjectBinding"));
      if (live === "stable") assert.ok(server.requests.indexOf(inventory[2]!) < boundary);
      else assert.equal(boundary, -1);
      const mutations = server.requests.filter(request => request.body.includes("mutation"));
      assert.equal(mutations.length, live === "stable" ? 1 : 0);
    });
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, live === "stable" ? [projectItemTag(REF, "linked")] : []);
  });
}

for (const drift of [false, true]) {
  test(`Projects link-card does not report unscheduled divergent Status as unchanged (drift=${drift})`, async t => {
    const { root, item, run } = await journalFixture(t, "Repair missing tracker tag");
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    const nodes = [{ ...issueCard("linked"), fieldValueByName: { name: "Todo", optionId: "todo" } }];
    let first = true;
    const provider = board(nodes);
    await withMockGithub((req, res, body, base) => {
      provider(req, res, body, base);
      if (first && body.includes("items(first:")) {
        first = false;
        if (drift) nodes[0]!.fieldValueByName = { name: "Done", optionId: "done" };
      }
    }, async server => {
      const result = (await run()).result as { pushReceipts: Array<{ status: { outcome: string }; trackerTag: { outcome: string } }> };
      assert.deepEqual(result.pushReceipts.map(row => [row.status.outcome, row.trackerTag.outcome]), [[drift ? "skipped" : "unchanged", "written"]]);
      assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
    });
  });
}

test("a confirmed Projects journal settles on a tagged no-op", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Previously tagged");
  const tag = projectItemTag(REF, "settled");
  await sdkUpdate(item.id, { addTags: [tag] }, { pmRoot: root });
  fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: "settled" }));
  await withMockGithub(board([draft("settled", "Todo", "todo")]), async server => {
    const { result } = await run();
    assert.equal((result as { pushed: number }).pushed, 0);
    assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
  });
  assert.equal(fs.existsSync(journal), false);
});

for (const scenario of ["board changed", "missing card", "new issue owner", "invalid record"] as const) {
  test(`Projects draft recovery refuses a ${scenario} before a provider write`, async t => {
    const { root, item, journal, run } = await journalFixture(t, "Retained intent");
    fs.writeFileSync(journal, JSON.stringify({ boardId: scenario === "invalid record" ? 9 : scenario === "board changed" ? "obsolete" : "board",
      cardId: scenario === "missing card" ? "missing" : "confirmed" }));
    if (scenario === "new issue owner") await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    await withMockGithub(board([draft("confirmed")]), async server => {
      const probe = await captureStderr(() => assert.rejects(run(), /failed/));
      const messages = {
        "board changed": /board changed/,
        "missing card": /confirmed draft card is missing/,
        "new issue owner": /no longer belongs to an unowned tracker item/,
        "invalid record": /journal is invalid/,
      };
      assert.match(probe.stderr.join("\n"), messages[scenario]);
      assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
    });
    assert.equal(fs.existsSync(journal), true);
  });
}

test("a definitive GraphQL draft refusal survives a journal cleanup failure", async t => {
  const { journal, run } = await journalFixture(t, "Correctable refusal");
  const remove = fs.promises.rm;
  let refused = false;
  const mocked = t.mock.method(fs.promises, "rm", async (file: Parameters<typeof remove>[0], opts?: Parameters<typeof remove>[1]) => {
    if (String(file) === journal && refused) throw new Error("Fixture cannot remove the refusal");
    await remove(file, opts);
  });
  await withMockGithub(board([], (_req, res) => {
    if (!refused) {
      refused = true;
      jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Draft refused" }] });
    } else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
  }, false), async server => {
    await assert.rejects(run(), /wrote nothing/);
    assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), { boardId: "board", refused: true });
    mocked.mock.restore();
    const { result } = await run();
    assert.equal((result as { pushed: number }).pushed, 1);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 2);
  });
  assert.equal(fs.existsSync(journal), false);
});

test("Projects attachment still reports confirmed tag and card if journal settlement fails", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Cleanup failure");
  const remove = fs.promises.rm;
  const mocked = t.mock.method(fs.promises, "rm", async (file: Parameters<typeof remove>[0], opts?: Parameters<typeof remove>[1]) => {
    if (String(file) === journal) throw new Error("Fixture cannot remove the confirmation");
    await remove(file, opts);
  });
  await withMockGithub(board([], (_req, res) => {
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
  }, false), async () => {
    const { result } = await run();
    const receipt = result as { pushed: number; pushPartial: number; pushReceipts: [{ cleanupError: string }] };
    assert.deepEqual([receipt.pushed, receipt.pushPartial], [1, 1]);
    assert.match(receipt.pushReceipts[0].cleanupError, /cleanup deferred.*cannot remove/);
  });
  mocked.mock.restore();
  assert.ok((await sdkGet(item.id, {}, { pmRoot: root })).item.tags?.includes(projectItemTag(REF, "created")));
  assertDraftJournal(journal, "created");
});

for (const refused of [false, true]) {
  test(`Projects push retains ${refused ? "the provider refusal" : "confirmed steps"} when the workspace lease fails to release`, async t => {
    const { root, item } = await journalFixture(t, "Completed draft");
    const pmRoot = resolvePmRoot(root, root);
    const settings = await readSettings(pmRoot);
    const local = (await sdkGet(item.id, {}, { pmRoot })).item;
    const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
    const entry = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
    await withMockGithub(board([], (_req, res) => {
      if (refused) jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Fixture draft refused" }] });
      else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
    }, false), () => runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionServices({ overrides: [{ layer: "project", name: "fixture-lease-release", service: "lock_acquire",
        run: async ({ payload }) => {
          const { id, owner } = payload as { id?: string; owner?: string };
          if (id !== "github-ownership" || owner === "fixture") return { handled: false };
          const lease = await acquireLockLease(pmRoot, id, settings.locks.ttl_seconds, "fixture", false, false, settings.locks.wait_ms);
          return { handled: true, result: { ...lease, release: async () => {
            await lease.release();
            throw new Error("Fixture workspace lease failed to release");
          } } };
        },
      }] });
      const result = await applyPushEntry(entry, meta, REF, new Map([[item.id, local]]), pmRoot, "fixture", []);
      assert.equal(result.changed, !refused);
      if (refused) {
        assert.deepEqual(result.steps.attachment, { outcome: "failed", error: "Fixture draft refused" });
        assert.match(result.error!, /Fixture draft refused.*Fixture workspace lease failed to release/);
      } else {
        assert.deepEqual(result.steps.attachment, { outcome: "attached" });
        assert.deepEqual(result.steps.trackerTag, { outcome: "written" });
      }
      assert.match(result.steps.cleanupError!, /workspace lease release failed/);
    }));
  });
}

test("Projects push refuses an unreadable reservation directory before attachment", async t => {
  const { journal, run } = await journalFixture(t, "Unreadable reservations");
  const dir = path.dirname(journal);
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, "Not a directory");
  await withMockGithub(board([]), async server => {
    await assert.rejects(run(), /Could not read Projects draft recovery directory/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("Projects does not offer or adopt a marker without a trusted local attempt", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Legacy draft");
  const existing: BoardNode = { id: "legacy", content: { __typename: "DraftIssue", title: item.title, body: projectDraftBody(REF, item) } };
  await withMockGithub(board([existing], undefined, false), async server => {
    const { result } = await sync(root, { push: true, ids: item.id });
    const { push } = result as { push: { actionable: number; blocked: Array<{ pmId: string; cardId: string; reason: string }> } };
    assert.equal(push.actionable, 0);
    assert.equal(push.blocked.length, 1);
    assert.deepEqual([push.blocked[0]!.pmId, push.blocked[0]!.cardId], [item.id, "legacy"]);
    assert.match(push.blocked[0]!.reason, /trusted local attempt/);
    await assert.rejects(run(), error => {
      assert.ok(error instanceof PmCliError);
      assert.match(error.message, /unconfirmed/);
      const receipts = error.context.details?.pushReceipts as [{ attachment: { outcome: string; error: string }; trackerTag: { outcome: string } }];
      assert.equal(receipts[0].attachment.outcome, "unknown");
      assert.match(receipts[0].attachment.error, /does not match a trusted local attempt/);
      assert.equal(receipts[0].trackerTag.outcome, "not_attempted");
      return true;
    });
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.equal(fs.existsSync(journal), false);
});

for (const json of [true, false]) {
  test(`Projects total failure keeps per-step receipts in ${json ? "JSON" : "default"} mode error context`, async t => {
    const { root, item, journal } = await journalFixture(t, "Definitively refused");
    const ext = await harness;
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => withMockGithub(board([], (_req, res) => {
      jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Draft refused" }] });
    }, false), async () => {
      await assert.rejects(ext.runCommand({
        command: "github project sync", args: ["acme/5"], options: { apply: true, push: true, ids: item.id },
        pmRoot: root, global: { json },
      }), error => {
        assert.ok(error instanceof PmCliError);
        assert.equal(error.context.code, "project_apply_failed");
        assert.deepEqual(error.context.details?.pushReceipts, [{
          pmId: item.id, outcome: "failed",
          attachment: { outcome: "failed", error: "Draft refused" },
          status: { outcome: "not_attempted" }, trackerTag: { outcome: "not_attempted" },
        }]);
        return true;
      });
    }));
    assert.equal(fs.existsSync(journal), false);
  });
}

for (const path of [undefined, ["addProjectV2DraftIssue"]]) {
  test(`Projects null-data refusal ${path ? "with a path stays uncertain" : "without a path permits a new attempt"}`, async t => {
    const { journal, run } = await journalFixture(t, "GraphQL refusal envelope");
    let attempts = 0;
    await withMockGithub(board([], (_req, res) => {
      if (++attempts === 1) jsonResponse(res, 200, { data: null, errors: [{ type: "FORBIDDEN", message: "Draft refused", path }] });
      else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
    }, false), async server => {
      await assert.rejects(run(), path ? /unconfirmed/ : /wrote nothing/);
      assert.equal(fs.existsSync(journal), Boolean(path));
      if (path) await assert.rejects(run(), /unconfirmed/);
      else {
        const { result } = await run();
        assert.equal((result as { pushed: number }).pushed, 1);
      }
      assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, path ? 1 : 2);
    });
  });
}

test("Projects retains a reservation when the complete board has no matching attempt proof", async t => {
  const { item, journal, run } = await journalFixture(t, "Unconfirmed draft");
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, (_req, res, raw) => {
    const call = JSON.parse(raw) as GraphqlCall;
    assert.match(call.query, /addProjectV2DraftIssue/);
    nodes.push({ id: "uncertain", content: { __typename: "DraftIssue", title: item.title, body: call.variables.b } });
    jsonResponse(res, 503, {});
  }, false), async server => {
    await assert.rejects(run(), /unconfirmed/);
    const intent = JSON.parse(fs.readFileSync(journal, "utf8")) as { boardId: string; proof: string };
    assert.match(intent.proof, /^[a-f0-9]{64}$/);
    fs.writeFileSync(journal, JSON.stringify({ ...intent, proof: intent.proof.replace(/^./, char => char === "0" ? "1" : "0") }));
    const retry = await captureStderr(() => assert.rejects(run(), /unconfirmed/));
    assert.match(retry.stderr.join("\n"), /does not match a trusted local attempt/);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    assert.ok(fs.existsSync(journal));
  });
});

for (const drift of ["missing tag", "changed issue owner"] as const) {
  test(`Projects draft settlement retains the acknowledgement after ${drift}`, async t => {
    const { root, item, journal, run } = await journalFixture(t, "Settlement drift");
    const id = "confirmed";
    await withMockGithub(board([], async (_req, res, raw) => {
      const call = JSON.parse(raw) as GraphqlCall;
      if (call.query.includes("addProjectV2DraftIssue")) {
        jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id } } } });
      } else {
        assert.match(call.query, /updateProjectV2ItemFieldValue/);
        if (drift === "missing tag") await sdkUpdate(item.id, { removeTags: [projectItemTag(REF, id)] }, { pmRoot: root });
        else await own(root, item.id, "https://github.com/acme/widgets/issues/7");
        jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id } } } });
      }
    }, true, [id]), async () => {
      const { result } = await run();
      const receipt = result as { pushPartial: number; pushReceipts: [{ status: { outcome: string }; cleanupError: string }] };
      assert.equal(receipt.pushPartial, 1);
      assert.equal(receipt.pushReceipts[0].status.outcome, "updated");
      assert.match(receipt.pushReceipts[0].cleanupError, drift === "missing tag" ? /missing its tracker tag/ : /different tracker owner/);
      assertDraftJournal(journal, id);
    });
  });
}

test("Projects reports opaque and duplicate complete board inventory without requesting attachment", async t => {
  const { root, item, run } = await journalFixture(t, "Known issue");
  await own(root, item.id, "https://github.com/acme/widgets/issues/7");
  for (const nodes of [[{ id: "opaque", content: null }], [draft("duplicate"), draft("duplicate")]]) {
    await withMockGithub(board(nodes, undefined, false), async server => {
      const probe = await captureStderr(() => assert.rejects(run(), /failed/));
      assert.match(probe.stderr.join("\n"), /incomplete.*board inventory|duplicate card ID/);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
  }
});

test("Projects reports the accepted draft when the confirmed reservation cannot be saved", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Acknowledged before local failure");
  await withMockGithub(board([], (_req, res) => {
    fs.renameSync(journal, `${journal}.retained`);
    fs.mkdirSync(journal);
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
  }, false), async () => {
    const { result } = await run();
    const receipt = result as { pushed: number; pushPartial: number; pushReceipts: [{ cardId: string; cleanupError: string }] };
    assert.deepEqual([receipt.pushed, receipt.pushPartial, receipt.pushReceipts[0].cardId], [1, 1, "created"]);
    assert.match(receipt.pushReceipts[0].cleanupError, /Could not record the confirmed Projects draft/);
  });
  assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
  assert.ok(fs.existsSync(`${journal}.retained`));
});

test("Projects fences a different tracker tag introduced after draft creation", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Concurrent tracker tag");
  const otherTag = projectItemTag(REF, "other");
  await withMockGithub(board([], async (_req, res) => {
    await sdkUpdate(item.id, { addTags: [otherTag] }, { pmRoot: root });
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
  }, false), async () => {
    const { result, stderr } = await captureStderr(run);
    assert.equal((result.result as { pushPartial: number }).pushPartial, 1);
    assert.match(stderr.join("\n"), /board tag points to another card/);
  });
  assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, [otherTag]);
  assertDraftJournal(journal, "created");
});

test("Projects does not reach GitHub if the workspace lease cannot fence the action", async t => {
  const { root, item } = await journalFixture(t, "Do not attach without the lease");
  const pmRoot = resolvePmRoot(root, root);
  const local = (await sdkGet(item.id, {}, { pmRoot })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const entry = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  const settings = await readSettings(pmRoot);
  const held = await acquireLockLease(pmRoot, "github-ownership", settings.locks.ttl_seconds, "fixture", false, false, 0);
  try { await withMockGithub(board([]), async server => {
    const result = await applyPushEntry(entry, meta, REF, new Map([[item.id, local]]), pmRoot, "fixture", []);
    assert.deepEqual([result.changed, result.steps.attachment.outcome], [false, "failed"]);
    assert.match(result.steps.attachment.error!, /locked|lease|fixture/i);
    assert.equal(server.requests.length, 0);
  }); } finally { await held.release(); }
});

test("Projects blocks attachment when the live board query reports partial errors", async t => {
  const { run } = await journalFixture(t, "Incomplete provider read");
  let reads = 0;
  const complete = board([], undefined, false);
  await withMockGithub((req, res, raw, base) => {
    if (raw.includes("items(first:") && reads++ > 0) {
      jsonResponse(res, 200, { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: false } } } },
        errors: [{ message: "Inventory incomplete" }] });
    } else complete(req, res, raw, base);
  }, async server => {
    const probe = await captureStderr(() => assert.rejects(run(), /failed/));
    assert.match(probe.stderr.join("\n"), /Could not verify the complete Projects board inventory/);
    assert.equal(server.requests.some(request => request.body.includes("mutation")), false);
  });
});

test("Projects shares already-retained tracker tags without claiming a second native write", async t => {
  const { root, item, run } = await journalFixture(t, "Already tagged by peer");
  await withMockGithub(board([], async (_req, res) => {
    await sdkUpdate(item.id, { addTags: [projectItemTag(REF, "created")] }, { pmRoot: root });
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "created" } } } });
  }, false), async () => {
    const { result } = await run();
    const receipt = result as { pushed: number; pushReceipts: [{ trackerTag: { outcome: string } }] };
    assert.equal(receipt.pushed, 1);
    assert.equal(receipt.pushReceipts[0].trackerTag.outcome, "present");
  });
});

test("Projects attachment keeps both a lost Status response and a refused tracker tag visible", async t => {
  const { root, item, run } = await journalFixture(t, "Issue with two failed steps");
  await own(root, item.id, "https://github.com/acme/widgets/issues/7");
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, async (_req, res, raw) => {
    const { query } = JSON.parse(raw) as GraphqlCall;
    if (query.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue" } } } });
    } else if (query.includes("addProjectV2ItemById")) {
      nodes.push(issueCard("created"));
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: "created" } } } });
    } else {
      assert.match(query, /updateProjectV2ItemFieldValue/);
      await mutateItem({ pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
        delete document.metadata.github_url;
        return { changedFields: ["github_url"] };
      } });
      jsonResponse(res, 503, {});
    }
  }), async () => {
    const { result } = await run();
    const receipt = result as { pushPartial: number; pushReceipts: [{ status: { outcome: string }; trackerTag: { outcome: string } }]; writeFailures: [{ message: string }] };
    assert.deepEqual([receipt.pushPartial, receipt.pushReceipts[0].status.outcome, receipt.pushReceipts[0].trackerTag.outcome], [1, "unknown", "failed"]);
    assert.match(receipt.writeFailures[0].message, /Status write is unconfirmed.*linked but tag write failed/);
  });
  assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
});

test("Projects refuses unreadable reservation bytes even when live inventory is complete", async t => {
  const { journal, run } = await journalFixture(t, "Unreadable reservation");
  fs.mkdirSync(journal);
  await withMockGithub(board([]), async server => {
    await assert.rejects(run(), /failed/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("an ordinary Projects no-op needs neither a reservation nor a provider call", async t => {
  const { root, item } = await journalFixture(t, "Existing synchronized draft");
  const pmRoot = resolvePmRoot(root, root);
  const local = (await sdkGet(item.id, {}, { pmRoot })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const entry = buildProjectPushPlan([local], REF, [], undefined, { addMissing: false }).entries[0]!;
  await withMockGithub(board([]), async server => {
    const result = await applyPushEntry(entry, meta, REF, new Map([[item.id, local]]), pmRoot, "fixture", []);
    assert.equal(result.changed, false);
    assert.equal(result.error, undefined);
    assert.equal(server.requests.length, 0);
  });
});

test("Projects clears a definite refusal without creating a card when additions are disabled", async t => {
  const { root, item, journal } = await journalFixture(t, "Keep additions disabled");
  fs.writeFileSync(journal, JSON.stringify({ boardId: "board", refused: true }));
  await withMockGithub(board([]), async server => {
    const { result } = await sync(root, { apply: true, push: true, ids: item.id, "no-add-missing": true });
    assert.equal((result as { pushed: number }).pushed, 0);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.equal(fs.existsSync(journal), false);
});

test("Projects preview stops on an unusable cursor without granting write authority", async t => {
  const { root, item, run } = await journalFixture(t, "Partial preview");
  const baseBoard = board([], undefined, false);
  await withMockGithub((req, res, raw, base) => {
    if (raw.includes("items(first:")) {
      jsonResponse(res, 200, { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: true } } } } });
    } else baseBoard(req, res, raw, base);
  }, async server => {
    const { result } = await sync(root, { push: true, ids: item.id });
    assert.equal((result as { push: { actionable: number } }).push.actionable, 1);
    const refused = await captureStderr(() => assert.rejects(run(), /failed/));
    assert.match(refused.stderr.join("\n"), /pagination did not complete/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("Projects labels an empty typed refusal without inventing a confirmed draft", async t => {
  const { journal, run } = await journalFixture(t, "Blank provider refusal");
  await withMockGithub(board([], (_req, res) => {
    jsonResponse(res, 200, { data: null, errors: [{ type: "FORBIDDEN", message: " " }] });
  }, false), () => assert.rejects(run(), error => {
    assert.ok(error instanceof PmCliError);
    assert.match(error.message, /wrote nothing/);
    assert.match(error.context.verification_errors?.join("\n") ?? "", /addProjectV2DraftIssue returned no item id/);
    return true;
  }));
  assert.equal(fs.existsSync(journal), false);
});

test("Projects reuses verified reservations for a native document without a tags field", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Legacy item with omitted tags");
  await mutateItem({ pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
    assert.equal(Reflect.deleteProperty(document.metadata, "tags"), true);
    return { changedFields: ["tags"] };
  } });
  fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: "confirmed" }));
  await withMockGithub(board([draft("confirmed")], undefined, false), async server => {
    const { result } = await run();
    const { pushReceipts } = result as { pushReceipts: [{ cardId: string; attachment: { outcome: string }; trackerTag: { outcome: string } }] };
    assert.deepEqual([pushReceipts[0].cardId, pushReceipts[0].attachment.outcome, pushReceipts[0].trackerTag.outcome], ["confirmed", "reused", "written"]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, "confirmed")]);
  assert.equal(fs.existsSync(journal), false);
});

test("Projects refuses a stale draft when native issue ownership appears during replan", async t => {
  const { root, item, run } = await journalFixture(t, "Curated becomes issue-owned");
  let reads = 0;
  const baseBoard = board([], undefined, false);
  await withMockGithub(async (req, res, raw, base) => {
    if (raw.includes("items(first:") && ++reads === 2) await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    baseBoard(req, res, raw, base);
  }, async server => {
    const probe = await captureStderr(() => assert.rejects(run(), /wrote nothing/));
    assert.match(probe.stderr.join("\n"), /current owner changed to acme\/widgets#7/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

for (const deleted of [false, true]) {
  test(`Projects refuses Status if the native ${deleted ? "item" : "tag"} disappears during the board re-read`, async t => {
    const { root, item, run } = await journalFixture(t, "Native tag retires before Status");
    const tag = projectItemTag(REF, "linked");
    await sdkUpdate(item.id, { addTags: [tag] }, { pmRoot: root });
    const baseBoard = board([draft("linked")]);
    const expected = deleted ? /Tracker item is missing after planning/ : /tracker tag for the Projects card is missing/;
    await withMockGithub(async (req, res, raw, base) => {
      if (raw.includes("nodes(ids:")) {
        if (deleted) await sdkDelete(item.id, { message: "Peer deleted attached item" }, { pmRoot: root });
        else await sdkUpdate(item.id, { removeTags: [tag] }, { pmRoot: root });
      }
      baseBoard(req, res, raw, base);
    }, async server => {
      const probe = await captureStderr(async () => {
        if (deleted) {
          const { result } = await run();
          const { refusals } = result as { refusals: Array<{ outcome: string; message: string }> };
          assert.equal(refusals[0]?.outcome, "conflict_newer_native_edit");
          assert.match(refusals[0]!.message, expected);
        } else {
          await assert.rejects(run(), error => {
            assert.ok(error instanceof PmCliError);
            assert.match(error.context.verification_errors?.join("\n") ?? "", expected);
            return true;
          });
        }
      });
      assert.match(probe.stderr.join("\n"), expected);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
    if (deleted) await assert.rejects(sdkGet(item.id, {}, { pmRoot: root }), /was deleted/);
    else assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
  });
}

test("Projects skips a stable no-op and receipts a newly visible card with no write", async t => {
  const { root, item } = await journalFixture(t, "Stale unlinked plan");
  const stable = (await sdkCreate({ type: "Task", title: "Already aligned", tags: projectItemTag(REF, "stable") }, { pmRoot: root, noExtensions: true })).item;
  const nodes = [draft("stable", "Todo", "todo")];
  const baseBoard = board(nodes);
  let reads = 0;
  await withMockGithub(async (req, res, raw, base) => {
    if (raw.includes("items(first:") && ++reads === 2) {
      nodes.push(draft("reused", "Todo", "todo"));
      await sdkUpdate(item.id, { addTags: [projectItemTag(REF, "reused")] }, { pmRoot: root });
    }
    baseBoard(req, res, raw, base);
  }, async server => {
    const { result } = await sync(root, { apply: true, push: true, ids: `${item.id},${stable.id}` });
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{
      pmId: item.id, cardId: "reused", outcome: "unchanged", attachment: { outcome: "reused" },
      status: { outcome: "skipped" }, trackerTag: { outcome: "present" },
    }]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("Projects preview describes a tag-only repair without a provider write", async t => {
  const { root, item } = await journalFixture(t, "Existing issue card");
  await own(root, item.id, "https://github.com/acme/widgets/issues/7");
  const linked: BoardNode = { ...draft("existing", "Todo", "todo"), content: { __typename: "Issue", number: 7, title: "Issue", repository: { nameWithOwner: "acme/widgets" } } };
  await withMockGithub(board([linked]), async server => {
    const preview = await captureStderr(() => sync(root, { push: true, ids: item.id }));
    assert.match(preview.stderr.join("\n"), /link card existing/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
});

for (const change of ["removed", "reassigned", "after write"] as const) {
  test(`Projects tag binding notices a card ${change}`, async t => {
    const { root, item, run } = await journalFixture(t, "Native repair");
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    await sdkUpdate(item.id, { addTags: ["keep"] }, { pmRoot: root });
    const native = (await sdkGet(item.id, {}, { pmRoot: root })).item;
    const initial = issueCard("initial");
    const nodes = [initial];
    const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
    const plan = buildProjectPushPlan([native], REF, [{ id: "initial", content: { typename: "Issue", number: 7, title: "", repo: "acme/widgets" } }], undefined).entries[0]!;
    const provider = board(nodes, undefined, false);
    let lookups = 0;
    await withMockGithub(async (req, res, body, base) => {
      const call = JSON.parse(body) as GraphqlCall;
      if (call.query.includes("VerifyProjectBinding") && call.variables.card === initial.id) {
        lookups++;
        const tags = (await sdkGet(item.id, {}, { pmRoot: root })).item.tags!;
        assert.equal(tags.includes(projectItemTag(REF, "initial")), lookups > 1, "targeted reads straddle the native write");
        const visible = change === "reassigned" ? [issueCard("initial", 8)] : change === "after write" && lookups === 1 ? nodes : [];
        jsonResponse(res, 200, projectBindingResponse("initial", meta, visible));
        return;
      }
      provider(req, res, body, base);
    }, async server => {
      const result = await applyPushEntry(plan, meta, REF, new Map([[item.id, native]]), root, "fixture", []);
      assert.equal(result.outcome, "unconfirmed");
      assert.equal(result.steps.trackerTag.outcome, "unknown");
      assert.match(result.error!, /missing, inaccessible, or wraps different content/);
      assert.equal(lookups, change === "after write" ? 2 : 1);
      if (change !== "after write") {
        assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, ["keep"]);
      } else {
        assert.deepEqual(new Set((await sdkGet(item.id, {}, { pmRoot: root })).item.tags), new Set(["keep", projectItemTag(REF, "initial")]));
        nodes.splice(0, 1, issueCard("replacement"));
        const retry = (await run()).result as { pushReceipts: Array<{ cardId: string; trackerTag: { outcome: string } }> };
        assert.deepEqual(retry.pushReceipts.map(row => [row.cardId, row.trackerTag.outcome]), [["replacement", "written"]]);
        assert.deepEqual(new Set((await sdkGet(item.id, {}, { pmRoot: root })).item.tags), new Set(["keep", projectItemTag(REF, "replacement")]));
      }
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
  });
}

test("Projects replaces a removed tagged draft while retaining an unconfirmed receipt", async t => {
  const { root, item, journal, run } = await journalFixture(t, "Draft removed after native write");
  const nodes: BoardNode[] = [];
  let attachments = 0;
  let reads = 0;
  const provider = board(nodes, (_req, res, body) => {
    const { variables } = JSON.parse(body) as GraphqlCall;
    const id = `draft-${++attachments}`;
    nodes.push({ id, content: { __typename: "DraftIssue", id: `content-${id}`, body: variables.b } });
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id } } } });
  }, false);
  await withMockGithub((req, res, body, base) => {
    if (body.includes("VerifyProjectBinding") && ++reads === 2) {
      nodes.length = 0;
      jsonResponse(res, 200, { data: { node: null } });
    } else provider(req, res, body, base);
  }, async () => {
    const first = (await run()).result as { pushReceipts: Array<{ outcome: string; trackerTag: { outcome: string } }> };
    assert.deepEqual(first.pushReceipts.map(row => [row.outcome, row.trackerTag.outcome]), [["partial", "unknown"]]);
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, "draft-1")]);
    assert.equal(JSON.parse(fs.readFileSync(journal, "utf8")).cardId, "draft-1");
    const second = (await run()).result as typeof first;
    assert.deepEqual(second.pushReceipts.map(row => [row.outcome, row.trackerTag.outcome]), [["applied", "written"]]);
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, "draft-2")]);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(attachments, 2);
  });
});

test("Projects CLI cannot disregard a missing tag from a partial inventory", async t => {
  const { root, item, run } = await journalFixture(t, "Both cards still live");
  await sdkUpdate(item.id, { addTags: [projectItemTag(REF, "visible"), projectItemTag(REF, "omitted")] }, { pmRoot: root });
  const provider = board([draft("visible"), draft("omitted")]);
  let reads = 0;
  await withMockGithub((req, res, raw, base) => {
    if (raw.includes("items(first:") && [1, 3].includes(++reads)) {
      jsonResponse(res, 200, { data: { node: { items: { nodes: [draft("visible")], pageInfo: { hasNextPage: false } } } },
        errors: [{ message: "Incomplete board inventory" }] });
    } else provider(req, res, raw, base);
  }, async server => {
    const preview = (await sync(root, { push: true, ids: item.id })).result as { push: { blocked: Array<{ pmId: string }> } };
    assert.deepEqual(preview.push.blocked.map(entry => entry.pmId), [item.id]);
    await assert.rejects(run(), /wrote nothing|confirmed no writes/);
    assert.equal(reads, 5);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("Projects SDK only changes a tagged card Status after verifying omitted tags", async t => {
  const { root, item } = await journalFixture(t, "Selected tagged card");
  await sdkUpdate(item.id, { addTags: [projectItemTag(REF, "visible"), projectItemTag(REF, "omitted")] }, { pmRoot: root });
  const current = (await sdkGet(item.id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const,
    statusField: { id: "status", name: "Status", options: OPTIONS } };
  const partial = [{ id: "visible", statusName: "Done", statusOptionId: "done", content: { typename: "DraftIssue" as const, title: "Visible" } }];
  const plan = buildProjectPushPlan([current], REF, partial, meta.statusField).entries[0]!;
  assert.equal(plan.action, "set-status");
  await withMockGithub(board([draft("visible"), draft("omitted")]), async server => {
    const result = await applyPushEntry(plan, meta, REF, new Map([[item.id, current]]), root, "fixture", partial);
    assert.match(result.error!, /Multiple project cards claim the same tracker item/);
    assert.equal(result.changed, false);
    assert.equal(server.requests.filter(request => request.body.includes("items(first:")).length, 1);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

for (const [drift, diagnostic] of [
  ["restored tag", /previously missing is now live/],
  ["duplicate issue", /Multiple project cards wrap the same GitHub issue/],
  ["inventory failure", /Could not verify the Projects tag's board inventory/],
  ["card removal", /Projects card is missing from the complete live board/],
] as const) {
  test(`Projects locked tag write refuses a late ${drift}`, async t => {
    const { root, item, run } = await journalFixture(t, "Racing binding");
    const originalTags = drift === "restored tag" ? [projectItemTag(REF, "competing")] : [];
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    if (originalTags.length) await sdkUpdate(item.id, { addTags: originalTags }, { pmRoot: root });
    const nodes = [issueCard("intended")];
    const provider = board(nodes, undefined, false);
    let observations = 0;
    await withMockGithub((req, res, raw, base) => {
      if (raw.includes("items(first:") && ++observations === (originalTags.length ? 4 : 3)) {
        if (drift === "inventory failure") {
          jsonResponse(res, 422, { errors: [{ message: "Failed to verify inventory" }] });
          return;
        }
        if (drift === "card removal") nodes.length = 0;
        else nodes.push(drift === "restored tag" ? draft("competing") : issueCard("competing"));
      }
      provider(req, res, raw, base);
    }, async server => {
      const probe = await captureStderr(() => assert.rejects(run(), /wrote nothing|confirmed no writes/));
      assert.match(probe.stderr.join("\n"), diagnostic);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, originalTags);
  });
}

for (const partial of [false, true]) {
  test(`Projects targeted lookup does not accept a provider failure (partial=${partial})`, async t => {
    const { root, item, run } = await journalFixture(t, "Lookup failure");
    await own(root, item.id, "https://github.com/acme/widgets/issues/7");
    const nodes = [issueCard("target")];
    const provider = board(nodes, undefined, false);
    await withMockGithub((req, res, raw, base) => {
      if (!raw.includes("VerifyProjectBinding")) { provider(req, res, raw, base); return; }
      jsonResponse(res, partial ? 200 : 422, {
        ...(partial ? projectBindingResponse("target", { id: "board" }, nodes) : {}),
        errors: [{ message: "Failed to verify content" }],
      });
    }, async server => {
      const probe = await captureStderr(() => assert.rejects(run(), /unconfirmed/));
      assert.match(probe.stderr.join("\n"), partial ? /missing, inaccessible, or wraps different content/ : /Could not verify the Projects card binding.*HTTP 422/);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags, []);
  });
}

for (const drift of ["missing", "different proof"] as const) {
  test(`Projects retained tagged draft refuses a late ${drift} before retry`, async t => {
    const { root, item, journal } = await journalFixture(t, "Previously confirmed");
    await sdkUpdate(item.id, { addTags: [projectItemTag(REF, "target")] }, { pmRoot: root });
    const native = (await sdkGet(item.id, {}, { pmRoot: root })).item;
    const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
    const seen = [{ id: "target", content: { typename: "DraftIssue" as const, title: item.title } }];
    const entry = buildProjectPushPlan([native], REF, seen, undefined).entries[0]!;
    assert.equal(entry.action, "noop");
    const proof = "1".repeat(64);
    fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: "target", proof }));
    const nodes = drift === "missing" ? [] : [{ id: "target", content: {
      __typename: "DraftIssue", body: projectDraftBody(REF, native, "2".repeat(64)),
    } }];
    await withMockGithub(board(nodes, undefined, false), async server => {
      const result = await applyPushEntry(entry, meta, REF, new Map([[item.id, native]]), root, "fixture", seen);
      assert.equal(result.outcome, "unconfirmed");
      assert.match(result.error!, drift === "missing" ? /disappeared after planning/ : /no longer wraps the draft/);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
    });
    assertDraftJournal(journal, "target");
  });
}
