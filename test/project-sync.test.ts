import assert from "node:assert/strict";
import { withGithubOwnershipWork, type GithubOwnershipWork } from "../import-ownership.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { acquireLockLease, certifyCompleteListResult, listAllComplete, schemaAddStatus, getHistoryPath, getItemPath, create as sdkCreate, update as sdkUpdate, init as sdkInit, get as sdkGet, readSettings, mutateItem, resolvePmRoot, runWithActiveExtensions, setActiveExtensionHooks, setActiveExtensionServices } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import { decode as decodeToon } from "@toon-format/toon";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";
import extension, { applyPushEntry, readPmItems } from "../index.ts";
import { buildProjectPushPlan, parseProjectItemTag, projectItemTag } from "../projects.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";
import type { MockGithubHandler } from "./helpers/mock-github-server.ts";
import { nodeScenario } from "./helpers/node-scenario.ts";
import { appendedHistory } from "./helpers/history-assertions.ts";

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
  fieldValueByName?: { name: string; optionId: string; updatedAt?: string };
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

/** Allocate an independent native tracker in-process for each scenario. */
async function tracker(t: TestContext): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-project-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await sdkInit("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
  return root;
}

/** Read the complete persisted fixture, including terminal items and bodies. */
async function items(root: string): Promise<LocalItem[]> {
  return certifyCompleteListResult(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true })).items;
}

/** Return the native create receipt so repeated fixture titles stay distinct. */
async function create(root: string, title: string, tags: string[] = [], status = "open", body?: string): Promise<string> {
  const result = await sdkCreate({ type: "Task", title, status, body, tags: JSON.stringify(tags) }, { pmRoot: root, noExtensions: true });
  return result.item.id;
}

/** Establish ownership explicitly; ordinary fixture creation only stores its reference tags. */
async function own(root: string, id: string, githubUrl: string): Promise<void> {
  await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
    document.metadata.github_url = githubUrl;
    return { changedFields: ["github_url"] };
  } });
}

/** Serve board discovery and inventory, handing actual mutations to the caller. */
function board(nodes: BoardNode[], mutate?: MockGithubHandler, statusField = true): MockGithubHandler {
  return (req, res, body, base) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("projectV2(number:")) {
      jsonResponse(res, 200, { data: { organization: { projectV2: {
        id: "board", title: "Fixture board", statusField: statusField ? { id: "status", name: "Status", options: OPTIONS } : null,
      } } } });
    } else if (call.query.includes("items(first:")) {
      jsonResponse(res, 200, { data: { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    } else if (call.query.includes("node(id:$card)")) {
      const card = nodes.find(node => node.id === call.variables.card);
      jsonResponse(res, 200, { data: { node: card ? { ...card, project: { id: "board" } } : null } });
    } else if (mutate) {
      mutate(req, res, body, base);
    } else {
      jsonResponse(res, 400, { errors: [{ message: "Unexpected mutation during preview" }] });
    }
  };
}

/** Shorten the production interval in large wave fixtures that measure inventory work. */
function shortenStatusPauses(t: TestContext): void {
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = ((...[callback, ms, ...args]: Parameters<typeof timer>) =>
    timer(callback, ms === 1_000 ? 1 : ms, ...args)) as typeof timer;
  t.after(() => { globalThis.setTimeout = timer; });
}

/** A linked draft with an explicit board status. */
function draft(id: string, name = "Done", optionId = "done"): BoardNode {
  return { id, fieldValueByName: { name, optionId }, content: { __typename: "DraftIssue", title: id } };
}

/** Locate the draft journal for this fixture item without relying on directory order. */
function projectDraftJournal(root: string, id: string): string {
  const key = createHash("sha256").update(JSON.stringify([REF.owner, REF.number, id])).digest("hex");
  return path.join(resolvePmRoot(root, root), "runtime", "github-project-push", `${key}.json`);
}

/** Invoke the registered Projects command under a synthetic credential. */
async function sync(root: string, options: Record<string, unknown> = {}) {
  const ext = await harness;
  return withEnv({ GITHUB_TOKEN: "fixture" + "-token", GH_TOKEN: undefined }, () => ext.runCommand({
    command: "github project sync", args: ["acme/5"], options, pmRoot: root, global: { json: true },
  }));
}

/** Keep the aggregate command contract independently asserted alongside step receipts. */
function aggregate(result: unknown) {
  assert.ok(result && typeof result === "object");
  const { pushReceipts: _receipts, pushPartial: _partial, ...summary } = result as Record<string, unknown>;
  return summary;
}

test("Projects fixtures persist distinct items with the same title without a CLI launcher", async t => {
  await withEnv({ PATH: "" }, async () => {
    const root = await tracker(t);
    const first = await create(root, "Same title", ["area,api"], "in_progress", "First body");
    const second = await create(root, "Same title", [], "open", "Second body");
    assert.notEqual(first, second);
    const saved = await items(root);
    assert.equal(saved.length, 2);
    assert.equal(saved.find(item => item.id === second)?.body, "Second body");
    const item = saved.find(row => row.id === first);
    assert.equal(item?.status, "in_progress");
    assert.equal(item?.body, "First body");
    assert.deepEqual(item?.tags, ["area,api"]);
  });
});

test("project sync previews both directions without mutation, including unmapped statuses", async t => {
  const root = await tracker(t);
  await create(root, "Linked", [projectItemTag(REF, "linked")]);
  await create(root, "Draft", [], "in_progress");
  const owned = await create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  await create(root, "Unmapped", [projectItemTag(REF, "unknown")], "blocked");
  const before = await items(root);
  await withMockGithub(board([draft("linked"), draft("unknown", "Custom", "custom")]), async server => {
    const { stderr, result } = await captureStderr(() => sync(root));
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 3, statusSkipped: 1 }, pull: { actionable: 1, statusSkipped: 1 } });
    assert.match(stderr.join("\n"), /add draft @ In Progress/);
    assert.match(stderr.join("\n"), /add issue acme\/widgets#7 @ Todo/);
    assert.match(stderr.join("\n"), /maps to no board option/);
    assert.match(stderr.join("\n"), /maps to no pm status/);
    assert.equal(server.requests.length, 2);
  });
  assert.deepEqual(await items(root), before);
});

for (const explicitOwner of [false, true]) test(`project sync keeps a valid reference-only item as a draft (explicit owner: ${explicitOwner})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Mentioned issue", ["gh:acme/widgets#7"]);
  if (explicitOwner) await own(root, id, "https://github.com/acme/widgets/issues/7");
  const stored = (await sdkGet(id, {}, { pmRoot: root })).item;
  assert.equal(stored.github_url, explicitOwner ? "https://github.com/acme/widgets/issues/7" : undefined);
  const before = await items(root);
  await withMockGithub(board([]), async server => {
    const { stderr } = await captureStderr(() => sync(root, { push: true }));
    const plan = stderr.join("\n");
    assert.match(plan, explicitOwner ? /add issue acme\/widgets#7/ : /add draft/);
    assert.doesNotMatch(plan, explicitOwner ? /add draft/ : /add issue/);
    assert.equal(server.requests.length, 2);
  });
  assert.deepEqual(await items(root), before);
});

test("project sync scopes previews, honors dry-run over apply, and rejects empty or unknown ids", async t => {
  const root = await tracker(t);
  const id = await create(root, "Scoped");
  await create(root, "Other");
  await assert.rejects(sync(root, { ids: "" }), /requires at least one/);
  await withMockGithub(board([]), async server => {
    await assert.rejects(sync(root, { ids: "fixture-missing" }), /unknown pm item/);
    const result = await sync(root, { ids: id, apply: true, "dry-run": true, push: true });
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 1, statusSkipped: 0 }, pull: undefined });
    assert.equal(server.requests.length, 4);
  });
});

test("project sync applies draft and issue additions, status writes, and preserves local tags", async t => {
  const root = await tracker(t);
  const retained = ["keep", "area,api", '["json"]'];
  const draftId = await create(root, "Draft", retained, "in_progress", "Local body");
  const issueId = await create(root, "Issue", ["gh:acme/widgets#7", ...retained]);
  await own(root, issueId, "https://github.com/acme/widgets/issues/7");
  const linkedId = await create(root, "Linked", [projectItemTag(REF, "linked"), ...retained]);
  const calls: GraphqlCall[] = [];
  await withMockGithub(board([draft("linked")], (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    calls.push(call);
    const data = call.query.includes("addProjectV2DraftIssue") ? { addProjectV2DraftIssue: { projectItem: { id: "new-draft" } } }
      : call.query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue-node" } } }
      : call.query.includes("addProjectV2ItemById") ? { addProjectV2ItemById: { item: { id: "new-issue" } } }
      : { updateProjectV2ItemFieldValue: { projectV2Item: { id: call.variables.i } } };
    jsonResponse(res, 200, { data });
  }), async () => {
    const result = await sync(root, { apply: true });
    assert.deepEqual(aggregate(result.result), { project: "acme/5", pushed: 3, pushFailed: 0, pulled: 0, pullFailed: 0, prefer: "pm" });
  });
  assert.equal(calls.filter(c => c.query.includes("updateProjectV2ItemFieldValue")).length, 3);
  assert.deepEqual(calls.find(c => c.query.includes("addProjectV2DraftIssue"))?.variables, { p: "board", t: "Draft", b: "Local body" });
  assert.deepEqual(calls.find(c => c.query.includes("issueOrPullRequest"))?.variables, { o: "acme", n: "widgets", num: 7 });
  assert.deepEqual(calls.find(c => c.query.includes("addProjectV2ItemById"))?.variables, { p: "board", c: "issue-node" });
  const after = await items(root);
  assert.deepEqual(new Set(after.find(i => i.id === draftId)?.tags), new Set([...retained, projectItemTag(REF, "new-draft")]));
  assert.ok(after.find(i => i.id === issueId)?.tags?.includes(projectItemTag(REF, "new-issue")));
  for (const item of after) for (const tag of retained) assert.ok(item.tags!.includes(tag));
  assert.deepEqual(new Set(after.find(i => i.id === linkedId)?.tags), new Set([projectItemTag(REF, "linked"), ...retained]));
});

test("two stale Projects push plans attach one card and write one tracker tag", async t => {
  const root = await tracker(t);
  const id = await create(root, "One draft");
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
    } else {
      provider(request, response, raw, base);
    }
  }, async server => {
    const outcomes = await Promise.all(plans.map(plan => applyPushEntry(plan, meta, REF, root, "fixture")));
    assert.equal(nodes.length, 1, "Both plans began with an empty board, but only one may create a draft");
    assert.deepEqual(outcomes.map(result => result.attachment.outcome).sort(), ["attached", "reused"]);
    assert.deepEqual(outcomes.map(result => result.trackerTag.outcome).sort(), ["present", "written"]);
    assert.equal(server.requests.filter(request => request.body.includes('"cursor":"page-two"')).length, 2);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [projectItemTag(REF, "draft-1")]);
});

test("a rejected Projects status reports the attached card and retry reuses it", async t => {
  const root = await tracker(t);
  const id = await create(root, "Retry status");
  const nodes: BoardNode[] = [];
  let statusReply: "reject" | "wrong-card" | "accept" = "reject";
  await withMockGithub(board(nodes, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("addProjectV2DraftIssue")) {
      nodes.push(draft("attached"));
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "attached" } } } });
    } else if (statusReply === "reject") {
      jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Status refused" }] });
    } else if (statusReply === "wrong-card") {
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "different-card" } } } });
    } else {
      assert.equal(call.variables.i, "attached");
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "attached" } } } });
    }
  }), async server => {
    const first = await captureStderr(() => sync(root, { push: true, apply: true }));
    assert.match(first.stderr.join("\n"), /Status refused/);
    assert.deepEqual(first.result.result, { project: "acme/5", pushed: 1, pushFailed: 0, pushPartial: 1, pulled: 0, pullFailed: 0, prefer: "pm",
      pushReceipts: [{ pmId: id, cardId: "attached", outcome: "partial", attachment: { outcome: "attached" },
        status: { outcome: "failed", error: "GitHub GraphQL error: Status refused." }, trackerTag: { outcome: "written" } }],
    });
    assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [projectItemTag(REF, "attached")]);
    assert.equal(fs.existsSync(projectDraftJournal(root, id)), false, "a definitive provider refusal settles the confirmed binding");
    statusReply = "wrong-card";
    const wrongCard = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true }), /could not confirm any writes/));
    assert.match(wrongCard.stderr.join("\n"), /no matching card ID for the Status write/);
    statusReply = "accept";
    const retry = await sync(root, { push: true, apply: true });
    assert.deepEqual((retry.result as { pushReceipts: unknown[] }).pushReceipts, [{
      pmId: id, cardId: "attached", outcome: "applied", attachment: { outcome: "reused" },
      status: { outcome: "updated" }, trackerTag: { outcome: "present" },
    }]);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, 3);
  });
  assert.equal(nodes.length, 1);
});

test("a stale attachment refuses an existing tag absent from the live board", async t => {
  const root = await tracker(t);
  const id = await create(root, "Previously linked");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  const tag = projectItemTag(REF, "not-visible");
  await sdkUpdate(id, { addTags: [tag] }, { pmRoot: root });
  await withMockGithub(board([]), async server => {
    const result = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.equal(result.outcome, "failed");
    assert.match(result.error!, /card missing from the live board/);
    const preview = await captureStderr(() => sync(root, { push: true }));
    assert.match(preview.stderr.join("\n"), /blocked.*card missing from the live board/);
    const { push } = preview.result.result as { push: { actionable: number; blocked: { pmId: string; cardId: string }[] } };
    assert.equal(push.actionable, 0);
    assert.equal(push.blocked[0]?.pmId, id);
    assert.equal(push.blocked[0]?.cardId, "not-visible");
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [tag]);
});

test("push refuses a live card claimed by an unselected tracker peer", async t => {
  const root = await tracker(t);
  const tag = projectItemTag(REF, "existing");
  const id = await create(root, "Scoped item", [tag]);
  const peerId = await create(root, "Unselected peer");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const, statusField: { id: "status", name: "Status", options: OPTIONS } };
  const plan = buildProjectPushPlan([local], REF, [{ id: "existing", content: { typename: "DraftIssue", title: "Existing" } }], meta.statusField).entries[0]!;
  assert.equal(plan.action, "set-status");
  await sdkUpdate(peerId, { addTags: [tag] }, { pmRoot: root });
  await withMockGithub(board([draft("existing")]), async server => {
    const result = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.equal(result.outcome, "failed");
    assert.match(result.error!, /Multiple tracker items claim/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
});

test("seeded Projects preview and dry-run apply agree on the same write and block verdicts", async t => {
  const root = await tracker(t);
  const nodes: BoardNode[] = [];
  const blocked: string[] = [];
  let expectedActions = 0;
  let seed = 487;
  for (let i = 0; i < 20; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const kind = (seed >>> 24) % 4;
    const card = `seeded-${i}`;
    const status = kind === 1 ? "in_progress" : "open";
    const tags = kind === 0 ? [] : [projectItemTag(REF, card)];
    const item = (await sdkCreate({ type: "Task", title: `Seeded ${i}`, status, tags: JSON.stringify(tags) }, { pmRoot: root, noExtensions: true })).item;
    if (kind === 3) blocked.push(item.id);
    else if (kind !== 2) expectedActions++;
    if (kind === 1 || kind === 2) nodes.push(draft(card, "Todo", "todo"));
  }
  assert.ok(expectedActions && blocked.length);
  await withMockGithub(board(nodes), async server => {
    const preview = await captureStderr(() => sync(root, { push: true }));
    const apply = await captureStderr(() => sync(root, { push: true, apply: true, "dry-run": true }));
    assert.deepEqual(apply.result.result, preview.result.result);
    const { push } = preview.result.result as { push: { actionable: number; blocked: { pmId: string }[] } };
    assert.equal(push.actionable, expectedActions);
    assert.deepEqual(push.blocked.map(row => row.pmId).sort(), blocked.sort());
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

test("an issue attached while resolving its node is reused and tagged without rewriting its Status", async t => {
  const root = await tracker(t);
  const id = await create(root, "Existing issue");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, (_req, res, body) => {
    assert.match(body, /issueOrPullRequest/);
    nodes.push({ id: "existing-issue", fieldValueByName: { name: "Todo", optionId: "todo" },
      content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "Acme/Widgets" } } });
    jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
  }), async server => {
    const receipt = (await sync(root, { push: true, apply: true })).result as { pushReceipts: unknown[] };
    assert.deepEqual(receipt.pushReceipts, [{ pmId: id, cardId: "existing-issue", outcome: "applied",
      attachment: { outcome: "reused" }, status: { outcome: "unchanged" }, trackerTag: { outcome: "written" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [projectItemTag(REF, "existing-issue")]);
});

test("the draft recovery record preserves a confirmed card across a tracker tag refusal", async t => {
  const root = await tracker(t);
  const id = await create(root, "Recover tag");
  const peer = await create(root, "Competing claimant");
  const tag = projectItemTag(REF, "confirmed");
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, async (_req, res, body) => {
    if (body.includes("addProjectV2DraftIssue")) {
      nodes.push(draft("confirmed"));
      await sdkUpdate(peer, { addTags: [tag] }, { pmRoot: root });
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "confirmed" } } } });
    } else {
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "confirmed" } } } });
    }
  }), async server => {
    const args = { push: true, apply: true, ids: id };
    const first = (await sync(root, args)).result as { pushPartial: number; pushReceipts: [{ cardId: string; trackerTag: { outcome: string; error: string } }] };
    assert.equal(first.pushPartial, 1);
    assert.equal(first.pushReceipts[0].cardId, "confirmed");
    assert.equal(first.pushReceipts[0].trackerTag.outcome, "failed");
    assert.match(first.pushReceipts[0].trackerTag.error, /Another tracker item claims/);
    await sdkUpdate(peer, { removeTags: [tag] }, { pmRoot: root });
    const retry = (await sync(root, args)).result as { pushReceipts: unknown[] };
    assert.deepEqual(retry.pushReceipts, [{ pmId: id, cardId: "confirmed", outcome: "applied",
      attachment: { outcome: "reused" }, status: { outcome: "updated" }, trackerTag: { outcome: "written" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, 1);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [tag]);
});

test("Status refuses a competing issue owner that appears during the tracker tag write", async t => {
  const root = await tracker(t);
  const id = await create(root, "Existing issue card");
  const peer = await create(root, "Late issue claimant");
  const url = "https://github.com/acme/widgets/issues/7";
  await own(root, id, url);
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const,
    statusField: { id: "status", name: "Status", options: OPTIONS },
  };
  const cardId = "existing-issue";
  const plan = buildProjectPushPlan([local], REF, [{ id: cardId, statusOptionId: "done",
    content: { typename: "Issue", title: "Existing issue card", repo: "acme/widgets", number: 7 },
  }], meta.statusField).entries[0]!;
  const nodes = [{ id: cardId, fieldValueByName: { name: "Done", optionId: "done" },
    content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } },
  }];
  let competing = false;
  const pmRoot = resolvePmRoot(root, root);
  await withMockGithub(board(nodes, (_req, res) => jsonResponse(res, 200, { data: {
    updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } },
  } })), async server => {
    const result = await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], beforeMutation: [],
        onWrite: [{ layer: "project", name: "fixture-late-authority", run: async context => {
          if (competing || !context.path.endsWith(`${id}.toon`)) return;
          competing = true;
          await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, () => own(pmRoot, peer, url));
        } }],
      });
      return applyPushEntry(plan, meta, REF, pmRoot, "fixture");
    });
    assert.equal(competing, true);
    assert.equal(server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue")).length, 0);
    assert.equal(result.cardId, cardId);
    assert.equal(result.outcome, "partial");
    assert.equal(result.trackerTag.outcome, "written");
    assert.equal(result.status.outcome, "failed");
    assert.match(result.status.error!, /claimed by/);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [projectItemTag(REF, cardId)]);
});

test("a no-add push stays read-only for an unlinked item", async t => {
  const root = await tracker(t);
  const id = await create(root, "Leave off board");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const options = { addMissing: false };
  const plan = buildProjectPushPlan([local], REF, [], undefined, options).entries[0]!;
  const oldPlan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  assert.equal(plan.action, "noop");
  assert.equal(oldPlan.action, "add-draft");
  await withMockGithub(board([]), async server => {
    for (const entry of [plan, oldPlan]) {
      const result = await applyPushEntry(entry, meta, REF, root, "fixture", options);
      assert.equal(result.outcome, "unchanged");
      assert.equal(result.attachment.outcome, "not_attempted");
    }
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

test("recovery refuses a different board and a confirmed card hidden from inventory", async t => {
  const root = await tracker(t);
  const id = await create(root, "Pending recovery target");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const location = path.join(resolvePmRoot(root, root), "runtime", "github-project-push");
  const key = createHash("sha256").update(JSON.stringify([REF.owner, REF.number, id])).digest("hex");
  const file = path.join(location, `${key}.json`);
  fs.mkdirSync(file, { recursive: true });
  await withMockGithub(board([]), async server => {
    const unreadable = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.match(unreadable.error!, /EISDIR/);
    fs.rmdirSync(file);
    fs.writeFileSync(file, JSON.stringify({ boardId: "different-board", cardId: "hidden" }));
    const changed = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.match(changed.error!, /board changed/);
    assert.equal(server.requests.length, 0);
    fs.writeFileSync(file, JSON.stringify({ boardId: meta.id, cardId: "hidden" }));
    const hidden = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.match(hidden.error!, /card missing from the live board/);
    const conflictingTag = projectItemTag(REF, "different-card");
    await sdkUpdate(id, { addTags: [conflictingTag] }, { pmRoot: root });
    const conflict = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.match(conflict.error!, /project card link changed during push/);
    await sdkUpdate(id, { removeTags: [conflictingTag] }, { pmRoot: root });
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags ?? [], []);
});

test("a local tag and a live issue card must agree before Projects push can proceed", async t => {
  const root = await tracker(t);
  const id = await create(root, "Ambiguous local link", [projectItemTag(REF, "obsolete")]);
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const project = { id: "actual", content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } };
  await withMockGithub(board([project]), async server => {
    await assert.rejects(sync(root, { push: true, apply: true, ids: id }), /conflicting links to this board/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  await sdkUpdate(id, { addTags: [projectItemTag(REF, "second-obsolete")] }, { pmRoot: root });
  await withMockGithub(board([]), async server => {
    await assert.rejects(sync(root, { push: true, ids: id }), /conflicting links to this board/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

test("a stale draft entry cannot add or update after the tracker acquires a different GitHub owner", async t => {
  const root = await tracker(t);
  const id = await create(root, "Fresh issue owner");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  await withMockGithub(board([]), async server => {
    const outcome = await applyPushEntry(plan, meta, REF, root, "fixture");
    assert.match(outcome.error!, /current owner changed to acme\/widgets#7/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

for (const seeded of [false, true]) test(`a ${seeded ? "tag-only recovery" : "new attachment"} remains a confirmed write when journal cleanup fails`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Cleanup failure");
  const pmRoot = resolvePmRoot(root, root);
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const local = (await sdkGet(id, {}, { pmRoot })).item;
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  const file = projectDraftJournal(root, id);
  const cardId = "cleanup-card";
  if (seeded) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ boardId: "board", cardId }));
  }
  await withMockGithub(board(seeded ? [draft(cardId)] : [], (_req, res) => jsonResponse(res, 200, { data: {
    addProjectV2DraftIssue: { projectItem: { id: cardId } },
  } }), false), async server => {
    const result = await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], beforeMutation: [],
        onWrite: [{ layer: "project", name: "fixture-cleanup-failure", run: async context => {
          if (!context.path.endsWith(`${id}.toon`)) return;
          fs.renameSync(file, file + ".retained");
          fs.mkdirSync(file);
        } }],
      });
      return applyPushEntry(plan, meta, REF, pmRoot, "fixture");
    });
    assert.equal(result.outcome, "partial");
    assert.equal(result.attachment.outcome, seeded ? "reused" : "attached");
    assert.equal(result.changed, true);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, seeded ? 0 : 1);
    assert.equal(result.trackerTag.outcome, "written");
    assert.equal(result.status.outcome, "skipped");
    assert.match(result.cleanupError!, /draft recovery cleanup failed/);
    assert.match(result.trackerTag.error!, /draft recovery cleanup failed/);
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const partialDefinition = readme.match(/`partial` when[\s\S]*?(?=`pushed`)/)?.[0] ?? "";
    assert.match(partialDefinition, /`cleanupError`/);
  });
  assert.deepEqual((await items(root)).find(item => item.id === id)?.tags, [projectItemTag(REF, "cleanup-card")]);
});

test("ambiguous draft delivery is neither repeated by transport nor replayed from a new plan", async t => {
  const root = await tracker(t);
  const id = await create(root, "Ambiguous delivery");
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, (_req, res, body) => {
    if (body.includes("addProjectV2DraftIssue")) {
      nodes.push(draft("already-created"));
      jsonResponse(res, 502, {});
    } else {
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "already-created" } } } });
    }
  }), async server => {
    const options = { push: true, apply: true, ids: id };
    const first = await captureStderr(() => assert.rejects(sync(root, options), /could not confirm any writes/));
    assert.match(first.stderr.join("\n"), /HTTP 502/);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
    const retry = await captureStderr(() => assert.rejects(sync(root, options), /could not confirm any writes/));
    assert.match(retry.stderr.join("\n"), /no confirmed card ID/);
    nodes.push({ id: "issue-card", fieldValueByName: { name: "Done", optionId: "done" },
      content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } });
    await own(root, id, "https://github.com/acme/widgets/issues/7");
    const differentCard = await captureStderr(() => assert.rejects(sync(root, options), /could not confirm any writes/));
    assert.match(differentCard.stderr.join("\n"), /no confirmed card ID/);
    await mutateItem({ pmRoot: root, id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
      delete document.metadata.github_url;
      return { changedFields: ["github_url"] };
    } });
    await sdkUpdate(id, { addTags: [projectItemTag(REF, "already-created")] }, { pmRoot: root });
    fs.writeFileSync(projectDraftJournal(root, id), JSON.stringify({ boardId: "board", cardId: "already-created" }));
    const recovered = (await sync(root, options)).result as { pushReceipts: unknown[] };
    assert.deepEqual(recovered.pushReceipts, [{ pmId: id, cardId: "already-created", outcome: "applied",
      attachment: { outcome: "reused" }, status: { outcome: "updated" }, trackerTag: { outcome: "present" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
  });
});

test("incomplete live board pages cannot authorize a Projects attachment", async t => {
  const root = await tracker(t);
  const id = await create(root, "Requires a complete board");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const local = (await sdkGet(id, {}, { pmRoot: root })).item;
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const };
  const plan = buildProjectPushPlan([local], REF, [], undefined).entries[0]!;
  /** Construct one provider page, including deliberately incomplete fields. */
  const inventory = (nodes: unknown[], pageInfo: unknown) => ({ data: { node: { items: { nodes, pageInfo } } } });
  const repeatedCursor = inventory([], { hasNextPage: true, endCursor: "repeated" });
  for (const response of [
    { data: { node: null } },
    inventory([], undefined),
    inventory([null], { hasNextPage: false }),
    inventory([{}], { hasNextPage: false }),
    inventory([{ id: 123, content: { __typename: "DraftIssue" } }], { hasNextPage: false }),
    inventory([draft("card-\ud800")], { hasNextPage: false }),
    inventory([{ id: "issue", content: { __typename: "Issue", number: 7 } }], { hasNextPage: false }),
    inventory([{ id: "pull", content: { __typename: "PullRequest", number: "7", repository: { nameWithOwner: "Acme/Widgets" } } }], { hasNextPage: false }),
    inventory([{ id: "pull", content: { __typename: "PullRequest", number: 0, repository: { nameWithOwner: "Acme/Widgets" } } }], { hasNextPage: false }),
    inventory([{ id: "issue", content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets/other" } } }], { hasNextPage: false }),
    inventory([], { hasNextPage: true }),
    inventory([], { hasNextPage: true, endCursor: "\udfff" }),
    repeatedCursor,
    { ...inventory([], { hasNextPage: false }), errors: [{ message: "partial visibility" }] },
  ]) {
    await withMockGithub((_req, res) => jsonResponse(res, 200, response), async server => {
      const result = await applyPushEntry(plan, meta, REF, root, "fixture");
      assert.match(result.error!, /incomplete Projects board inventory/);
      assert.equal(server.requests.length, response === repeatedCursor ? 2 : 1);
      assert.ok(server.requests.every(request => !request.body.includes("mutation")));
    });
  }
});

test("an opaque card cannot prove that a tracker-owned issue is absent", async t => {
  const root = await tracker(t);
  const id = await create(root, "Known issue");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  await withMockGithub(board([{ id: "private-card", content: null }], (_req, res) => {
    jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
  }), async server => {
    const preview = await sync(root, { push: true, ids: id });
    assert.deepEqual((preview.result as { push: unknown }).push, { actionable: 0, statusSkipped: 0,
      blocked: [{ pmId: id, cardId: undefined, reason: "GitHub returned an incomplete Projects board inventory for issue attachment." }] });
    const result = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true, ids: id }), /Sync wrote nothing/));
    assert.match(result.stderr.join("\n"), /incomplete Projects board inventory for issue attachment/);
    assert.ok(server.requests.every(request => !/mutation|issueOrPullRequest/.test(request.body)));
  });
});

test("an opaque card introduced during issue lookup fences attachment and preserves known bindings", async t => {
  const root = await tracker(t);
  const id = await create(root, "Lookup race");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const linked = await create(root, "Known card", [projectItemTag(REF, "known")]);
  const cards = [draft("known")];
  await withMockGithub(board(cards, (_req, res, body) => {
    if (body.includes("issueOrPullRequest")) {
      cards.push({ id: "hidden-during-lookup", content: null });
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else {
      assert.match(body, /updateProjectV2ItemFieldValue/);
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "known" } } } });
    }
  }), async server => {
    const args = { push: true, ids: id };
    await sync(root, args);
    assert.equal(server.requests.length, 2);
    const first = await captureStderr(() => assert.rejects(sync(root, { ...args, apply: true }), /Sync wrote nothing/));
    assert.match(first.stderr.join("\n"), /incomplete Projects board inventory for issue attachment/);
    const noAdd = await sync(root, { ...args, "no-add-missing": true });
    assert.deepEqual((noAdd.result as { push: unknown }).push, { actionable: 0, statusSkipped: 0 });
    const { result } = await sync(root, { push: true, apply: true, ids: linked });
    assert.equal((result as { pushed: number }).pushed, 1);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("malformed mutation IDs cannot confirm drafts, issue attachment, or Status delivery", async t => {
  const root = await tracker(t);
  const statusCard = "status-card";
  const acknowledgements = [
    ["draft", 123], ["draft", "  "], ["draft", "draft-\ud800"], ["issue", { id: "mis-shaped" }],
    ["issue", "issue-\udfff"], ["status", "other-card"],
  ] as const;
  for (const [index, [operation, value]] of acknowledgements.entries()) {
    const item = (await sdkCreate({ type: "Task", title: `Malformed ${operation} acknowledgement ${index + 1}`,
      tags: operation === "status" ? projectItemTag(REF, statusCard) : undefined }, { pmRoot: root })).item;
    if (operation === "issue") await own(root, item.id, `https://github.com/acme/widgets/issues/${7 + index}`);
    const cards = operation === "status" ? [draft(statusCard)] : [];
    await withMockGithub(board(cards, (_req, res, body) => {
      if (body.includes("issueOrPullRequest")) {
        jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
      } else if (operation === "draft") {
        jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: value } } } });
      } else if (operation === "issue") {
        jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: value } } } });
      } else {
        jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: value } } } });
      }
    }), async server => {
      const options = { push: true, apply: true, ids: item.id };
      await assert.rejects(sync(root, options), (error: unknown) => {
        const receipt = readFailedProjectsPush(error);
        assert.equal(receipt.pushed, 0);
        assert.equal(receipt.pushReceipts[0]![operation === "status" ? "status" : "attachment"].outcome, "unknown");
        assert.equal(receipt.pushReceipts[0]!.cardId, operation === "status" ? statusCard : undefined);
        return true;
      });
      if (operation === "draft") await assert.rejects(sync(root, options), (error: unknown) => {
        assert.match(readFailedProjectsPush(error).pushReceipts[0]!.attachment.error!, /earlier draft attachment has no confirmed/);
        return true;
      });
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
    });
    assert.deepEqual((await sdkGet(item.id, {}, { pmRoot: root })).item.tags ?? [], operation === "status" ? [projectItemTag(REF, statusCard)] : []);
  }
});

test("a lossy draft acknowledgement keeps recovery while a lossless Unicode card is reusable", async t => {
  const root = await tracker(t);
  const id = await create(root, "Lossless tracker binding");
  const journal = projectDraftJournal(root, id);
  const good = "card-\u{1f680}-\ufffd";
  const invalid = "card-\ud800";
  const cards: BoardNode[] = [];
  await withMockGithub(board(cards, (_req, res) => {
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: invalid } } } });
  }, false), async server => {
    const args = { push: true, apply: true, ids: id };
    await assert.rejects(sync(root, args), (error: unknown) => {
      assert.equal(readFailedProjectsPush(error).pushReceipts[0]!.attachment.outcome, "unknown");
      return true;
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), { boardId: "board" });
    assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags ?? [], []);
    fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: invalid }));
    await assert.rejects(sync(root, args), (error: unknown) => {
      assert.match(readFailedProjectsPush(error).pushReceipts[0]!.attachment.error ?? "", /earlier draft attachment has no confirmed card ID/);
      return true;
    });
    cards.push(draft(good));
    fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: good }));
    const { result } = await sync(root, args);
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{ pmId: id, cardId: good, outcome: "applied",
      attachment: { outcome: "reused" }, status: { outcome: "skipped" }, trackerTag: { outcome: "written" } }]);
    assert.equal(parseProjectItemTag((await sdkGet(id, {}, { pmRoot: root })).item.tags![0]!)?.itemId, good);
    assert.equal(fs.existsSync(journal), false);
    await sync(root, args);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("an issue lookup with a lossy node ID cannot authorize an attachment", async t => {
  const root = await tracker(t);
  const id = await create(root, "Issue identity round trip");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  await withMockGithub(board([], (_req, res) => {
    jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-\ud800" } } } });
  }), async server => {
    const refusal = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true, ids: id }), /Sync wrote nothing/));
    assert.match(refusal.stderr.join("\n"), /could not resolve node id/);
    assert.equal(server.requests.filter(request => request.body.includes("issueOrPullRequest")).length, 1);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

/** Read the CLI's structured refusal and require honest unknown-delivery wording. */
function readFailedProjectsPush(error: unknown) {
  assert.ok(error instanceof Error);
  assert.match(error.message, /Sync could not confirm any writes/);
  assert.ok("context" in error);
  return error.context as { pushed: number; pushReceipts: { cardId?: string; attachment: { outcome: string; error?: string };
    status: { outcome: string; error?: string }; trackerTag: { outcome: string; error?: string } }[] };
}

test("an issue attachment acknowledgement does not count as creation when its tag is refused", async t => {
  const root = await tracker(t);
  const owner = await create(root, "Owner");
  const peer = await create(root, "Late card claimant");
  await own(root, owner, "https://github.com/acme/widgets/issues/7");
  const nodes: BoardNode[] = [];
  const cardId = "concurrent-issue-card";
  const tag = projectItemTag(REF, cardId);
  await withMockGithub(board(nodes, async (_req, res, body) => {
    if (body.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else {
      nodes.push({ id: cardId, fieldValueByName: { name: "Todo", optionId: "todo" },
        content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "Acme/Widgets" } } });
      await sdkUpdate(peer, { addTags: [tag] }, { pmRoot: root });
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: cardId } } } });
    }
  }), async server => {
    const args = { push: true, apply: true, ids: owner };
    await assert.rejects(sync(root, args), (error: unknown) => {
      const { pushed, pushReceipts: [row] } = readFailedProjectsPush(error);
      assert.equal(pushed, 0);
      assert.equal(row!.cardId, cardId);
      assert.equal(row!.attachment.outcome, "confirmed");
      assert.equal(row!.trackerTag.outcome, "failed");
      assert.equal(row!.status.outcome, "not_attempted");
      return true;
    });
    await sdkUpdate(peer, { removeTags: [tag] }, { pmRoot: root });
    const preview = await captureStderr(() => sync(root, { ...args, apply: false }));
    assert.match(preview.stderr.join("\n"), /link tracker to card concurrent-issue-card/);
    const retry = (await sync(root, args)).result as { pushed: number; pushReceipts: unknown[] };
    assert.equal(retry.pushed, 1);
    assert.deepEqual(retry.pushReceipts, [{ pmId: owner, cardId, outcome: "applied",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" }, status: { outcome: "unchanged" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("an issue acknowledgement plus a tag already written by a peer counts zero writes", async t => {
  const root = await tracker(t);
  const id = await create(root, "Late native tag");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "already-linked";
  const tag = projectItemTag(REF, cardId);
  await withMockGithub(board([], async (_req, res, body) => {
    if (body.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else {
      await sdkUpdate(id, { addTags: [tag] }, { pmRoot: root });
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: cardId } } } });
    }
  }, false), async () => {
    const result = (await sync(root, { push: true, apply: true, ids: id })).result as { pushed: number; pushReceipts: unknown[] };
    assert.equal(result.pushed, 0);
    assert.deepEqual(result.pushReceipts, [{ pmId: id, cardId, outcome: "unchanged",
      attachment: { outcome: "confirmed" }, trackerTag: { outcome: "present" }, status: { outcome: "skipped" } }]);
  });
  assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [tag]);
});

test("a tagged no-op recovers a pending draft and an ordinary no-op stays read-only", async t => {
  const root = await tracker(t);
  const id = await create(root, "Lost draft response");
  const first = "lost-response";
  const nodes: BoardNode[] = [];
  await withMockGithub(board(nodes, (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    if (!nodes.length && !fs.existsSync(path.join(root, "fixture-reconciled"))) {
      nodes.push(draft(first));
      jsonResponse(res, 502, {});
    } else {
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "replacement" } } } });
    }
  }, false), async server => {
    const args = { push: true, ids: id };
    await assert.rejects(sync(root, { ...args, apply: true }), /could not confirm any writes/);
    await sdkUpdate(id, { addTags: [projectItemTag(REF, first)] }, { pmRoot: root });
    const beforePreview = server.requests.length;
    const preview = await sync(root, { ...args, "no-add-missing": true });
    assert.deepEqual((preview.result as { push: unknown }).push, { actionable: 1, statusSkipped: 0 });
    assert.equal(server.requests.length - beforePreview, 2);
    const journal = projectDraftJournal(root, id);
    const pending = fs.readFileSync(journal);
    const other = "unrelated-draft";
    nodes.push(draft(other, "Todo", "todo"));
    await sdkUpdate(id, { removeTags: [projectItemTag(REF, first)], addTags: [projectItemTag(REF, other)] }, { pmRoot: root });
    await assert.rejects(sync(root, { ...args, apply: true, "no-add-missing": true }), (error: unknown) => {
      assert.equal(readFailedProjectsPush(error).pushReceipts[0]!.attachment.outcome, "unknown");
      return true;
    });
    assert.deepEqual(fs.readFileSync(journal), pending);
    const confirmed = JSON.stringify({ boardId: "board", cardId: first });
    fs.writeFileSync(journal, confirmed);
    await assert.rejects(sync(root, { ...args, apply: true }), /Sync wrote nothing/);
    assert.equal(fs.readFileSync(journal, "utf8"), confirmed);
    fs.writeFileSync(journal, pending);
    await sdkUpdate(id, { removeTags: [projectItemTag(REF, other)] }, { pmRoot: root });
    await assert.rejects(sync(root, { ...args, apply: true }), /could not confirm any writes/);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
    fs.writeFileSync(journal, confirmed);
    await sdkUpdate(id, { addTags: [projectItemTag(REF, first)] }, { pmRoot: root });
    const reconciled = (await sync(root, { ...args, apply: true, "no-add-missing": true })).result as { pushed: number; pushReceipts: unknown[] };
    assert.equal(reconciled.pushed, 0);
    assert.deepEqual(reconciled.pushReceipts, [{ pmId: id, cardId: first, outcome: "unchanged",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "present" }, status: { outcome: "skipped" } }]);
    const beforeNoop = server.requests.length;
    const noop = (await sync(root, { ...args, apply: true })).result as { pushReceipts?: unknown[] };
    assert.equal(noop.pushReceipts, undefined);
    assert.equal(server.requests.length - beforeNoop, 2);
    fs.writeFileSync(path.join(root, "fixture-reconciled"), "");
    nodes.splice(0);
    await sdkUpdate(id, { removeTags: [projectItemTag(REF, first)] }, { pmRoot: root });
    const replacement = (await sync(root, { ...args, apply: true })).result as { pushed: number };
    assert.equal(replacement.pushed, 1);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 2);
  });
});

for (const latePeer of [false, true]) test(`Status waves bind the full corpus once per batch (late claimant: ${latePeer})`, async t => {
  shortenStatusPauses(t);
  const root = await tracker(t);
  const nodes = Array.from({ length: 35 }, (_, i) => draft(`wave-${i}`));
  const ids: string[] = [];
  for (const node of nodes) {
    const item = (await sdkCreate({ type: "Task", title: node.id!, tags: projectItemTag(REF, node.id!) }, { pmRoot: root })).item;
    ids.push(item.id);
  }
  const peer = (await sdkCreate({ type: "Task", title: "Other tracker claimant" }, { pmRoot: root })).item;
  const laterItem = readPmItems(root).filter(item => ids.includes(item.id!))[20]!;
  const disputedCard = parseProjectItemTag(laterItem.tags![0]!)!.itemId;
  let introduced = false;
  const writes: string[] = [];
  const work: GithubOwnershipWork = {};
  await withMockGithub(board(nodes, async (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    assert.match(call.query, /updateProjectV2ItemFieldValue/);
    writes.push(String(call.variables.i));
    if (latePeer && !introduced) {
      introduced = true;
      await sdkUpdate(peer.id, { addTags: [projectItemTag(REF, disputedCard)] }, { pmRoot: root });
    }
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: call.variables.i } } } });
  }), async server => {
    const result = await withGithubOwnershipWork(work, () => sync(root, { push: true, apply: true, ids: ids.join(",") }));
    assert.deepEqual(aggregate(result.result), { project: "acme/5", prefer: "pm", pushed: latePeer ? 34 : 35,
      pushFailed: latePeer ? 1 : 0, pulled: 0, pullFailed: 0 });
    assert.equal(server.requests.filter(request => request.body.includes("items(first:")).length, 4);
    assert.deepEqual(new Set(writes), new Set(nodes.map(node => node.id).filter(id => !latePeer || id !== disputedCard)));
    if (!latePeer) assert.equal(work.claimParses, 36 * 4);
  });
});

test("Status waves on initially untagged issue cards reuse the board inventory through tag repair", async t => {
  shortenStatusPauses(t);
  const root = await tracker(t);
  const issueCount = 19;
  const cards: BoardNode[] = [];
  for (let number = 1; number <= issueCount; number++) {
    const item = (await sdkCreate({ type: "Task", title: `Issue ${number}` }, { pmRoot: root })).item;
    await own(root, item.id, `https://github.com/acme/widgets/issues/${number}`);
    cards.push({ ...draft(`issue-${number}`), content: { __typename: "Issue", number, repository: { nameWithOwner: "acme/widgets" } } });
  }
  const mutated = new Set<string>();
  const work: GithubOwnershipWork = {};
  await withMockGithub(board(cards, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    assert.match(call.query, /updateProjectV2ItemFieldValue/);
    const cardId = String(call.variables.i);
    assert.equal(mutated.has(cardId), false);
    mutated.add(cardId);
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
  }), async server => {
    const { result } = await withGithubOwnershipWork(work, () => sync(root, { push: true, apply: true }));
    assert.deepEqual(aggregate(result), { project: "acme/5", prefer: "pm", pushed: issueCount, pushFailed: 0, pulled: 0, pullFailed: 0 });
    assert.equal(server.requests.filter(request => request.body.includes("items(first:")).length, 5);
    assert.deepEqual(mutated, new Set(cards.map(card => card.id)));
    // Five complete Status snapshots plus one native peer check and two target documents per tag mutation.
    assert.equal(work.claimParses, 5 * issueCount + issueCount * (issueCount + 2));
  });
  for (const item of await items(root)) {
    assert.equal(item.tags?.length, 1);
    assert.equal(parseProjectItemTag(item.tags[0]!)?.itemId, item.title.toLowerCase().replace(" ", "-"));
  }
});

test("Projects sync documents board snapshots and per-row tracker reads", () => {
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const wave = readme.match(/Before a push writes,[\s\S]*?(?=Concurrent pushes)/)?.[0].replace(/\s+/g, " ") ?? "";
  assert.match(wave, /each delayed row rechecks its individual card and reads the complete tracker again/);
  assert.match(wave, /shared board inventory and tracker snapshot for up to 16 cards/);
  assert.match(wave, /16 Status writes on already-tagged cards can read the complete tracker 16 times/);
});

test("a paced Status wave rechecks every delayed binding after a refused row", async t => {
  const root = await tracker(t);
  const cards = Array.from({ length: 10 }, (_, i) => draft(`paced-${i}`));
  const ids: string[] = [];
  for (const card of cards) ids.push(await create(root, card.id!, [projectItemTag(REF, card.id!)]));
  const peer = await create(root, "Late claimant");
  const [first, claim, gone, moved, wrong, missingProject, invalid, partial, matched, last] = readPmItems(root)
    .filter(item => ids.includes(item.id!)).map(item => parseProjectItemTag(item.tags![0]!)!.itemId);
  assert.ok(first && claim && gone && moved && wrong && missingProject && invalid && partial && matched && last);
  const writes: Array<{ card: string; at: number }> = [];
  let firstAcknowledged = 0;
  const provider = board(cards, async (_req, res, body) => {
    const { variables } = JSON.parse(body) as GraphqlCall;
    const card = String(variables.i);
    writes.push({ card, at: performance.now() });
    if (card === first) {
      await sdkUpdate(peer, { addTags: [projectItemTag(REF, claim)] }, { pmRoot: root });
      cards.splice(cards.findIndex(node => node.id === gone), 1);
      cards.find(node => node.id === matched)!.fieldValueByName = { name: "Todo", optionId: "todo" };
      firstAcknowledged = performance.now();
    }
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: card } } } });
  });
  await withMockGithub((req, res, body, base) => {
    const { query, variables } = JSON.parse(body) as GraphqlCall;
    if (query.includes("node(id:$card)") && [moved, wrong, missingProject, invalid, partial].includes(String(variables.card))) {
      const card = cards.find(node => node.id === variables.card)!;
      const node = { ...card, project: card.id === missingProject ? undefined : { id: card.id === moved ? "another-board" : "board" } };
      if (card.id === wrong) node.id = "another-card";
      if (card.id === invalid) node.content = { __typename: "Issue" };
      const errors = card.id === partial ? [{ message: "Fixture partial card", path: ["node", "project"] }] : [];
      jsonResponse(res, 200, { data: { node }, errors });
    } else {
      provider(req, res, body, base);
    }
  }, async server => {
    const { result } = await sync(root, { push: true, apply: true, ids: ids.join(",") });
    assert.deepEqual(writes.map(write => write.card), [first, last]);
    assert.ok(firstAcknowledged > 0);
    assert.ok(writes[1]!.at - firstAcknowledged >= 1_000, "Status writes must pause for one second after the preceding acknowledgement");
    assert.deepEqual(aggregate(result), { project: "acme/5", prefer: "pm", pushed: 2, pushFailed: 7, pulled: 0, pullFailed: 0 });
    assert.equal(server.requests.filter(request => request.body.includes("items(first:")).length, 2);
    const { pushReceipts } = result as { pushReceipts: Array<{ cardId: string; status: { outcome: string; error?: string } }> };
    assert.match(pushReceipts.find(row => row.cardId === claim)?.status.error ?? "", /Multiple tracker items claim/);
    for (const id of [gone, moved, wrong, missingProject, invalid, partial]) {
      assert.match(pushReceipts.find(row => row.cardId === id)?.status.error ?? "", /card binding changed or could not be verified/);
    }
    assert.equal(pushReceipts.find(row => row.cardId === matched)?.status.outcome, "unchanged");
  });
});

test("a draft settling without a Status write makes the next row recheck its tag", async t => {
  const root = await tracker(t);
  const laterCard = "later-card";
  const laterTag = projectItemTag(REF, laterCard);
  const later = await create(root, "Status awaiting dispatch", [laterTag]);
  await own(root, later, "https://github.com/acme/widgets/issues/7");
  const settledCard = "settled-draft";
  const settled = await create(root, "Recovered draft with matching Status", [projectItemTag(REF, settledCard)]);
  assert.deepEqual(readPmItems(root).map(item => item.id), [settled, later]);
  const journal = projectDraftJournal(root, settled);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: settledCard }));
  const cards = [draft(settledCard, "Todo", "todo"), { ...draft(laterCard),
    content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  let editedDuringSettlement = false;
  await withMockGithub(board(cards, (_req, res) => {
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: laterCard } } } });
  }), async server => {
    const result = await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionServices({ overrides: [{ layer: "project", name: "fixture-draft-settlement", service: "lock_acquire",
        run: async ({ payload }) => {
          const { id, owner } = payload as { id?: string; owner?: string };
          if (id === settled && owner === "pm-github:project-draft") {
            await sdkUpdate(later, { removeTags: [laterTag] }, { pmRoot: root });
            editedDuringSettlement = true;
          }
          return { handled: false };
        },
      }] });
      return sync(root, { push: true, apply: true });
    }).catch((error: unknown) => error);
    assert.equal(editedDuringSettlement, true);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0,
      "The unlinked card must receive no Status write");
    assert.ok(result instanceof Error && "context" in result);
    const { pushReceipts } = result.context as { pushReceipts: Array<{ pmId: string; status: unknown }> };
    assert.deepEqual(pushReceipts.find(row => row.pmId === settled)?.status, { outcome: "unchanged" });
    assert.deepEqual(pushReceipts.find(row => row.pmId === later)?.status,
      { outcome: "failed", error: "The tracker tag for the Projects card is missing." });
  });
});

for (const state of ["matching Status", "unmapped tracker Status"] as const) test(`a paced Status wave rechecks a tag-only row (${state})`, async t => {
  const root = await tracker(t);
  const cardId = "tag-only-recheck";
  const tag = projectItemTag(REF, cardId);
  const matching = state === "matching Status";
  const repaired = await create(root, "Card awaiting tag repair", [], matching ? "open" : "blocked");
  await own(root, repaired, "https://github.com/acme/widgets/issues/7");
  const writer = await create(root, "Earlier Status write", [projectItemTag(REF, "writer")]);
  assert.equal(readPmItems(root)[0]?.id, writer);
  const cards = [draft("writer"), { ...draft(cardId, matching ? "Todo" : "Done", matching ? "todo" : "done"),
    content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  await withMockGithub(board(cards, async (_req, res, body) => {
    const { variables } = JSON.parse(body) as GraphqlCall;
    assert.equal(variables.i, "writer");
    assert.deepEqual((await sdkGet(repaired, {}, { pmRoot: root })).item.tags, [tag]);
    await sdkUpdate(repaired, { removeTags: [tag] }, { pmRoot: root });
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "writer" } } } });
  }), async server => {
    const { result } = await sync(root, { push: true, apply: true });
    const { pushPartial, pushReceipts } = result as { pushPartial: number; pushReceipts: Array<{ pmId: string }> };
    assert.equal(pushPartial, 1);
    assert.deepEqual(pushReceipts.find(row => row.pmId === repaired), { pmId: repaired, cardId, outcome: "partial",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" },
      status: { outcome: "failed", error: "The tracker tag for the Projects card is missing." } });
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
  assert.deepEqual((await sdkGet(repaired, {}, { pmRoot: root })).item.tags ?? [], []);
});

test("a repaired Status wave retains tag writes when its single post-tag refresh fails", async t => {
  const root = await tracker(t);
  const id = await create(root, "Repair then refresh");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cards = [{ ...draft("repaired"), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  const provider = board(cards);
  let reads = 0;
  await withMockGithub((req, res, body, base) => {
    if (body.includes("items(first:") && ++reads === 3) jsonResponse(res, 200, { data: { node: null } });
    else provider(req, res, body, base);
  }, async server => {
    const { result } = await sync(root, { push: true, apply: true, ids: id });
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{ pmId: id, cardId: "repaired", outcome: "partial",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" },
      status: { outcome: "failed", error: "GitHub returned an incomplete Projects board inventory." } }]);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

for (const scenario of [
  { name: "became-mapped", initial: "blocked", editAt: 2, live: "open", wins: true, writes: true },
  { name: "became-mapped-after-tag-repair", initial: "blocked", editAt: 3, live: "open", wins: true, writes: true },
  { name: "remains-unmapped", initial: "blocked", wins: false, writes: false },
  { name: "became-unmapped", initial: "open", editAt: 2, live: "blocked", wins: false, writes: false },
  { name: "unmapped-before-dispatch", initial: "open", editAt: 3, live: "blocked", wins: false, writes: false },
  { name: "unmapped-and-board-moved-before-dispatch", initial: "open", editAt: 3, live: "blocked", moved: true, wins: false, writes: false },
  { name: "remapped-before-pull-replan", initial: "blocked", remapAt: 4, wins: true, writes: false },
  { name: "matched-before-dispatch", initial: "open", matchAt: 3, wins: true, writes: false, matched: true },
  { name: "late-rejected-status", initial: "blocked", editAt: 2, live: "open", wins: true, writes: true, rejected: true },
]) test(`PM preference follows the revalidated Status choice (${scenario.name})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Locally preferred issue", [], scenario.initial);
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "local-first";
  const cards = [{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  const provider = board(cards, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    assert.equal(call.variables.o, "todo");
    if (scenario.rejected) jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Fixture late refusal" }] });
    else jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
  });
  let inventoryReads = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:")) {
      inventoryReads++;
      if (inventoryReads === scenario.editAt) await sdkUpdate(id, { status: scenario.live! }, { pmRoot: root });
      if (inventoryReads === scenario.remapAt) await sdkUpdate(id, { status: "open" }, { pmRoot: root });
      if (inventoryReads === scenario.editAt && scenario.moved) {
        cards[0]!.fieldValueByName = { name: "In Progress", optionId: "doing" };
      }
      if (inventoryReads === scenario.matchAt) cards[0]!.fieldValueByName = { name: "Todo", optionId: "todo" };
    }
    provider(req, res, body, base);
  }, async server => {
    const { result } = await sync(root, { push: true, pull: true, apply: true, prefer: "pm", ids: id });
    assert.deepEqual(aggregate(result), { project: "acme/5", prefer: "pm", pushed: 1, pushFailed: 0, pulled: scenario.wins ? 0 : 1, pullFailed: 0 });
    const status = scenario.rejected ? { outcome: "failed", error: "GitHub GraphQL error: Fixture late refusal." }
      : { outcome: scenario.matched ? "unchanged" : scenario.writes ? "updated" : "skipped" };
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{ pmId: id, cardId, outcome: scenario.rejected ? "partial" : "applied",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" }, status }]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, scenario.writes ? 1 : 0);
  });
  const item = (await sdkGet(id, {}, { pmRoot: root })).item;
  assert.deepEqual(item.tags, [projectItemTag(REF, cardId)]);
  assert.equal(item.status, scenario.wins ? "open" : scenario.moved ? "in_progress" : "closed");
});

for (const failAt of [3, 4]) test(`an unreadable post-repair Status snapshot withholds pull for that card (read ${failAt})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Unmapped before repair", [], "blocked");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "repaired";
  const provider = board([{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }]);
  let reads = 0;
  await withMockGithub((req, res, body, base) => {
    if (body.includes("items(first:") && ++reads === failAt) jsonResponse(res, 200, { data: { node: null } });
    else provider(req, res, body, base);
  }, async server => {
    const { result } = await sync(root, { push: true, pull: true, apply: true, prefer: "pm", ids: id });
    const { pulled, pullFailed, pushReceipts } = result as { pulled: number; pullFailed: number; pushReceipts: unknown[] };
    assert.equal(pulled, 0);
    assert.equal(pullFailed, failAt === 4 ? 1 : 0);
    assert.deepEqual(pushReceipts, [{ pmId: id, cardId, outcome: failAt === 3 ? "partial" : "applied",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" },
      status: failAt === 3 ? { outcome: "failed", error: "GitHub returned an incomplete Projects board inventory." } : { outcome: "skipped" } }]);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  assert.equal((await sdkGet(id, {}, { pmRoot: root })).item.status, "blocked");
});

test("bidirectional repair on a board without Status only writes the tracker tag", async t => {
  const root = await tracker(t);
  const id = await create(root, "Tag only");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "tag-only";
  const cards = [{ id: cardId, content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  await withMockGithub(board(cards, undefined, false), async server => {
    const { result } = await sync(root, { push: true, pull: true, apply: true, prefer: "pm", ids: id });
    assert.deepEqual(result, { project: "acme/5", pushed: 1, pushPartial: 0, pushFailed: 0, pulled: 0, pullFailed: 0, prefer: "pm",
      pushReceipts: [{ pmId: id, cardId, outcome: "applied", attachment: { outcome: "reused" },
        trackerTag: { outcome: "written" }, status: { outcome: "skipped" } }] });
    assert.equal(server.requests.filter(request => request.body.includes("items(first:")).length, 2);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

for (const mode of ["pm repair", "github repair", "github linked", "status cycle", "title only", "lost history", "edited document"]) test(`bidirectional arbitration refuses a superseded native Status (${mode})`, async t => {
  const root = await tracker(t);
  // Unmapped local Status releases both repaired rows for a fresh pull under PM preference.
  const prefer = mode === "pm repair" ? "pm" : "github";
  const repaired = mode.endsWith("repair");
  const ids: string[] = [];
  const cards: BoardNode[] = [];
  for (const [i, card] of ["first", "second"].entries()) {
    const id = await create(root, card, repaired ? [] : [projectItemTag(REF, card)], "blocked");
    await own(root, id, `https://github.com/acme/widgets/issues/${i + 1}`);
    ids.push(id);
    cards.push({ ...draft(card, i === 0 || prefer === "pm" ? "Done" : "In Progress", i === 0 || prefer === "pm" ? "done" : "doing"),
      content: { __typename: "Issue", number: i + 1, repository: { nameWithOwner: "acme/widgets" } } });
  }
  const [first, second] = ids;
  assert.ok(first && second);
  let edited = false;
  await withMockGithub(board(cards), async server => {
    const receipt = await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], beforeMutation: [],
        onWrite: [{ layer: "project", name: "fixture-interleaved-status", run: async context => {
          if (!edited && context.item_id === first && context.changed_fields?.includes("status")) {
            edited = true;
            await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
              if (mode === "edited document") {
                const file = getItemPath(root, "Task", second);
                const before = fs.readFileSync(file, "utf8");
                assert.match(before, /^status: blocked$/m);
                fs.writeFileSync(file, before.replace(/^status: blocked$/m, "status: open"));
              } else if (mode === "lost history") {
                fs.unlinkSync(getHistoryPath(root, second));
              } else if (mode === "title only") {
                await sdkUpdate(second, { title: "Native title edit" }, { pmRoot: root });
              } else {
                await sdkUpdate(second, { status: "open" }, { pmRoot: root });
                if (mode === "status cycle") await sdkUpdate(second, { status: "blocked" }, { pmRoot: root });
              }
            });
          }
        } }],
      });
      return captureStderr(() => sync(root, { push: true, pull: true, apply: true, prefer }));
    });
    assert.equal(edited, true, "the native edit must land after planning the later row");
    assert.equal((receipt.result.result as { pulled: number }).pulled, mode === "title only" ? 2 : 1);
    assert.equal((receipt.result.result as { pullFailed: number }).pullFailed, mode === "title only" ? 0 : 1);
    if (mode !== "title only") assert.match(receipt.stderr.join("\n"), /Status changed after planning/);
    assert.ok(server.requests.every(req => !req.body.includes("mutation")));
  });
  assert.equal((await sdkGet(first, {}, { pmRoot: root })).item.status, "closed");
  const final = (await sdkGet(second, {}, { pmRoot: root })).item;
  assert.equal(final.status, mode === "title only" ? "in_progress" : mode === "status cycle" || mode === "lost history" ? "blocked" : "open");
  if (mode === "title only") assert.equal(final.title, "Native title edit");
});

test("a released pull preserves its original issue ownership through revalidation", async t => {
  const root = await tracker(t);
  const id = await create(root, "Ownership withdrawn after tag repair", [], "blocked");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "withdrawn-owner";
  const tag = projectItemTag(REF, cardId);
  const pmRoot = resolvePmRoot(root, root);
  const settings = await readSettings(pmRoot);
  const provider = board([{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }]);
  let reads = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++reads === 4) {
      assert.deepEqual((await sdkGet(id, {}, { pmRoot })).item.tags, [tag]);
      await mutateItem({ pmRoot, id, settings, author: "peer", op: "update", mutate: document => {
        delete document.metadata.github_url;
        return { changedFields: ["github_url"] };
      } });
    }
    provider(req, res, body, base);
  }, async server => {
    const syncResult = await captureStderr(() => sync(root, { push: true, pull: true, apply: true, prefer: "pm", ids: id }));
    assert.deepEqual(aggregate(syncResult.result.result), { project: "acme/5", pushed: 1, pushFailed: 0, pulled: 0, pullFailed: 1, prefer: "pm" });
    assert.match(syncResult.stderr.join("\n"), /Projects pull issue ownership changed/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  const item = (await sdkGet(id, {}, { pmRoot })).item;
  assert.equal(item.github_url, undefined);
  assert.equal(item.status, "blocked");
  assert.deepEqual(item.tags, [tag]);
});

for (const state of ["lost card", "matching Status", "unmapped Status"] as const) test(`a released pull checks its binding independently of Status (${state})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Released pull", [], "blocked");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "released-pull";
  const tag = projectItemTag(REF, cardId);
  const card = { ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } };
  const cards = [card];
  const provider = board(cards);
  let reads = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++reads === 4) {
      assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [tag]);
      if (state === "lost card") cards.pop();
      if (state === "matching Status") await sdkUpdate(id, { status: "closed", closeReason: "Fixture aligned Status" }, { pmRoot: root });
      if (state === "unmapped Status") card.fieldValueByName = { name: "Custom", optionId: "custom" };
    }
    provider(req, res, body, base);
  }, async server => {
    const receipt = await captureStderr(() => sync(root, { push: true, pull: true, apply: true, ids: id }));
    assert.deepEqual(aggregate(receipt.result.result), { project: "acme/5", prefer: "pm", pushed: 1, pushFailed: 0,
      pulled: 0, pullFailed: state === "lost card" ? 1 : 0 });
    const log = receipt.stderr.join("\n");
    if (state === "lost card") assert.match(log, /Projects pull card binding changed or disappeared after planning/);
    else assert.doesNotMatch(log, /binding changed|failed/);
    assert.equal(reads, 4);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  const item = (await sdkGet(id, {}, { pmRoot: root })).item;
  assert.deepEqual(item.tags, [tag]);
  assert.equal(item.status, state === "matching Status" ? "closed" : "blocked");
});

for (const initiallyMatched of [true, false]) test(`standalone Status reads the board after repairing a tag (first Status matched: ${initiallyMatched})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Issue attached during node resolution");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "just-attached";
  const cards: BoardNode[] = [];
  const pmRoot = resolvePmRoot(root, root);
  const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const,
    statusField: { id: "status", name: "Status", options: OPTIONS } };
  const local = (await sdkGet(id, {}, { pmRoot })).item;
  const plan = buildProjectPushPlan([local], REF, [], meta.statusField).entries[0]!;
  assert.equal(plan.action, "add-issue");
  await withMockGithub(board(cards, (_req, res, body) => {
    if (body.includes("issueOrPullRequest(number:")) {
      cards.push({ ...(initiallyMatched ? draft(cardId, "Todo", "todo") : draft(cardId)),
        content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } });
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else {
      const call = JSON.parse(body) as GraphqlCall;
      assert.match(call.query, /updateProjectV2ItemFieldValue/);
      assert.equal(call.variables.o, "todo");
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
    }
  }), async server => {
    const row = await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], beforeMutation: [],
        onWrite: [{ layer: "project", name: "fixture-remote-status-edit", run: async context => {
          if (context.path.endsWith(`${id}.toon`)) cards[0]!.fieldValueByName = initiallyMatched
            ? { name: "Done", optionId: "done" }
            : { name: "Todo", optionId: "todo" };
        } }],
      });
      return applyPushEntry(plan, meta, REF, pmRoot, "fixture");
    });
    assert.equal(row.attachment.outcome, "reused");
    assert.equal(row.trackerTag.outcome, "written");
    assert.equal(row.status.outcome, initiallyMatched ? "updated" : "unchanged");
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, initiallyMatched ? 1 : 0);
  });
});

for (const batched of [true, false]) test(`workspace lease release preserves all completed push steps (${batched ? "wave" : "standalone"})`, async t => {
  const root = await tracker(t);
  const cardId = "confirmed-card";
  const tag = projectItemTag(REF, cardId);
  const id = await create(root, "Completed before lease release", batched ? [tag] : []);
  const pmRoot = resolvePmRoot(root, root);
  const settings = await readSettings(pmRoot);
  let completedStatus = false;
  let refusedRelease = false;
  await withMockGithub(board(batched ? [draft(cardId)] : [], (_req, res, body) => {
    if (body.includes("addProjectV2DraftIssue")) {
      assert.equal(batched, false);
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
    } else {
      assert.match(body, /updateProjectV2ItemFieldValue/);
      completedStatus = true;
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
    }
  }), async () => {
    await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
      setActiveExtensionServices({ overrides: [{ layer: "project", name: "fixture-lease-release", service: "lock_acquire",
        run: async ({ payload }) => {
          const { id: lockId, owner } = payload as { id?: string; owner?: string };
          if (lockId !== "github-ownership" || owner === "fixture") return { handled: false };
          const lease = await acquireLockLease(pmRoot, lockId, settings.locks.ttl_seconds, "fixture",
            false, false, settings.locks.wait_ms);
          return { handled: true, result: { release: async () => {
            await lease.release();
            assert.equal(completedStatus, true);
            refusedRelease = true;
            throw new Error("Fixture workspace lease release failed");
          } } };
        },
      }] });
      const { result } = await sync(root, { push: true, apply: true, ids: id });
      assert.equal(refusedRelease, true);
      assert.deepEqual(result, { project: "acme/5", pushed: 1, pushPartial: 1, pushFailed: 0, pulled: 0, pullFailed: 0, prefer: "pm",
        pushReceipts: [{ pmId: id, cardId, outcome: "partial", leaseError: "Projects push workspace lease release failed — Fixture workspace lease release failed",
          attachment: { outcome: batched ? "reused" : "attached" }, trackerTag: { outcome: batched ? "present" : "written" },
          status: { outcome: "updated" } }] });
    });
  });
  assert.deepEqual((await sdkGet(id, {}, { pmRoot })).item.tags, [tag]);
});

for (const statusField of [true, false]) test(`draft cleanup retains the journal when the live tag disappears (Status field: ${statusField})`, async t => {
  const root = await tracker(t);
  const cardId = "retained-draft";
  const tag = projectItemTag(REF, cardId);
  const id = await create(root, "Pending draft", [tag]);
  const pmRoot = resolvePmRoot(root, root);
  const file = projectDraftJournal(root, id);
  const record = JSON.stringify({ boardId: "board", cardId });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, record);
  const read = fs.promises.readFile;
  const remove = fs.promises.rm;
  let interrupted = false;
  let retry = false;
  let leaseProved = false;
  fs.promises.readFile = (async (...args: Parameters<typeof read>) => {
    const result = await read(...args);
    if (args[0] === file && !interrupted) {
      interrupted = true;
      await sdkUpdate(id, { removeTags: [tag] }, { pmRoot });
    }
    return result;
  }) as typeof read;
  fs.promises.rm = async (target, options) => {
    if (target === file && retry) {
      await assert.rejects(withEnv({ PM_LOCK_WAIT_MS: "0" }, () => sdkUpdate(id, { removeTags: [tag] }, { pmRoot })), /lock/i);
      leaseProved = true;
    }
    await remove(target, options);
  };
  /** Restore the filesystem after these native edit checkpoints. */
  const restoreFilesystem = () => {
    fs.promises.readFile = read;
    fs.promises.rm = remove;
  };
  try {
    await withMockGithub(board([draft(cardId)], (_req, res, body) => {
      assert.match(body, /updateProjectV2ItemFieldValue/);
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
    }, statusField), async server => {
      const args = { push: true, apply: true, ids: id };
      await assert.rejects(sync(root, args), (error: unknown) => {
        assert.equal(fs.existsSync(file), true, "a vanished live tag must keep the confirmed draft journal");
        assert.ok(error instanceof Error && "context" in error);
        const { pushReceipts: [receipt] } = error.context as { pushReceipts: { outcome: string; cleanupError?: string }[] };
        assert.equal(receipt?.outcome, "failed");
        assert.match(receipt?.cleanupError ?? "", /tracker tag.*missing/i);
        return true;
      });
      assert.equal(fs.readFileSync(file, "utf8"), record);
      assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 0);
      retry = true;
      const { result } = await sync(root, args);
      assert.equal((result as { pushed: number }).pushed, 1);
      assert.deepEqual((await sdkGet(id, {}, { pmRoot })).item.tags, [tag]);
      assert.equal(fs.existsSync(file), false);
      assert.equal(leaseProved, true, "a native writer must be locked out until journal unlink");
      assert.ok(server.requests.every(request => !request.body.includes("addProjectV2DraftIssue")));
    });
  } finally {
    restoreFilesystem();
  }
});

for (const scenario of ["blocked", "open", "push-only"]) test(`GitHub preference respects applied pull ownership (${scenario})`, async t => {
  const applyPull = scenario !== "push-only";
  const initialStatus = scenario === "blocked" ? "blocked" : "open";
  const root = await tracker(t);
  const id = await create(root, "Pull-owned issue", [], initialStatus);
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "pull-owned";
  const cards = [{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  const provider = board(cards, (_req, res) => jsonResponse(res, 200, {
    data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } },
  }));
  let inventoryReads = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++inventoryReads === 2 && initialStatus === "blocked") {
      await sdkUpdate(id, { status: "open" }, { pmRoot: root });
    }
    provider(req, res, body, base);
  }, async server => {
    const directions = applyPull ? { push: true, pull: true } : {};
    const { result } = await sync(root, { ...directions, apply: true, prefer: "github", ids: id });
    assert.deepEqual(aggregate(result), { project: "acme/5", prefer: "github", pushed: 1, pushFailed: 0, pulled: applyPull ? 1 : 0, pullFailed: 0 });
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{ pmId: id, cardId, outcome: "applied",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" }, status: { outcome: applyPull ? "skipped" : "updated" } }]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, applyPull ? 0 : 1);
  });
  assert.deepEqual((await items(root))[0]?.tags, [projectItemTag(REF, cardId)]);
  assert.equal((await items(root))[0]?.status, applyPull ? "closed" : "open");
});

for (const scenario of ["changed option", "restored option", "untouched option"] as const) test(`GitHub preference fences the planned board Status (${scenario})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Issue awaiting tag repair");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "late-board-status";
  const untouched = scenario === "untouched option";
  const card = { ...draft(cardId, untouched ? "Custom" : "Todo", untouched ? "custom" : "todo"),
    content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } };
  card.fieldValueByName!.updatedAt = "2026-01-01T00:00:00Z";
  let reads = 0;
  const provider = board([card], (_req, res, body) => {
    const { variables } = JSON.parse(body) as GraphqlCall;
    card.fieldValueByName = { name: String(variables.o), optionId: String(variables.o) };
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
  });
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++reads === 3 && !untouched) {
      assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, cardId)]);
      card.fieldValueByName = scenario === "changed option"
        ? { name: "Done", optionId: "done", updatedAt: "2026-01-01T00:00:01Z" }
        : { name: "Todo", optionId: "todo", updatedAt: "2026-01-01T00:00:02Z" };
      if (scenario === "restored option") await sdkUpdate(id, { status: "in_progress" }, { pmRoot: root });
    }
    provider(req, res, body, base);
  }, async server => {
    const receipt = await captureStderr(() => sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id }));
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, untouched ? 1 : 0);
    assert.equal(reads, 3);
    assert.equal(card.fieldValueByName?.optionId, scenario === "changed option" ? "done" : "todo");
    assert.deepEqual(aggregate(receipt.result.result), { project: "acme/5", prefer: "github", pushed: 1, pushFailed: 0, pulled: 0, pullFailed: 0 });
    const { pushPartial, pushReceipts } = receipt.result.result as { pushPartial: number; pushReceipts: unknown[] };
    assert.equal(pushPartial, untouched ? 0 : 1);
    assert.deepEqual(pushReceipts, [{ pmId: id, cardId, outcome: untouched ? "applied" : "partial",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "written" },
      status: untouched ? { outcome: "updated" } : { outcome: "failed", error: "GitHub Status changed after planning. Build a fresh Projects sync plan." } }]);
  });
  assert.equal((await sdkGet(id, {}, { pmRoot: root })).item.status, scenario === "restored option" ? "in_progress" : "open");
});

for (const scenario of [
  { name: "issue reused during lookup", arrival: "issueOrPullRequest", attachment: "reused", assigned: true, preserve: true },
  { name: "issue confirmed by attachment", arrival: "addProjectV2ItemById", attachment: "confirmed", assigned: true, preserve: true },
  { name: "acknowledgement lag with assigned Status", arrival: "addProjectV2ItemById", attachment: "confirmed",
    assigned: true, preserve: true, visibility: "direct" },
  { name: "acknowledgement lag with unset Status", arrival: "addProjectV2ItemById", attachment: "confirmed",
    assigned: false, preserve: false, visibility: "direct" },
  { name: "acknowledgement lag with unavailable card", arrival: "addProjectV2ItemById", attachment: "confirmed",
    assigned: true, preserve: true, visibility: "unavailable" },
  { name: "unset Status on a reused issue", arrival: "issueOrPullRequest", attachment: "reused", assigned: false, preserve: false },
  { name: "new draft", arrival: "addProjectV2DraftIssue", attachment: "attached", assigned: true, preserve: false },
]) test(`GitHub preference fences newly discovered card Status (${scenario.name})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Card missing during planning");
  const newDraft = scenario.attachment === "attached";
  if (!newDraft) await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "discovered-card";
  const card: BoardNode = { ...draft(cardId), content: newDraft ? { __typename: "DraftIssue", title: cardId }
    : { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } };
  if (!scenario.assigned) delete card.fieldValueByName;
  const cards: BoardNode[] = [];
  const provider = board(cards, (_req, res, body) => {
    const { query, variables } = JSON.parse(body) as GraphqlCall;
    if (query.includes(scenario.arrival) && !scenario.visibility) cards.push(card);
    if (query.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else if (query.includes("addProjectV2ItemById")) {
      jsonResponse(res, 200, { data: { addProjectV2ItemById: { item: { id: cardId } } } });
    } else if (query.includes("addProjectV2DraftIssue")) {
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
    } else {
      assert.match(query, /updateProjectV2ItemFieldValue/);
      card.fieldValueByName = { name: "Todo", optionId: String(variables.o) };
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
    }
  });
  await withMockGithub((req, res, body, base) => {
    const { query, variables } = JSON.parse(body) as GraphqlCall;
    if (scenario.visibility === "direct" && query.includes("node(id:$card)")) {
      assert.equal(variables.card, cardId);
      jsonResponse(res, 200, { data: { node: { ...card, project: { id: "board" } } } });
    } else {
      provider(req, res, body, base);
    }
  }, async server => {
    const { result } = await sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id });
    assert.equal(card.fieldValueByName?.optionId, scenario.preserve ? "done" : "todo");
    const directReads = server.requests.filter(request => request.body.includes("node(id:$card)"));
    assert.equal(directReads.length, scenario.visibility ? 1 : 0);
    const writes = server.requests.filter(request => request.body.includes("updateProjectV2ItemFieldValue"));
    assert.equal(writes.length, scenario.preserve ? 0 : 1);
    const statusError = scenario.visibility === "unavailable"
      ? "Projects Status card binding changed or could not be verified. Build a fresh Projects sync plan."
      : "GitHub Status changed after planning. Build a fresh Projects sync plan.";
    assert.deepEqual(result, { project: "acme/5", prefer: "github", pushed: 1, pushPartial: scenario.preserve ? 1 : 0,
      pushFailed: 0, pulled: 0, pullFailed: 0, pushReceipts: [{ pmId: id, cardId, outcome: scenario.preserve ? "partial" : "applied",
        attachment: { outcome: scenario.attachment }, trackerTag: { outcome: "written" },
        status: scenario.preserve ? { outcome: "failed", error: statusError } : { outcome: "updated" } }] });
  });
  const item = (await sdkGet(id, {}, { pmRoot: root })).item;
  assert.deepEqual(item.tags, [projectItemTag(REF, cardId)]);
  assert.equal(item.status, "open");
});

for (const phase of ["changed", "already matching", "unmapped"] as const) for (const batched of [true, false])
  test(`Status requires the tracker tag after repair (${batched ? "wave" : "standalone"}, ${phase})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Tag changed after repair");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cardId = "tag-removed";
  const tag = projectItemTag(REF, cardId);
  const cards = [{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  const provider = board(cards, (_req, res) => jsonResponse(res, 200, {
    data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } },
  }));
  const pmRoot = resolvePmRoot(root, root);
  const journal = projectDraftJournal(root, id);
  if (!batched) {
    // Recover a known draft that now wraps an issue, so issue ownership can still resolve the card after tag removal.
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId }));
  }
  /** Make a native edit after proving the tag write completed. */
  async function removeTrackerTag() {
    assert.deepEqual((await sdkGet(id, {}, { pmRoot })).item.tags, [tag]);
    await sdkUpdate(id, { removeTags: [tag], ...(phase === "unmapped" ? { status: "blocked" } : {}) }, { pmRoot });
    if (phase === "already matching") cards[0]!.fieldValueByName = { name: "Todo", optionId: "todo" };
  }
  let inventoryReads = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++inventoryReads === (batched ? 3 : 2)) await removeTrackerTag();
    provider(req, res, body, base);
  }, async server => {
    const local = (await sdkGet(id, {}, { pmRoot })).item;
    const meta = { id: "board", title: "Fixture board", url: "", ownerType: "organization" as const,
      statusField: { id: "status", name: "Status", options: OPTIONS } };
    const plan = buildProjectPushPlan([local], REF, [], meta.statusField).entries[0]!;
    const row = batched
      ? ((await sync(root, { push: true, apply: true, ids: id })).result as { pushReceipts: Array<Record<string, unknown>> }).pushReceipts[0]!
      : await applyPushEntry(plan, meta, REF, pmRoot, "fixture");
    assert.equal(row.cardId, cardId);
    assert.equal(row.outcome, "partial");
    if (batched) assert.deepEqual(row.trackerTag, { outcome: "written" });
    else {
      const trackerTag = row.trackerTag as { outcome: string; error?: string };
      assert.equal(trackerTag.outcome, "written");
      assert.match(trackerTag.error ?? "", /tracker tag.*missing/i);
      assert.equal(fs.readFileSync(journal, "utf8"), JSON.stringify({ boardId: "board", cardId }));
    }
    assert.deepEqual(row.status, { outcome: "failed", error: "The tracker tag for the Projects card is missing." });
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  assert.deepEqual((await sdkGet(id, {}, { pmRoot })).item.tags ?? [], []);
});

test("an unreadable journal directory refuses the push before mutation", async t => {
  const root = await tracker(t);
  const id = await create(root, "Linked", [projectItemTag(REF, "status")]);
  const runtime = path.join(resolvePmRoot(root, root), "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "github-project-push"), "");
  await withMockGithub(board([draft("status")]), async server => {
    await assert.rejects(sync(root, { push: true, apply: true, ids: id }), /Could not read Projects draft recovery directory/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

test("a Status wave refuses a deleted target and serializes overdue tag writes", async t => {
  const root = await tracker(t);
  const deleted = await create(root, "Deleted after planning", [projectItemTag(REF, "deleted")]);
  const retagged = await create(root, "Tag removed after planning", [projectItemTag(REF, "retagged")]);
  await own(root, retagged, "https://github.com/acme/widgets/issues/7");
  const cards = [draft("deleted"), { ...draft("retagged"),
    content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } },
  }];
  let inventories = 0;
  const provider = board(cards, (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    assert.equal(call.variables.i, "retagged");
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "retagged" } } } });
  });
  await withMockGithub(async (request, response, body, base) => {
    if (body.includes("items(first:") && ++inventories === 2) {
      pm(root, ["delete", deleted, "--message", "Fixture delete"]);
      await sdkUpdate(retagged, { removeTags: [projectItemTag(REF, "retagged")] }, { pmRoot: root });
    }
    provider(request, response, body, base);
  }, async server => {
    const result = (await sync(root, { push: true, apply: true })).result as { pushed: number; pushFailed: number; pushReceipts: Record<string, unknown>[] };
    assert.equal(result.pushed, 1);
    assert.equal(result.pushFailed, 1);
    assert.equal(result.pushReceipts.find(row => row.pmId === deleted)?.outcome, "failed");
    assert.deepEqual(result.pushReceipts.find(row => row.pmId === retagged)?.trackerTag, { outcome: "written" });
    assert.equal(inventories, 3);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("an incomplete refresh refuses the whole Status wave before dispatch", async t => {
  const root = await tracker(t);
  const id = await create(root, "Linked", [projectItemTag(REF, "status")]);
  let inventories = 0;
  const good = board([draft("status")]);
  await withMockGithub((request, response, body, base) => {
    if (body.includes("items(first:") && ++inventories === 2) {
      jsonResponse(response, 200, { data: { node: null } });
    } else {
      good(request, response, body, base);
    }
  }, async server => {
    const result = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true, ids: id }), /Sync wrote nothing/));
    assert.match(result.stderr.join("\n"), /incomplete Projects board inventory/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

test("a legacy malformed draft journal requires verified identity while pull owns Status", async t => {
  const root = await tracker(t);
  const cardId = "reconciled-draft";
  const id = await create(root, "Explicit link", [projectItemTag(REF, cardId)]);
  const pmRoot = resolvePmRoot(root, root);
  const location = path.join(pmRoot, "runtime", "github-project-push");
  fs.mkdirSync(location, { recursive: true });
  const key = createHash("sha256").update(JSON.stringify([REF.owner, REF.number, id])).digest("hex");
  const journal = path.join(location, `${key}.json`);
  fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId: 123 }));
  await withMockGithub(board([draft(cardId)]), async server => {
    const previous = fs.readFileSync(journal);
    const disputed = (await sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id })).result as {
      pushed: number; pullFailed: number; pushFailed: number; pulled: number; pushReceipts: { attachment: { outcome: string } }[];
    };
    assert.equal(disputed.pushed, 0);
    assert.equal(disputed.pulled, 1);
    assert.equal(disputed.pushFailed, 1);
    assert.equal(disputed.pushReceipts[0]?.attachment.outcome, "unknown");
    assert.deepEqual(fs.readFileSync(journal), previous);
    await sdkUpdate(id, { status: "open" }, { pmRoot });
    fs.writeFileSync(journal, JSON.stringify({ boardId: "board", cardId }));
    const result = (await sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id })).result as {
      pushed: number; pulled: number; pushReceipts: unknown[];
    };
    assert.equal(result.pushed, 0);
    assert.equal(result.pulled, 1);
    assert.deepEqual(result.pushReceipts, [{ pmId: id, cardId, outcome: "unchanged",
      attachment: { outcome: "reused" }, trackerTag: { outcome: "present" }, status: { outcome: "skipped" } }]);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  assert.equal(fs.existsSync(journal), false);
  assert.equal((await sdkGet(id, {}, { pmRoot })).item.status, "closed");
});

test("an accepted Status with a lost response remains unconfirmed without replaying", async t => {
  const root = await tracker(t);
  const id = await create(root, "Status timeout", [projectItemTag(REF, "status")]);
  const nodes = [draft("status")];
  await withMockGithub(board(nodes, (_req, res, body) => {
    assert.match(body, /updateProjectV2ItemFieldValue/);
    nodes[0] = draft("status", "Todo", "todo");
    jsonResponse(res, 502, {});
  }), async server => {
    const args = { push: true, apply: true, ids: id };
    await assert.rejects(sync(root, args), (error: unknown) => {
      const { pushed, pushReceipts: [row] } = readFailedProjectsPush(error);
      assert.equal(pushed, 0);
      assert.equal(row!.status.outcome, "unknown");
      assert.match(row!.status.error!, /HTTP 502/);
      return true;
    });
    const repeated = (await sync(root, args)).result as { pushed: number };
    assert.equal(repeated.pushed, 0);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("a throttled draft retries and definitive HTTP rejection permits a corrected push", async t => {
  const root = await tracker(t);
  const id = await create(root, "Rejected input");
  let attempts = 0;
  await withMockGithub(board([], (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    attempts++;
    if (attempts === 1) jsonResponse(res, 429, {}, { "Retry-After": "0" });
    else if (attempts === 2) jsonResponse(res, 422, {});
    else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "corrected" } } } });
  }, false), async () => {
    const args = { push: true, apply: true, ids: id };
    const refused = await captureStderr(() => assert.rejects(sync(root, args), /Sync wrote nothing/));
    assert.match(refused.stderr.join("\n"), /HTTP 429; retrying/);
    assert.match(refused.stderr.join("\n"), /HTTP 422/);
    assert.equal(attempts, 2);
    const receipt = (await sync(root, args)).result as { pushReceipts: unknown[] };
    assert.deepEqual(receipt.pushReceipts, [{ pmId: id, cardId: "corrected", outcome: "applied",
      attachment: { outcome: "attached" }, status: { outcome: "skipped" }, trackerTag: { outcome: "written" } }]);
    assert.equal(attempts, 3);
  });
});

for (const type of ["RATE_LIMIT", "RATE_LIMITED"]) test(`a GraphQL request-level rate limit allows a later draft push (${type})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Retry after quota reset");
  const journal = projectDraftJournal(root, id);
  let limited = true;
  await withMockGithub(board([], (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    if (limited) jsonResponse(res, 200, { errors: [{ type, message: "Fixture GraphQL rate limit" }] }, { "X-RateLimit-Remaining": "0" });
    else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "after-reset" } } } });
  }, false), async server => {
    const args = { push: true, apply: true, ids: id };
    await assert.rejects(sync(root, args), (error: unknown) => {
      assert.ok(error instanceof Error && "context" in error);
      assert.match(error.message, /Sync wrote nothing/);
      const { pushReceipts } = error.context as { pushReceipts: Array<{ attachment: { outcome: string } }> };
      assert.equal(pushReceipts[0]!.attachment.outcome, "failed");
      return true;
    });
    assert.equal(fs.existsSync(journal), false);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
    limited = false;
    const { result } = await sync(root, args);
    assert.equal((result as { pushed: number }).pushed, 1);
    assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, "after-reset")]);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 2);
  });
});

for (const [shape, fields] of [
  ["nested payload", { data: { addProjectV2DraftIssue: { projectItem: null } }, path: ["addProjectV2DraftIssue", "projectItem"] }],
  ["execution path alone", { path: ["addProjectV2DraftIssue"] }],
  ["explicit null data", { data: null }],
] as const) test(`draft execution evidence retains an unconfirmed reservation (${shape})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Dispatched draft");
  const journal = projectDraftJournal(root, id);
  const cards: BoardNode[] = [];
  await withMockGithub(board(cards, (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    cards.push(draft("executed"));
    const { path: errorPath, ...execution } = fields as { path?: readonly string[]; data?: unknown };
    jsonResponse(res, 200, { ...execution, errors: [{
      type: shape === "nested payload" ? "FORBIDDEN" : "RATE_LIMITED", message: "Fixture execution error",
      ...(errorPath ? { path: errorPath } : {}),
    }] });
  }, false), async server => {
    const args = { push: true, apply: true, ids: id };
    for (let retry = 0; retry < 2; retry++) {
      await assert.rejects(sync(root, args), (error: unknown) => {
        assert.match(String(error), /could not confirm any writes/);
        assert.equal(readFailedProjectsPush(error).pushReceipts[0]!.attachment.outcome, "unknown");
        return true;
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), { boardId: "board" });
    }
    assert.equal(cards.length, 1);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

for (const recovered of [false, true]) test(`draft journal survives disputed Status revalidation (recovered wave: ${recovered})`, async t => {
  const root = await tracker(t);
  const cardId = "late-claim";
  const tag = projectItemTag(REF, cardId);
  const id = await create(root, "Draft owner", recovered ? [tag] : []);
  const peer = await create(root, "Peer");
  const journal = projectDraftJournal(root, id);
  const record = JSON.stringify({ boardId: "board", cardId });
  const cards = recovered ? [draft(cardId)] : [];
  if (recovered) {
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, record);
  }
  const provider = board(cards, (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    cards.push(draft(cardId));
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
  });
  let inventories = 0;
  await withMockGithub(async (req, res, body, base) => {
    if (body.includes("items(first:") && ++inventories === 3) {
      assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [tag]);
      await sdkUpdate(peer, { addTags: [tag] }, { pmRoot: root });
    }
    provider(req, res, body, base);
  }, async server => {
    const args = { push: true, apply: true, ids: id };
    const run = () => sync(root, args);
    type Result = { pushReceipts: { status: { outcome: string; error?: string } }[] };
    const result = recovered
      ? await run().then(() => assert.fail("a disputed wave cannot write Status"), (error: unknown) => {
        assert.ok(error instanceof Error && "context" in error);
        return error.context as Result;
      })
      : (await run()).result as Result;
    const receipt = result.pushReceipts[0]!;
    assert.equal(receipt.status.outcome, "failed");
    assert.match(receipt.status.error ?? "", /claim|multiple|conflict/i);
    assert.equal(fs.readFileSync(journal, "utf8"), record);
    await sdkUpdate(id, { removeTags: [tag] }, { pmRoot: root });
    await sdkUpdate(peer, { removeTags: [tag] }, { pmRoot: root });
    cards[0]!.fieldValueByName = { name: "Todo", optionId: "todo" };
    const retry = (await run()).result as { pushReceipts: { attachment: { outcome: string }; cardId: string }[] };
    assert.equal(retry.pushReceipts[0]?.attachment.outcome, "reused");
    assert.equal(retry.pushReceipts[0]?.cardId, cardId);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, recovered ? 0 : 1);
  });
});

for (const scenario of ["new draft", "recovered wave", "unknown Status"]) test(`confirmed draft remains bound through Status settlement (${scenario})`, async t => {
  const root = await tracker(t);
  const cardId = "draft-through-status";
  const tag = projectItemTag(REF, cardId);
  const recovered = scenario === "recovered wave";
  const id = await create(root, "Preserve pending draft", recovered ? [tag] : []);
  const journal = projectDraftJournal(root, id);
  const record = JSON.stringify({ boardId: "board", cardId });
  const cards = recovered ? [draft(cardId)] : [];
  if (recovered) {
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, record);
  }
  let journalDuringStatus: string | undefined;
  let statusAttempts = 0;
  await withMockGithub(board(cards, async (_req, res, body) => {
    if (body.includes("addProjectV2DraftIssue")) {
      cards.push(draft(cardId));
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
    } else {
      assert.match(body, /updateProjectV2ItemFieldValue/);
      statusAttempts++;
      journalDuringStatus = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : undefined;
      cards[0]!.fieldValueByName = { name: "Todo", optionId: "todo" };
      if (scenario === "unknown Status") jsonResponse(res, 502, {});
      else {
        await sdkUpdate(id, { removeTags: [tag] }, { pmRoot: root });
        jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
      }
    }
  }), async server => {
    const args = { push: true, apply: true, ids: id };
    const first = (await sync(root, args)).result as { pushReceipts: Array<{ outcome: string; status: { outcome: string }; cleanupError?: string }> };
    assert.equal(journalDuringStatus, record);
    assert.equal(first.pushReceipts[0]!.outcome, "partial");
    if (scenario === "unknown Status") {
      assert.equal(first.pushReceipts[0]!.status.outcome, "unknown");
      await sdkUpdate(id, { removeTags: [tag] }, { pmRoot: root });
    } else {
      assert.equal(first.pushReceipts[0]!.status.outcome, "updated");
      assert.match(first.pushReceipts[0]!.cleanupError ?? "", /tracker tag.*missing/i);
    }
    assert.equal(fs.readFileSync(journal, "utf8"), record);
    const retry = (await sync(root, args)).result as { pushReceipts: unknown[] };
    assert.deepEqual(retry.pushReceipts, [{ pmId: id, cardId, outcome: "applied", attachment: { outcome: "reused" },
      status: { outcome: "unchanged" }, trackerTag: { outcome: "written" } }]);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(cards.length, 1);
    assert.equal(statusAttempts, 1);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, recovered ? 0 : 1);
  });
});

for (const action of ["attachment", "status"] as const) test(`Projects execution errors keep ${action} delivery uncertain`, async t => {
  const root = await tracker(t);
  const linked = action === "status";
  const id = await create(root, "Uncertain provider write", linked ? [projectItemTag(REF, "card")] : []);
  if (!linked) await own(root, id, "https://github.com/acme/widgets/issues/7");
  const mutation = linked ? "updateProjectV2ItemFieldValue" : "addProjectV2ItemById";
  await withMockGithub(board(linked ? [draft("card")] : [], (_req, res, body) => {
    if (body.includes("issueOrPullRequest")) {
      jsonResponse(res, 200, { data: { repository: { issueOrPullRequest: { id: "issue-node" } } } });
    } else {
      assert.ok(body.includes(mutation));
      const field = linked ? "projectV2Item" : "item";
      jsonResponse(res, 200, { data: { [mutation]: { [field]: null } },
        errors: [{ type: "FORBIDDEN", message: "Fixture execution failed", path: [mutation, field] }] });
    }
  }), async server => {
    await assert.rejects(sync(root, { push: true, apply: true, ids: id }), (error: unknown) => {
      assert.match(String(error), /could not confirm any writes/);
      assert.deepEqual(readFailedProjectsPush(error).pushReceipts[0]![action], { outcome: "unknown", error: "Fixture execution failed" });
      return true;
    });
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 1);
  });
});

test("a definitive draft refusal survives failed journal cleanup and can be retried", async t => {
  const root = await tracker(t);
  const id = await create(root, "Refused then corrected");
  const file = projectDraftJournal(root, id);
  let attempts = 0;
  await withMockGithub(board([], (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    if (++attempts === 1) {
      fs.renameSync(file, file + ".retained");
      fs.mkdirSync(file);
      jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Fixture definitive refusal" }] });
    } else {
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "after-refusal" } } } });
    }
  }, false), async () => {
    const options = { push: true, apply: true, ids: id };
    await assert.rejects(sync(root, options), (error: unknown) => {
      assert.ok(error instanceof Error && "context" in error);
      const { pushReceipts: [row] } = error.context as { pushReceipts: Array<{ outcome: string; attachment: unknown; cleanupError?: string }> };
      assert.equal(row!.outcome, "failed");
      assert.deepEqual(row!.attachment, { outcome: "failed", error: "GitHub GraphQL error: Fixture definitive refusal." });
      assert.match(row!.cleanupError!, /could not record the confirmed draft refusal.*draft recovery cleanup failed/);
      return true;
    });
    assert.equal(attempts, 1);
    fs.rmdirSync(file);
    // Model the persisted refusal after fixing an obstructed runtime directory.
    fs.writeFileSync(file, JSON.stringify({ boardId: "board", refused: true }));
    const { result } = await sync(root, options);
    assert.deepEqual((result as { pushReceipts: unknown[] }).pushReceipts, [{ pmId: id, cardId: "after-refusal", outcome: "applied",
      attachment: { outcome: "attached" }, status: { outcome: "skipped" }, trackerTag: { outcome: "written" } }]);
    assert.equal(attempts, 2);
    assert.equal(fs.existsSync(file), false);
  });
});

test("a persisted draft refusal remains definitive until journal unlink succeeds", async t => {
  const root = await tracker(t);
  const id = await create(root, "Refusal with a durable marker");
  const journal = projectDraftJournal(root, id);
  let attempts = 0;
  let blocked = true;
  const remove = fs.promises.rm;
  fs.promises.rm = async (file, options) => {
    if (file === journal && blocked) throw new Error("Fixture journal unlink failure");
    await remove(file, options);
  };
  /** Restore the actual filesystem function after this single journal fault test. */
  const restoreRemove = () => { fs.promises.rm = remove; };
  try {
    await withMockGithub(board([], (_req, res) => {
      if (++attempts === 1) jsonResponse(res, 200, { errors: [{ type: "FORBIDDEN", message: "Fixture denied" }] });
      else jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "accepted-after-unlink" } } } });
    }, false), async () => {
      const options = { push: true, apply: true, ids: id };
      for (const expected of ["Fixture denied", "GitHub refused the earlier draft"]) {
        await assert.rejects(sync(root, options), (error: unknown) => {
          assert.ok(error instanceof Error && "context" in error);
          assert.match(error.message, /Sync wrote nothing/);
          const { pushReceipts: [row] } = error.context as {
            pushReceipts: Array<{ attachment: { outcome: string; error: string }; cleanupError: string }>;
          };
          assert.equal(row!.attachment.outcome, "failed");
          assert.ok(row!.attachment.error.includes(expected));
          assert.match(row!.cleanupError, /Fixture journal unlink failure/);
          return true;
        });
        assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), { boardId: "board", refused: true });
        assert.equal(attempts, 1);
      }
      blocked = false;
      const { result } = await sync(root, options);
      assert.equal((result as { pushed: number }).pushed, 1);
      assert.equal(attempts, 2);
      assert.equal(fs.existsSync(journal), false);
    });
  } finally {
    restoreRemove();
  }
});

for (const executed of [false, true]) test(`blank provider diagnostics keep typed attachment and Status failures visible (execution: ${executed})`, async t => {
  const root = await tracker(t);
  const draftId = await create(root, "Attachment with blank detail");
  const statusId = await create(root, "Status with blank detail", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([draft("linked")], (_req, res, body) => {
    const mutation = body.includes("addProjectV2DraftIssue") ? "addProjectV2DraftIssue" : "updateProjectV2ItemFieldValue";
    const errors = [{ type: "FORBIDDEN", message: "" }];
    if (executed && mutation === "updateProjectV2ItemFieldValue") errors.push({ type: "FORBIDDEN", message: " " });
    jsonResponse(res, 200, executed ? { data: { [mutation]: null }, errors } : { errors });
  }), async server => {
    await assert.rejects(sync(root, { push: true, apply: true }), (error: unknown) => {
      assert.ok(error instanceof Error && "context" in error);
      assert.match(error.message, executed ? /Sync could not confirm any writes; 2 operation/ : /Sync wrote nothing; 2 operation/);
      const { pushFailed, pushReceipts } = error.context as { pushFailed: number; pushReceipts: Array<{
        pmId: string; outcome: string; attachment: unknown; status: unknown;
      }> };
      assert.equal(pushFailed, 2);
      for (const row of pushReceipts) assert.equal(row.outcome, "failed");
      const outcome = executed ? "unknown" : "failed";
      const requestError = "GitHub GraphQL error (HTTP 200).";
      assert.deepEqual(pushReceipts.find(row => row.pmId === draftId)?.attachment,
        { outcome, error: executed ? "GitHub did not confirm the Projects attachment." : requestError });
      assert.deepEqual(pushReceipts.find(row => row.pmId === statusId)?.status,
        { outcome, error: executed ? "GitHub did not confirm the Projects Status update." : requestError });
      return true;
    });
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 2);
  });
});

let projectsConsumerTarball: Buffer | undefined;

for (const launcher of ["npx", "bunx"] as const) {
  const availability = launcher === "bunx" ? spawnSync(launcher, ["--version"]) : undefined;
  const launcherMissing = (availability?.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  test(`packed npm and Bun consumers expose the same Projects partial receipt in JSON and TOON (${launcher})`, {
    timeout: 180_000,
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
        }), async server => {
          const args = [...launcherArgs, "--path", pmRoot, "github", "project", "sync", "acme/5", "--push", "--apply", "--ids", item.id];
          if (format === "json") args.push("--json");
          const result = await boundedCli(launcher, args, repository, { ...env, PM_GITHUB_API_BASE: server.baseUrl }, 60_000);
          assert.equal(result.code, 0, result.stderr + result.stdout);
          const decoded = format === "json" ? JSON.parse(result.stdout) as unknown : decodeToon(result.stdout);
          const { pushed, pushPartial, pushReceipts } = decoded as { pushed: number; pushPartial: number; pushReceipts: unknown[] };
          assert.equal(pushed, 1);
          assert.equal(pushPartial, 1);
          const row = { pmId: item.id, cardId, outcome: "partial", attachment: { outcome: "attached" },
            status: { outcome: "failed", error: "GitHub GraphQL error: Fixture Status refusal." }, trackerTag: { outcome: "written" } };
          assert.deepEqual(pushReceipts, [row]);
          assert.match(result.stderr, /1 partial/);
        });
        assert.deepEqual((await sdkGet(item.id, {}, { pmRoot })).item.tags, [projectItemTag(REF, cardId)]);
      }
    });
  });
}

test("project import applies configured terminal aliases with SDK lifecycle fidelity and stable pull previews", async t => {
  const root = await tracker(t);
  await schemaAddStatus("verified", { alias: ["settled"], role: ["terminal", "terminal_done"] }, { pmRoot: root, noExtensions: true });
  const id = await create(root, "Linked", [projectItemTag(REF, "linked")]);
  const nodes = [draft("linked"), draft("created")];
  await withMockGithub(board(nodes), async () => {
    const ext = await harness;
    const request = { command: "github project import", args: ["acme/5"], pmRoot: root, global: { json: true } };
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
      await assert.rejects(ext.runCommand({ ...request, options: { "status-map": ["settled=Done"] } }), { code: "extension_flag_value_invalid" });
      await ext.runCommand({ ...request, options: { "status-map": "settled=Done" } });
    });
    const written = await items(root);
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
  const root = await tracker(t);
  const retained = [projectItemTag(REF, "linked"), "area,api", '["json"]'];
  const id = await create(root, "Linked", retained);
  await withMockGithub(board([draft("linked", "Todo", "todo")]), async () => {
    const ext = await harness;
    await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, () => ext.runCommand({ command: "github project import", args: ["acme/5"], options: {}, pmRoot: root, global: { json: true } }));
  });
  assert.deepEqual(new Set((await items(root)).find(item => item.id === id)!.tags), new Set(retained));
});

test("project import skips an identical closed item and can update its body without closing again", async t => {
  const root = await tracker(t);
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
      const [item] = await items(root);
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
  const root = await tracker(t);
  const ext = await harness;
  const request = { command: "github project import", args: ["acme/5"], options: {}, pmRoot: root, global: { json: true } };
  const client = { pmRoot: root, noExtensions: true };
  const cardId = "lifecycle-card";
  await withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined }, async () => {
    await withMockGithub(board([draft(cardId, "Todo", "todo")]), () => ext.runCommand(request));
    const [item] = await items(root);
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
  const root = await tracker(t);
  const first = draft("First", "In Progress", "doing");
  const second = draft("Second", "Todo", "todo");
  const id = await create(root, "Linked", [projectItemTag(REF, "First"), projectItemTag(REF, "Second")]);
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
        assert.deepEqual((await items(root)).map(item => item.id), [id]);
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
    const root = await tracker(t);
    await create(root, "Linked", [projectItemTag(REF, "linked"), "area,api", '["json"]']);
    let mutations = 0;
    await withMockGithub(board([draft("linked")], (_req, res) => {
      mutations++;
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "linked" } } } });
    }), async () => {
      const result = await sync(root, { push: true, pull: true, apply: true, prefer });
      assert.deepEqual(aggregate(result.result), { project: "acme/5", pushed: prefer === "pm" ? 1 : 0, pushFailed: 0, pulled: prefer === "github" ? 1 : 0, pullFailed: 0, prefer });
    });
    assert.equal(mutations, prefer === "pm" ? 1 : 0);
    const local = (await items(root))[0];
    assert.ok(local.tags!.includes("area,api") && local.tags!.includes('["json"]'));
    assert.equal(local.status, prefer === "pm" ? "open" : "closed");
    if (prefer === "github") assert.equal(local.close_reason, "GitHub project status → closed");
  });
}

test("project pull preserves canceled lifecycle metadata and reports a failed terminal close", async t => {
  const root = await tracker(t);
  await create(root, "Cancel", [projectItemTag(REF, "cancel")]);
  const closedId = await create(root, "Terminal", [projectItemTag(REF, "terminal")]);
  pm(root, ["update", closedId, "--status", "canceled", "--close-reason", "Fixture cancellation"]);
  await withMockGithub(board([draft("cancel", "Canceled", "cancel"), draft("terminal")]), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { pull: true, apply: true }));
    assert.deepEqual(aggregate(result.result), { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 1, prefer: "pm" });
    assert.match(stderr.join("\n"), /1 failed/);
    const refused = await captureStderr(() =>
      assert.rejects(sync(root, { pull: true, apply: true, ids: closedId }), /Sync wrote nothing; 1 operation/));
    assert.ok(refused.stderr.some(line => line.includes(`pull ${closedId}`)));
  });
  const local = (await items(root)).find(i => i.title === "Cancel");
  assert.equal(local?.status, "canceled");
  assert.equal(local?.close_reason, "GitHub project status → canceled");
});

test("project push continues after remote failures and fails when the entire batch fails", async t => {
  const root = await tracker(t);
  const missing = await create(root, "Missing issue", ["gh:acme/widgets#99"]);
  await own(root, missing, "https://github.com/acme/widgets/issues/99");
  await create(root, "Rejected draft");
  await create(root, "No id draft");
  const ok = await create(root, "Good draft");
  await withMockGithub(board([], (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("issueOrPullRequest")) jsonResponse(res, 200, { data: { repository: null } });
    else if (call.variables.t === "Rejected draft") jsonResponse(res, 200, { errors: [{ message: "Rejected by board" }] });
    else if (call.variables.t === "No id draft") jsonResponse(res, 200, { data: { addProjectV2DraftIssue: null } });
    else if (call.query.includes("addProjectV2DraftIssue")) jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "good" } } } });
    else jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "good" } } } });
  }), async () => {
    const { result, stderr } = await captureStderr(() => sync(root, { push: true, apply: true }));
    assert.deepEqual(aggregate(result.result), { project: "acme/5", pushed: 1, pushFailed: 3, pulled: 0, pullFailed: 0, prefer: "pm" });
    assert.match(stderr.join("\n"), /could not resolve node id/);
    assert.match(stderr.join("\n"), /returned no item id/);
    await assert.rejects(sync(root, { push: true, apply: true, ids: missing }), /Sync wrote nothing; 1 operation/);
  });
  assert.ok((await items(root)).find(i => i.id === ok)?.tags?.includes(projectItemTag(REF, "good")));
  assert.deepEqual((await items(root)).find(i => i.id === missing)?.tags, ["gh:acme/widgets#99"]);
});

test("project push attaches an issue without a Status field and rejects a missing attachment id", async t => {
  const root = await tracker(t);
  const id = await create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  let omitId = true;
  await withMockGithub(board([], (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    const data = call.query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue" } } }
      : { addProjectV2ItemById: omitId ? {} : { item: { id: "attached" } } };
    jsonResponse(res, 200, { data });
  }, false), async server => {
    await assert.rejects(sync(root, { apply: true, push: true }), /could not confirm any writes/);
    omitId = false;
    const result = await sync(root, { apply: true, push: true });
    assert.equal((result.result as { pushed: number }).pushed, 1);
    assert.ok(server.requests.every(r => !r.body.includes("updateProjectV2ItemFieldValue")));
  });
  assert.ok((await items(root)).find(i => i.id === id)?.tags?.includes(projectItemTag(REF, "attached")));
});

test("empty project sync previews report nothing to push or pull", async t => {
  const root = await tracker(t);
  await withMockGithub(board([]), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { "no-add-missing": true }));
    assert.deepEqual(result.result, { dryRun: true, project: "acme/5", push: { actionable: 0, statusSkipped: 0 }, pull: { actionable: 0, statusSkipped: 0 } });
    assert.match(stderr.join("\n"), /nothing to push/);
    assert.match(stderr.join("\n"), /nothing to pull/);
  });
});

test("project sync reports a lost local item after a successful remote attachment", async t => {
  const root = await tracker(t);
  const id = await create(root, "Concurrent deletion");
  await withMockGithub(board([], (_req, res, body) => {
    const call = JSON.parse(body) as GraphqlCall;
    if (call.query.includes("addProjectV2DraftIssue")) {
      pm(root, ["delete", id, "--message", "Fixture concurrent deletion"]);
      jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: "remote-created" } } } });
    } else jsonResponse(res, 200, { data: {} });
  }), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { apply: true }));
    assert.deepEqual(aggregate(result.result), { project: "acme/5", pushed: 1, pushFailed: 0, pulled: 0, pullFailed: 0, prefer: "pm" });
    assert.match(stderr.join("\n"), /linked but tag write failed/);
    const { pushReceipts, pushPartial } = result.result as { pushReceipts: { outcome: string; cardId: string; trackerTag: { outcome: string } }[]; pushPartial: number };
    assert.equal(pushPartial, 1);
    assert.equal(pushReceipts[0]?.cardId, "remote-created");
    assert.equal(pushReceipts[0]?.outcome, "partial");
    assert.equal(pushReceipts[0]?.trackerTag.outcome, "failed");
  });
  assert.deepEqual(await items(root), []);
});

test("project sync validates the token and reference before contacting GitHub", async t => {
  const root = await tracker(t);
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
  const root = await tracker(t);
  await create(root, "Draft");
  const owned = await create(root, "Issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  await create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }], undefined, false), async () => {
    const { stderr, result } = await captureStderr(() => sync(root, { push: true }));
    assert.equal((result.result as { push: { actionable: number } }).push.actionable, 2);
    assert.match(stderr.join("\n"), /add draft\n/);
    assert.match(stderr.join("\n"), /add issue acme\/widgets#7\n/);
  });
});

test("project sync reports missing mutation IDs without treating a malformed reference as ownership", async t => {
  const root = await tracker(t);
  await create(root, "Draft with missing remote id");
  await create(root, "Malformed issue", ["gh:broken#7"]);
  await withMockGithub(board([], (_req, res) => jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: {} } } })), async () => {
    const { stderr } = await captureStderr(() => assert.rejects(sync(root, { push: true, apply: true }), /failed/));
    assert.match(stderr.join("\n"), /returned no item id/);
    assert.doesNotMatch(stderr.join("\n"), /could not resolve node id for broken#7/);
  });
});

test("project pull-only preview treats an absent board status as no information", async t => {
  const root = await tracker(t);
  await create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }]), async () => {
    const { result, stderr } = await captureStderr(() => sync(root, { pull: true }));
    assert.equal((result.result as { push?: unknown }).push, undefined);
    assert.match(stderr.join("\n"), /nothing to pull/);
  });
});

test("project push preview names a previously unset Status option", async t => {
  const root = await tracker(t);
  await create(root, "Linked", [projectItemTag(REF, "linked")]);
  await withMockGithub(board([{ id: "linked", content: { __typename: "DraftIssue" } }]), async () => {
    const { stderr } = await captureStderr(() => sync(root, { push: true }));
    assert.match(stderr.join("\n"), /\(none\) → Todo/);
  });
});


test("project push refuses a missing identity from the real attachment response", async t => {
  const root = await tracker(t);
  const owned = await create(root, "Linked issue", ["gh:acme/widgets#7"]);
  await own(root, owned, "https://github.com/acme/widgets/issues/7");
  const apply = () => sync(root, { push: true, apply: true });
  const incomplete = { fieldValueByName: { name: "Done", optionId: "done" }, content: {
    __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" },
  } };
  await withMockGithub(board([incomplete]), async server => {
    await assert.rejects(apply(), /incomplete Projects board inventory/);
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
  await withMockGithub(board([], (_req, res, body) => {
    const query = (JSON.parse(body) as GraphqlCall).query;
    jsonResponse(res, 200, { data: query.includes("issueOrPullRequest") ? { repository: { issueOrPullRequest: { id: "issue" } } } : { addProjectV2ItemById: { item: {} } } });
  }), async server => {
    const { stderr } = await captureStderr(() => assert.rejects(apply(), /failed/));
    assert.match(stderr.join("\n"), /returned no item id/);
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2ItemById")).length, 1);
    assert.ok(server.requests.every(request => !request.body.includes("updateProjectV2ItemFieldValue")));
  });
  assert.deepEqual((await items(root)).find(item => item.id === owned)?.tags, ["gh:acme/widgets#7"]);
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
    /** Inject a peer's native mutation at every provider-response boundary, including after local planning. */
    function interleaved(id: string, handler: MockGithubHandler): MockGithubHandler {
      return async (...args) => {
        const step = boundaries.get(id)! + 1;
        boundaries.set(id, step);
        await mutateItem({ pmRoot, settings, id, author: "peer", op: "update", mutate: document => {
          document.metadata.tags = [...document.metadata.tags, `peer, step ${step}`];
          return { changedFields: ["tags"] };
        } });
        expected.set(id, (await sdkGet(id, {}, { pmRoot })).item.tags!);
        await handler(...args);
      };
    }
    await withMockGithub(interleaved(imported.id, board([node])), async () => {
      await (await harness).runCommand({ command: "github project import", args: ["acme/5"], options: {}, pmRoot, global: { json: true } });
    });
    const afterImport = (await sdkGet(imported.id, {}, { pmRoot })).item;
    assert.deepEqual(new Set(afterImport.tags), new Set([...expected.get(imported.id)!, projectItemTag(REF, "native-import")]));
    await withMockGithub(interleaved(pushed.id, board([], (_req, res, body) => jsonResponse(res, 200, { data: body.includes("addProjectV2DraftIssue")
      ? { addProjectV2DraftIssue: { projectItem: { id: "native-push" } } }
      : { updateProjectV2ItemFieldValue: { projectV2Item: { id: "native-push" } } } }))), async () => {
      const result = await sync(pmRoot, { apply: true, push: true, ids: pushed.id });
      assert.equal((result.result as { pushed: number }).pushed, 1);
    });
    const afterPush = (await sdkGet(pushed.id, {}, { pmRoot })).item;
    assert.deepEqual(new Set(afterPush.tags), new Set([...expected.get(pushed.id)!, projectItemTag(REF, "native-push")]));
    assert.equal(boundaries.get(imported.id), 2);
    assert.equal(boundaries.get(pushed.id), 6);
  });
});

test("draft settlement retains the journal while a competing tracker item claims the card", async t => {
  const root = await tracker(t);
  const cardId = "disputed-draft";
  const tag = projectItemTag(REF, cardId);
  const first = await create(root, "Original draft owner");
  const rival = await create(root, "Rival claimant");
  const journal = projectDraftJournal(root, first);
  const record = JSON.stringify({ boardId: "board", cardId });
  let claimed = false;
  await withMockGithub(board([], (_req, res, body) => {
    assert.match(body, /addProjectV2DraftIssue/);
    jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
  }, false), async server => {
    const args = { push: true, apply: true, ids: first };
    const receipt = await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onIndex: [], beforeMutation: [],
        onWrite: [{ layer: "project", name: "fixture-rival-card-claim", run: async context => {
          if (claimed || context.item_id !== first || !context.changed_fields?.includes("tags")) return;
          claimed = true;
          await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
            await sdkUpdate(rival, { addTags: [tag] }, { pmRoot: root });
          });
        } }],
      });
      return captureStderr(() => sync(root, args));
    });
    assert.equal(claimed, true, "the rival claim must land after the guarded tracker tag write");
    type Row = { pushed: number; pushPartial: number; pushReceipts: Array<{ outcome: string; cleanupError?: string }> };
    const result = receipt.result.result as Row;
    assert.equal(result.pushed, 1);
    assert.equal(result.pushPartial, 1);
    assert.match(result.pushReceipts[0]!.cleanupError ?? "", /Another tracker item claims the confirmed project card/);
    assert.equal(fs.readFileSync(journal, "utf8"), record, "a competing claim keeps the confirmed draft journal");
    // Once the original tag is gone, the retained reservation must refuse the disputed binding.
    await sdkUpdate(first, { removeTags: [tag] }, { pmRoot: root });
    await assert.rejects(sync(root, args), (error: unknown) => {
      assert.ok(error instanceof Error && "context" in error);
      const { pushReceipts: [row] } = (error as { context: { pushReceipts: Array<{ outcome: string; attachment: { error?: string } }> } }).context;
      assert.equal(row?.outcome, "failed");
      assert.match(row?.attachment.error ?? "", /Another tracker item claims the confirmed project card/);
      return true;
    });
    assert.equal(fs.existsSync(journal), true, "the disputed draft journal stays reserved");
    assert.equal(server.requests.filter(request => request.body.includes("addProjectV2DraftIssue")).length, 1);
  });
});

test("draft settlement reports a deleted tracker item and retains its confirmed journal", async t => {
  const root = await tracker(t);
  const id = await create(root, "Tracker item deleted before settlement");
  const cardId = "settlement-draft";
  const cards: BoardNode[] = [];
  const journal = projectDraftJournal(root, id);
  const record = JSON.stringify({ boardId: "board", cardId });
  await withMockGithub(board(cards, async (_req, res, body) => {
    const { query } = JSON.parse(body) as GraphqlCall;
    if (query.includes("addProjectV2DraftIssue")) {
      cards.push(draft(cardId));
      return jsonResponse(res, 200, { data: { addProjectV2DraftIssue: { projectItem: { id: cardId } } } });
    }
    assert.match(query, /updateProjectV2ItemFieldValue/);
    assert.equal(fs.readFileSync(journal, "utf8"), record);
    assert.deepEqual((await sdkGet(id, {}, { pmRoot: root })).item.tags, [projectItemTag(REF, cardId)]);
    pm(root, ["delete", id, "--message", "Fixture delete before draft settlement"]);
    jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: cardId } } } });
  }), async server => {
    const { result } = await sync(root, { push: true, apply: true, ids: id });
    const { pushPartial, pushReceipts } = result as {
      pushPartial: number;
      pushReceipts: Array<{ outcome: string; status: { outcome: string }; cleanupError?: string }>;
    };
    assert.equal(pushPartial, 1);
    const [receipt] = pushReceipts;
    assert.equal(receipt?.outcome, "partial");
    assert.equal(receipt.status.outcome, "updated");
    assert.match(receipt.cleanupError ?? "", /The tracker item is missing\. The draft journal was retained\./);
    assert.equal(server.requests.filter(request => request.body.includes("mutation")).length, 2);
  });
  assert.deepEqual(await items(root), []);
  assert.equal(fs.readFileSync(journal, "utf8"), record);
});

test("a pull refuses a native Status edit that restores the planned value inside the planning window", async t => {
  const root = await tracker(t);
  const cardId = "restored-status";
  const tag = projectItemTag(REF, cardId);
  const id = await create(root, "Restored Status", [tag], "blocked");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cards = [{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  let edited = false;
  await withMockGithub(board(cards), async server => {
    const receipt = await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onIndex: [], beforeMutation: [], onWrite: [],
        onRead: [{ layer: "project", name: "fixture-window-status-restore", run: async context => {
          if (edited || (context as { scope?: string }).scope !== "project" || server.requests.length !== 2) return;
          edited = true;
          await runWithActiveExtensions({ path: root, noExtensions: true }, async () => {
            await sdkUpdate(id, { status: "open" }, { pmRoot: root });
            await sdkUpdate(id, { status: "blocked" }, { pmRoot: root });
          });
        } }],
      });
      return captureStderr(async () => {
        await assert.rejects(sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id }), /Sync wrote nothing/);
      });
    });
    assert.equal(edited, true, "the restoring edit must land between the pm Status read and the guard baseline");
    assert.match(receipt.stderr.join("\n"), /Status changed after planning/);
    assert.equal((await sdkGet(id, {}, { pmRoot: root })).item.status, "blocked",
      "the pull must not overwrite the status the user restored");
    assert.ok(server.requests.every(request => !request.body.includes("mutation")));
  });
});

for (const history of ["absent directory", "other files"] as const) test(`a pull uses a zero baseline without item history (${history})`, async t => {
  const root = await tracker(t);
  const id = await create(root, "Pull without existing history", [projectItemTag(REF, "linked")]);
  const directory = path.join(resolvePmRoot(root, root), "history");
  fs.rmSync(directory, { recursive: true });
  if (history === "other files") {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "fixture.txt"), "not an item history stream\n");
  }
  await withMockGithub(board([draft("linked")]), async () => {
    const { result } = await sync(root, { pull: true, apply: true, ids: id });
    assert.deepEqual(aggregate(result), { project: "acme/5", prefer: "pm", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0 });
  });
  assert.equal((await sdkGet(id, {}, { pmRoot: root })).item.status, "closed");
});

test("an unreadable history directory refuses the pull instead of skipping its Status guard", async t => {
  const root = await tracker(t);
  const cardId = "guarded-history";
  const id = await create(root, "Guarded pull", [projectItemTag(REF, cardId)], "blocked");
  await own(root, id, "https://github.com/acme/widgets/issues/7");
  const cards = [{ ...draft(cardId), content: { __typename: "Issue", number: 7, repository: { nameWithOwner: "acme/widgets" } } }];
  const historyDirectory = path.join(resolvePmRoot(root, root), "history");
  const readdir = fs.promises.readdir;
  /** Fail only the guard's history-directory read, leaving every other native read untouched. */
  fs.promises.readdir = (async (...args: Parameters<typeof readdir>) => {
    if (args[0] === historyDirectory) {
      const failure = new Error("permission denied") as NodeJS.ErrnoException;
      failure.code = "EACCES";
      throw failure;
    }
    return readdir(...args);
  }) as typeof readdir;
  /** Restore the filesystem after the guarded directory-read failure. */
  const restoreFilesystem = () => {
    fs.promises.readdir = readdir;
  };
  try {
    await withMockGithub(board(cards), async () => {
      await assert.rejects(
        sync(root, { push: true, pull: true, apply: true, prefer: "github", ids: id }),
        /Could not read the tracker history directory for the Projects pull guard/,
      );
    });
  } finally {
    restoreFilesystem();
  }
  assert.equal((await items(root))[0]?.status, "blocked",
    "no pull may run while the history guard baseline is unavailable");
});
