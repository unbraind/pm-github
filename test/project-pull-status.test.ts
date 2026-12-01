/** Exercise the board-to-tracker race through the packed Projects command and native write hooks. */
import { AsyncResource } from "node:async_hooks";
import assert from "node:assert/strict";
import fs, { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { decode } from "@toon-format/toon";
import { acquireLockLease, close, create, get, getHistoryPath, init, listAllItemMetadata, mutateItem, readSettings, reopen, runWithActiveExtensions, schemaAddStatus, setActiveExtensionHooks, update, writeSettings } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyPullEntry, projectPullHistoryIds, projectPullTerminalPrerequisites, projectStatusEditedSince } from "../index.ts";
import { withGithubItemConsistency } from "../import-ownership.ts";
import { readGithubWorkspace } from "../workspace.ts";
import { buildProjectPullPlan, projectItemTag } from "../projects.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { editPullPeers } from "./fixtures/project-pull-peer.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";
import { packedFixtureEnvironment, withPackedFixture } from "./helpers/packed-fixture.ts";
import { testTime } from "./support/time.ts";

const repository = join(import.meta.dirname, "..");
const ref = { owner: "acme", number: 5 };
const cards = [
  ["first", "Done"], ["update", "In Progress"], ["close", "Done"],
  ["cycle", "In Progress"], ["arrived", "In Progress"], ["unrelated", "In Progress"],
] as const;

/** Get the documented configuration command for a tracker with missing history. */
function documentedHistoryPolicyArgs(): string[] {
  const readme = readFileSync(join(repository, "README.md"), "utf8");
  const command = readme.match(/^pm (config project set history-missing-stream-policy --policy auto_create)$/m);
  assert.ok(command?.[1], "document the CLI command that enables missing history to be created");
  return command[1].split(" ");
}

test("Projects pull documents the missing history policy command", () => {
  assert.ok(documentedHistoryPolicyArgs().length);
});

test("Projects pull documents the automatic write refusals and row counts", () => {
  const readme = readFileSync(join(repository, "README.md"), "utf8");
  const pull = readme.split("\n").find(line => line.startsWith("- `--pull` (board → pm)"));
  assert.ok(pull);
  assert.match(pull, /requires every prerequisite to have a terminal Status/);
  assert.match(pull, /no actionable pull row, pull refuses automatic unblocking/);
  for (const reason of ["the board Status option has no mapping", "the local Status already matches the board",
    "the same command just pushed that Status"]) {
    assert.ok(pull.includes(reason), reason);
  }
  assert.match(readme, /Automatic unblocking refusals emit warnings\. JSON and TOON count successful planned pull rows in `pulled` and failed planned pull rows in `pullFailed`\./);
});

/** Make real peer writes once the first row has committed and before pull processes any later row. */
function installPeerHook(root: string) {
  const dir = join(root, "extensions", "fixture-peer");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "fixture-peer", version: "1.0.0",
    description: "Interleave native Status edits", entry: "./index.ts", capabilities: ["hooks"] }));
  copyFileSync(join(import.meta.dirname, "fixtures/project-pull-peer.ts"), join(dir, "index.ts"));
}

/** Apply the registered source command with the same native peer as the packed hosts. */
async function sourcePull(pmRoot: string, ids?: string[], statusMap?: string, push = false) {
  const harness = await createExtensionTestHarness(extension, { capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"] });
  return withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    PATH: join(repository, "node_modules/.bin") + delimiter + process.env.PATH }, () => runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], beforeMutation: [], onRead: [], onIndex: [],
      onWrite: [{ layer: "project", name: "fixture-peer", run: ctx => editPullPeers(pmRoot, ctx) }] });
    const { result, stderr } = await captureStderr(() => harness.runCommand({ command: "github project sync",
      args: ["acme/5"], options: { apply: true, pull: true, push, ...(ids && { ids: ids.join(",") }), ...(statusMap && { "status-map": statusMap }) },
      pmRoot, global: { json: true } }));
    return { receipt: result.result, stderr: stderr.join("\n") };
  }));
}

test("the locked pull compares the persisted Status using workspace aliases and refuses a lost history prefix", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, cwd: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  await schemaAddStatus("waiting", { alias: ["queued"], role: ["blocked"] }, context);
  const { statuses } = await readGithubWorkspace(root);
  const { item } = await create({ title: "Native item", type: "Task", status: "waiting", tags: projectItemTag(ref, "card") }, context);
  const card = { id: "card", statusName: "In Progress", content: { typename: "DraftIssue", title: "Native item" } } as const;
  // A plan using the legacy spelling is equivalent to the persisted canonical value.
  const [entry] = buildProjectPullPlan([{ ...item, status: "queued" }], ref, [card]).entries;
  assert.equal(entry!.fromStatus, "queued");
  assert.deepEqual(await applyPullEntry(entry!, root, statuses), { changed: true });
  const alreadyApplied = await applyPullEntry(entry!, root, statuses);
  assert.equal(alreadyApplied.changed, false, "an SDK no-op must not count as a successful pull");
  assert.match(alreadyApplied.error!, /Status changed after planning/);
  await update(item.id, { status: "open" }, context);
  const stale = await applyPullEntry(entry!, root, statuses);
  assert.equal(stale.changed, false);
  assert.match(stale.error!, /Status changed after planning/);
  assert.equal((await get(item.id, {}, context)).item.status, "open");

  await update(item.id, { status: "waiting" }, context);
  const file = getHistoryPath(root, item.id);
  const baseline = statSync(file, { bigint: true });
  unlinkSync(file);
  const lost = await applyPullEntry(entry!, root, statuses, baseline);
  assert.equal(lost.changed, false);
  assert.match(lost.error!, /Status changed after planning/);
  assert.equal((await get(item.id, {}, context)).item.status, "waiting");
});

test("standalone pull refuses an equal-length history after native Status cycles and compaction", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-compaction-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, cwd: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const { item } = await create({ title: "Native item", type: "Task", status: "open", tags: projectItemTag(ref, "card") }, context);
  for (const title of ["First native title", "Second native title", "Longer native title"]) {
    await update(item.id, { title }, context);
  }
  const { statuses } = await readGithubWorkspace(root);
  const [entry] = buildProjectPullPlan([(await get(item.id, {}, context)).item], ref, [
    { id: "card", statusName: "Done", content: { typename: "DraftIssue", title: "Longer native title" } },
  ]).entries;
  const file = getHistoryPath(root, item.id);
  const planned = statSync(file, { bigint: true });
  await update(item.id, { status: "in_progress" }, context);
  await update(item.id, { status: "open" }, context);
  const packedEnv = { ...packedFixtureEnvironment(root, root), PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  const compact = await boundedCli("npx", ["--no-install", "pm", "--path", root, "history-compact", item.id], repository, packedEnv);
  assert.equal(compact.code, 0, compact.stderr);
  const compacted = readFileSync(file, "utf8").trimEnd();
  const padding = Number(planned.size) - Buffer.byteLength(compacted) - 1;
  assert.ok(padding > 0);
  // Match the exact original length using valid JSON whitespace, independent of SDK record lengths.
  writeFileSync(file, compacted + " ".repeat(padding) + "\n");
  assert.equal(statSync(file, { bigint: true }).size, planned.size);
  assert.equal((await get(item.id, {}, context)).item.status, "open");
  const result = await applyPullEntry(entry!, root, statuses, planned);
  assert.equal(result.changed, false);
  assert.match(result.error!, /Status changed after planning/);
  assert.equal((await get(item.id, {}, context)).item.status, "open");
});

test("the history guard distinguishes replacements and in-place rewrites from append-only updates", t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "row.jsonl");
  const replacement = join(root, "replacement");
  const old = '{"patch":[]}\n';
  writeFileSync(file, old.trimEnd() + " ".repeat(128) + "\n");
  assert.deepEqual(projectPullHistoryIds(root), ["row"]);
  assert.deepEqual(projectPullHistoryIds(join(root, "missing")), []);
  assert.throws(() => projectPullHistoryIds(file), { code: "ENOTDIR" });

  for (const shift of [-1, 0, 1, 128]) {
    const baseline = statSync(file, { bigint: true });
    const padding = Number(baseline.size) - Buffer.byteLength(old) + shift;
    writeFileSync(replacement, old.trimEnd() + " ".repeat(padding) + "\n");
    renameSync(replacement, file);
    assert.equal(projectStatusEditedSince(file, baseline), true, `replacement changed size by ${shift}`);
  }

  writeFileSync(file, old);
  utimesSync(file, 100, 100);
  const baseline = statSync(file, { bigint: true });
  assert.equal(projectStatusEditedSince(file, baseline), false);
  for (const field of ["dev", "ctimeNs", "mtimeNs"] as const) {
    assert.equal(projectStatusEditedSince(file, { ...baseline, [field]: baseline[field] + 1n }), true, field);
  }
  writeFileSync(file, old.replace("patch", "other"));
  utimesSync(file, 101, 101);
  assert.equal(projectStatusEditedSince(file, baseline), true, "same inode and size with a later mtime");
  truncateSync(file, 1);
  assert.equal(projectStatusEditedSince(file, baseline), true);

  writeFileSync(file, "");
  assert.equal(projectStatusEditedSince(file, null), false);
  writeFileSync(file, '{"patch":[{"path":""}]}\n');
  assert.equal(projectStatusEditedSince(file, null), true);
  unlinkSync(file);
  assert.equal(projectStatusEditedSince(file, null), false);
});

test("the history guard accepts an unrelated append when the filesystem substitutes change time for birth time", t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-birthtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "row.jsonl");
  writeFileSync(file, '{"patch":[]}\n');
  const planned = { ...statSync(file, { bigint: true }), ctimeNs: 400n };
  appendFileSync(file, '{"patch":[{"path":"/metadata/title"}]}\n');
  const written = { ...statSync(file, { bigint: true }), ctimeNs: 500n };
  const stat = fs.statSync;
  for (const [beforeBirth, afterBirth, replaced] of [
    [400n, 500n, false], [0n, 0n, false], [200n, 200n, false], [200n, 300n, true],
    [400n, 200n, false], [200n, 500n, false], [0n, 200n, false], [200n, 0n, false],
  ] as const) {
    fs.statSync = new Proxy(stat, {
      apply(target, receiver, args) {
        return args[0] === file ? { ...written, birthtimeNs: afterBirth } : Reflect.apply(target, receiver, args);
      },
    });
    try {
      assert.equal(projectStatusEditedSince(file, { ...planned, birthtimeNs: beforeBirth }), replaced,
        `reported birth times ${beforeBirth} and ${afterBirth}`);
    } finally {
      fs.statSync = stat;
    }
  }
});

test("the locked history check reads only appended bytes regardless of prefix size", t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-range-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "row.jsonl");
  const readFile = fs.readFileSync;
  const read = fs.readSync;
  const ranges: Array<[number, number]> = [];
  let shortRead = false;
  fs.readFileSync = new Proxy(readFile, {
    apply() { assert.fail("pull must never read the whole history file"); },
  });
  fs.readSync = new Proxy(read, {
    apply(target, receiver, args) {
      ranges.push([args[4] as number, args[3] as number]);
      return shortRead ? 0 : Reflect.apply(target, receiver, args);
    },
  });
  try {
    writeFileSync(file, "");
    for (const prefixBytes of [0, 13, 4097, 100 * 1024 * 1024]) {
      for (const patchPath of ["/metadata/title", "/metadata/status", "/metadata/dependencies/0/id", "/metadata", ""]) {
        truncateSync(file, prefixBytes);
        const baseline = statSync(file, { bigint: true });
        const event = JSON.stringify({ patch: [{ op: "replace", path: patchPath, value: "München" }] }) + "\n";
        const bytes = Buffer.byteLength(event);
        appendFileSync(file, event);
        assert.equal(projectStatusEditedSince(file, baseline, ["status", "dependencies"]), patchPath !== "/metadata/title");
        assert.deepEqual(ranges.splice(0), [[prefixBytes, bytes]]);
      }
    }
    const baseline = statSync(file, { bigint: true });
    appendFileSync(file, '{"patch":[]}\n');
    shortRead = true;
    assert.equal(projectStatusEditedSince(file, baseline), true);
  } finally {
    fs.readSync = read;
    fs.readFileSync = readFile;
  }
});

test("the Projects pull docs describe the append boundary for growing in-place rewrites", t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-prefix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "row.jsonl");
  for (const field of ["status", "blocked_by", "dependencies"]) {
    const previous = `{"patch":[{"path":"/metadata/${field}","value":"before"}]}\n`;
    writeFileSync(file, previous);
    const baseline = statSync(file, { bigint: true });
    writeFileSync(file, previous.replace("before", "edited") + '{"patch":[{"path":"/metadata/title"}]}\n');
    assert.equal(statSync(file, { bigint: true }).ino, baseline.ino);
    assert.ok(statSync(file, { bigint: true }).size > baseline.size);
    assert.equal(projectStatusEditedSince(file, baseline, [field]), false, field);
  }
  const readme = readFileSync(join(repository, "README.md"), "utf8");
  assert.match(readme, /An in-place rewrite that changes earlier bytes and grows the same file can escape this check/);
  const inventory = readFileSync(join(repository, "docs/identity-ownership-inventory.md"), "utf8");
  assert.match(inventory, /applyPullEntry[^\n]*compares persisted Status[^\n]*only appended events/);
});

/** Present a Projects board and optionally accept Status pushes. */
async function withPullBoard<T>(prefix: string, board: ReadonlyArray<readonly [string, string, number?]>,
  run: Parameters<typeof withMockGithub<T>>[1], pushOptions?: readonly string[],
) {
  return withMockGithub<T>((_req, res, body) => {
    if (body.includes("projectV2(number:")) {
      const statusField = pushOptions && { id: "status", name: "Status", options: pushOptions.map(name => ({ id: name, name })) };
      jsonResponse(res, 200, { data: { organization: { projectV2: { id: "board", title: "Fixture", statusField } } } });
    } else if (pushOptions && body.includes("updateProjectV2ItemFieldValue")) {
      const { variables } = JSON.parse(body);
      assert.equal(variables.o, "Blocked");
      jsonResponse(res, 200, { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.i } } } });
    } else {
      assert.match(body, /items\(first:/);
      const nodes = board.map(([id, name, number]) => ({ id: prefix + id, fieldValueByName: { name, optionId: name },
        content: number === undefined ? { __typename: "DraftIssue", title: id } :
          { __typename: "Issue", title: id, number, repository: { nameWithOwner: "acme/widgets" } } }));
      jsonResponse(res, 200, { data: { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
    }
  }, run);
}

/** Set up one normal close with selected and unselected native dependents. */
async function prepareFanout(pmRoot: string, prefix: string, peer: boolean) {
  const context = { pmRoot, noExtensions: true };
  const board = peer
    ? [["seed", "In Progress"], ["blocker", "Done"], ["selected", "In Progress"], ["after", "In Progress"], ["working", "In Progress"]] as const
    : [["retained", "Blocked"], ["blocker", "Done"], ["working", "In Progress"], ["reached", "Open"]] as const;
  const dependents = peer ? ["selected", "unselected", "after", "trigger", "working", "reason", "rewired"] : ["retained", "working", "reached"];
  const ids = board.map(([row]) => prefix + row);
  for (const row of ["blocker", ...dependents, ...(peer ? ["seed"] : [])]) {
    const id = prefix + row;
    await create({ type: "Task", id, title: row, status: row === "retained" || !dependents.includes(row) ? "open" : "blocked",
      ...(dependents.includes(row) ? { blockedBy: prefix + "blocker" } : {}),
      ...(row === "reason" ? { blockedReason: "Original native reason" } : {}),
      ...(ids.includes(id) ? { tags: projectItemTag(ref, id) } : {}) }, context);
  }
  return { board, ids, read: async (row: string) => (await get(prefix + row, { depth: "full" }, context)).item };
}

/** Give one close both unchanged and concurrently changing prerequisites. */
async function prepareTerminalFanout(pmRoot: string, prefix: string) {
  const context = { pmRoot, noExtensions: true };
  const settings = await readSettings(pmRoot);
  for (const row of ["first", "peer", "late", "vanished", "namesake"]) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row,
      ...(row === "first" ? { tags: projectItemTag(ref, id) } : {}) }, context);
  }
  for (const row of ["direct", "inverse", "added", "missing", "ready", "foreign-global", "foreign-external"]) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row, status: "blocked",
      ...(row === "ready" ? {} : { blockedBy: prefix + "first" }),
      ...(row === "direct" ? { dep: [`id=${prefix}peer,kind=depends_on`, `id=${prefix}late,kind=related`] } : {}) }, context);
    if (row === "foreign-global" || row === "foreign-external") {
      await mutateItem({ pmRoot, settings, id, op: "update", author: "fixture", mutate(document) {
        const source = row === "foreign-global" ? "global" : "external";
        document.metadata.dependencies = [...document.metadata.dependencies ?? [],
          { id: prefix + "namesake", kind: "blocked_by", source_kind: source }];
        return { changedFields: ["dependencies"] };
      } });
    }
  }
  await update(prefix + "first", { dep: [`id=${prefix}ready,kind=blocks`] }, context);
  await update(prefix + "peer", { dep: [`id=${prefix}inverse,kind=blocks`] }, context);
  await update(prefix + "vanished", { dep: [`id=${prefix}missing,kind=blocks`] }, context);
  await close(prefix + "peer", "Terminal before Projects planning", {}, context);
  await close(prefix + "vanished", "Terminal before Projects planning", {}, context);
  await close(prefix + "namesake", "Local namesake is terminal", {}, context);
  return async (row: string) => (await get(prefix + row, { depth: "full" }, context)).item;
}

test("Projects pull revalidates terminal prerequisites for each dependent update", { timeout: testTime(120_000) }, async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-terminal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
  const prefix = "fixture-terminal-";
  const read = await prepareTerminalFanout(root, prefix);
  const { receipt, stderr } = await withPullBoard(prefix, [["first", "Done"]], () => sourcePull(root, [prefix + "first"]));
  assert.ok(receipt, stderr);
  assert.equal((await read("first")).status, "closed");
  assert.equal((await read("peer")).status, "open");
  assert.equal((await read("ready")).status, "open");
  for (const row of ["direct", "inverse", "added", "missing", "foreign-global", "foreign-external"]) {
    assert.equal((await read(row)).status, "blocked", row);
  }
  assert.ok((await read("direct")).dependencies?.some(edge => edge.id === prefix + "peer"));
  assert.match(stderr, /auto_unblock_failed:.*-direct/);
  assert.match(stderr, /auto_unblock_failed:.*-foreign-global/);
  assert.match(stderr, /auto_unblock_failed:.*-foreign-external/);
  const peers = await listAllItemMetadata(root);
  for (const kind of ["global", "external"]) {
    const item = peers.find(peer => peer.id === prefix + "foreign-" + kind)!;
    assert.throws(() => projectPullTerminalPrerequisites(item, peers, []), /terminal Status for prerequisite .*namesake/);
  }
});

test("Projects pull ignores foreign reverse blockers that share the dependent id", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-reverse-foreign-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-reverse-foreign-";
  const first = prefix + "first";
  const dependent = prefix + "dependent";
  await create({ id: first, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: dependent, type: "Task", title: "Dependent", status: "blocked", blockedBy: first }, context);
  const settings = await readSettings(root);
  for (const [row, source] of [["global-peer", "global"], ["external-peer", "external"]] as const) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row }, context);
    await mutateItem({ pmRoot: root, settings, id, op: "update", author: "fixture", mutate(document) {
      document.metadata.dependencies = [...document.metadata.dependencies ?? [],
        { id: dependent, kind: "blocks", source_kind: source }];
      return { changedFields: ["dependencies"] };
    } });
    await close(id, "Terminal before Projects planning", {}, context);
  }
  const { receipt, stderr } = await withPullBoard(prefix, [["first", "Done"]], () => sourcePull(root, [first]));
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
  assert.equal((await get(dependent, {}, context)).item.status, "open", stderr);
  for (const row of ["global-peer", "external-peer"]) {
    assert.equal((await get(prefix + row, {}, context)).item.status, "open", row);
  }
  const peers = await listAllItemMetadata(root);
  const item = peers.find(peer => peer.id === dependent)!;
  assert.deepEqual(projectPullTerminalPrerequisites(item, peers, []), []);
});

/** Set up aligned and unmapped cards with both tag and issue associations. */
async function prepareAlignedFanout(pmRoot: string, prefix: string) {
  const context = { pmRoot, noExtensions: true };
  const issues = new Map([["unselected", 57], ["unmapped-issue", 58]]);
  for (const row of ["first", "selected", "unselected", "pending", "unmapped-tag", "unmapped-issue"]) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row, ...(issues.has(row) ? {} : { tags: projectItemTag(ref, id) }),
      ...(row === "first" ? { status: "open" } : { status: "blocked", blockedBy: prefix + "first" }) }, context);
  }
  const settings = await readSettings(pmRoot);
  for (const [row, number] of issues) await mutateItem({ pmRoot, settings, id: prefix + row, author: "fixture", op: "update",
    mutate(document) {
      document.metadata.github_url = `https://github.com/acme/widgets/issues/${number}`;
      return { changedFields: ["github_url"] };
    } });
  const board = [["first", "Done"], ["selected", "Blocked"], ["unselected", "Frozen Queue", 57], ["pending", "In Progress"],
    ["unmapped-tag", "Custom Agenda"], ["unmapped-issue", "Custom Agenda", 58]] as const;
  return { board, ids: [prefix + "first", prefix + "selected"], read: async (row: string) => (await get(prefix + row, { depth: "full" }, context)).item };
}

test("Projects pull protects aligned board targets absent from the write plan", { timeout: testTime(120_000) }, async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-aligned-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
  const prefix = "fixture-aligned-";
  const { board, ids, read } = await prepareAlignedFanout(root, prefix);
  const { receipt, stderr } = await withPullBoard(prefix, board, () => sourcePull(root, ids, "blocked=Frozen Queue"));
  assert.ok(receipt, stderr);
  assert.equal((await read("first")).status, "closed");
  for (const row of ["selected", "unselected", "unmapped-tag", "unmapped-issue"]) {
    const item = await read(row);
    assert.equal(item.status, "blocked", row);
    assert.equal(item.blocked_by, prefix + "first");
  }
  const counts = receipt as { pulled: number; pullFailed: number };
  assert.deepEqual([counts.pulled, counts.pullFailed], [1, 0], stderr);
  assert.equal((await read("pending")).status, "open");
  assert.match(stderr, /auto_unblock_failed:.*-selected/);
});

/** Prepare a close that can race with draft-tag or issue linkage. */
async function prepareLateLinkFanout(root: string, prefix: string) {
  const context = { pmRoot: root, noExtensions: true };
  const first = prefix + "first";
  await create({ id: first, type: "Task", title: "Blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: prefix + "claimant", type: "Task", title: "Claimant" }, context);
  for (const row of ["tag", "issue", "unlinked", "collision"]) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row, status: "blocked", blockedBy: first,
      ...(row === "collision" && { tags: projectItemTag(ref, id) }) }, context);
  }
  const board = [["first", "Done"], ["tag", "Blocked"], ["issue", "Blocked", 59], ["collision", "In Progress"]] as const;
  return { first, board, read: async (row: string) => (await get(prefix + row, { depth: "full" }, context)).item };
}

/** Check the native links, blocked state and unrelated control after any launcher runs. */
async function assertLateLinks(prefix: string, fixture: Awaited<ReturnType<typeof prepareLateLinkFanout>>, receipt: unknown, stderr: string) {
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
  const { read, first } = fixture;
  const tagged = await read("tag");
  const issue = await read("issue");
  assert.ok(tagged.tags?.includes(projectItemTag(ref, prefix + "tag")), stderr);
  assert.equal(issue.github_url, "https://github.com/acme/widgets/issues/59", stderr);
  assert.ok((await read("claimant")).tags?.includes(projectItemTag(ref, prefix + "collision")), stderr);
  for (const item of [tagged, issue, await read("collision")]) {
    assert.equal(item.status, "blocked", item.id);
    assert.equal(item.blocked_by, first);
  }
  assert.equal((await read("unlinked")).status, "open");
}

test("Projects pull protects board links added by a native writer after planning", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-late-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
  const prefix = "fixture-late-link-";
  const fixture = await prepareLateLinkFanout(root, prefix);
  const { receipt, stderr } = await withPullBoard(prefix, fixture.board, () => sourcePull(root, [fixture.first]));
  await assertLateLinks(prefix, fixture, receipt, stderr);
});

/** Prepare both an ordinary missing stream and one that triggers a native peer reopen. */
async function prepareHistoryRace(root: string, prefix: string) {
  const context = { pmRoot: root, noExtensions: true };
  const first = prefix + "first";
  const peer = prefix + "peer";
  await create({ id: first, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: peer, type: "Task", title: "Other blocker" }, context);
  await close(peer, "Initially resolved", {}, context);
  for (const row of ["stable", "timed"]) {
    await create({ id: prefix + row, type: "Task", title: row, status: "blocked", blockedBy: first,
      dep: [`id=${peer},kind=blocked_by`] }, context);
    unlinkSync(getHistoryPath(root, prefix + row));
  }
  return { first, peer, read: async (row: string) => (await get(prefix + row, { depth: "full" }, context)).item };
}

/** Check that the ordinary missing stream permits a write while the reopen is preserved. */
async function assertHistoryRace(root: string, prefix: string, fixture: Awaited<ReturnType<typeof prepareHistoryRace>>,
  receipt: unknown, stderr: string,
) {
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
  const { first, peer, read } = fixture;
  assert.equal((await read("peer")).status, "open", stderr);
  assert.equal((await read("stable")).status, "open", stderr);
  const timed = await read("timed");
  assert.equal(timed.status, "blocked", stderr);
  assert.equal(timed.blocked_by, first);
  assert.ok(timed.dependencies?.some(edge => edge.id === peer));
  assert.equal(statSync(getHistoryPath(root, prefix + "timed")).size, 0);
}

test("Projects pull revalidates prerequisites after missing history hooks", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-history-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
  const prefix = "fixture-history-race-";
  const fixture = await prepareHistoryRace(root, prefix);
  const { receipt, stderr } = await withPullBoard(prefix, [["first", "Done"]], () => sourcePull(root, [fixture.first]));
  await assertHistoryRace(root, prefix, fixture, receipt, stderr);
});

test("Projects pull fences current and prospective dependency sources through publication", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-prerequisite-lease-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-prerequisite-lease-";
  const first = prefix + "blocker";
  const peer = prefix + "peer";
  const dependent = prefix + "dependent";
  const active = prefix + "active";
  const terminal = prefix + "terminal";
  const expired = prefix + "expired";
  await create({ id: first, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: peer, type: "Task", title: "Other blocker" }, context);
  await close(peer, "Initially resolved", {}, context);
  await create({ id: active, type: "Task", title: "Prospective blocker" }, context);
  await create({ id: terminal, type: "Task", title: "Prospective reopened blocker" }, context);
  await close(terminal, "Initially resolved", {}, context);
  await create({ id: expired, type: "Task", title: "Prospective source with an expired lease" }, context);
  await create({ id: dependent, type: "Task", title: "Dependent", status: "blocked", blockedBy: first,
    dep: [`id=${peer},kind=blocked_by`] }, context);
  const ttl = (await readSettings(root)).locks.ttl_seconds;
  const readFile = fs.promises.readFile;
  const outcomes = new Map<string, string>();
  const tryPeerWrites = AsyncResource.bind(async () => {
    const writes = [
      [peer, () => reopen(peer, "Peer attempted to reopen during commit", {}, context)],
      [active, () => update(active, { dep: [`id=${dependent},kind=blocks`] }, context)],
      [terminal, async () => {
        await reopen(terminal, "Prospective blocker reopened during commit", {}, context);
        await update(terminal, { dep: [`id=${dependent},kind=blocks`] }, context);
      }],
      [expired, async () => {
        const now = Date.now;
        Object.defineProperty(Date, "now", { value: () => now() + (ttl + 1) * 1_000 });
        try {
          await update(expired, { force: true, dep: [`id=${dependent},kind=blocks`] }, context);
        } finally {
          Object.defineProperty(Date, "now", { value: now });
        }
      }],
    ] as const;
    for (const [source, write] of writes) {
      try {
        await write();
        outcomes.set(source, "committed");
      } catch (error: unknown) {
        outcomes.set(source, String(error));
      }
    }
  });
  const commitFence = join(root, "locks", dependent + ".lock.stale-cleanup");
  let attempted = false;
  // The SDK reads the latest raw document as UTF-8 immediately before publishing it.
  fs.promises.readFile = new Proxy(readFile, {
    async apply(target, receiver, args) {
      if (!attempted && String(args[0]).endsWith(`/${dependent}.toon`) && args[1] === "utf8" && existsSync(commitFence)) {
        attempted = true;
        await tryPeerWrites();
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  t.after(() => { fs.promises.readFile = readFile; });
  const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () =>
    withEnv({ PM_LOCK_WAIT_MS: "0" }, () => sourcePull(root, [first])));
  assert.ok(receipt && attempted, stderr);
  for (const source of [peer, active, terminal, expired]) assert.match(outcomes.get(source) ?? "", /lock/i, source);
  assert.equal((await get(dependent, {}, context)).item.status, "open", stderr);
  assert.equal((await reopen(peer, "Peer can reopen after publication", {}, context)).item.status, "open");
  await update(active, { dep: [`id=${dependent},kind=blocks`] }, context);
  assert.ok((await get(active, { depth: "full" }, context)).item.dependencies?.some(edge => edge.id === dependent));
  assert.equal((await reopen(terminal, "Prospective blocker can reopen after publication", {}, context)).item.status, "open");
});

test("Projects pull refuses an incoming prerequisite added while acquiring native locks", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-prerequisite-new-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-prerequisite-new-";
  const first = prefix + "blocker";
  const peer = prefix + "peer";
  const dependent = prefix + "dependent";
  await create({ id: first, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: peer, type: "Task", title: "New blocker" }, context);
  await close(peer, "Initially resolved", {}, context);
  await create({ id: dependent, type: "Task", title: "Dependent", status: "blocked", blockedBy: first }, context);
  const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () => sourcePull(root, [first]));
  assert.ok(receipt, stderr);
  assert.ok((await get(peer, { depth: "full" }, context)).item.dependencies?.some(edge => edge.id === dependent), stderr);
  assert.match(stderr, /Prerequisites changed during automatic unblocking/);
  assert.equal((await get(dependent, {}, context)).item.status, "blocked", stderr);
  assert.equal((await reopen(first, "The refused attempt released its lock", {}, context)).item.status, "open");
});

/** Set up one dependent whose source set grows while locking and one unaffected dependent. */
async function prepareSourceSetRace(root: string, prefix: string) {
  const context = { pmRoot: root, noExtensions: true };
  const blocker = prefix + "blocker";
  await create({ id: blocker, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, blocker) }, context);
  for (const name of ["dependent", "unrelated"]) {
    await create({ id: prefix + name, type: "Task", title: name, status: "blocked", blockedBy: blocker }, context);
  }
  return { blocker, read: async (name: string) => (await get(prefix + name, { depth: "full" }, context)).item };
}

/** Require a refusal for stale graph membership and allow the next unaffected write. */
async function assertSourceSetRace(fixture: Awaited<ReturnType<typeof prepareSourceSetRace>>, receipt: unknown, stderr: string) {
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
  assert.equal((await fixture.read("new")).status, "open");
  assert.equal((await fixture.read("dependent")).status, "blocked", stderr);
  assert.equal((await fixture.read("dependent")).blocked_by, fixture.blocker);
  assert.equal((await fixture.read("unrelated")).status, "open", stderr);
  assert.match(stderr, /Tracker item set changed during automatic unblocking/);
}

test("Projects pull refuses a dependent when a new source appears during lock acquisition", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-source-set-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
  const prefix = "fixture-source-set-";
  const fixture = await prepareSourceSetRace(root, prefix);
  const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () => sourcePull(root, [fixture.blocker]));
  await assertSourceSetRace(fixture, receipt, stderr);
});

test("Projects pull releases all source fences when a prospective source is busy", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-source-contention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-contention-";
  const fixture = await prepareSourceSetRace(root, prefix);
  const idle = prefix + "idle";
  const busy = prefix + "busy";
  for (const id of [idle, busy]) await create({ id, type: "Task", title: id }, context);
  const { locks } = await readSettings(root);
  const lease = await acquireLockLease(root, busy, locks.ttl_seconds, "native-peer", false, false, 0);
  try {
    const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () => sourcePull(root, [fixture.blocker]));
    assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
    for (const row of ["dependent", "unrelated"]) {
      assert.equal((await fixture.read(row)).status, "blocked", stderr);
      assert.equal((await fixture.read(row)).blocked_by, fixture.blocker);
      assert.match(stderr, new RegExp(`auto_unblock_failed:${prefix}${row}:.*lock`, "i"));
    }
    await withEnv({ PM_LOCK_WAIT_MS: "0" }, async () => {
      assert.equal((await reopen(fixture.blocker, "Native prerequisite is unlocked", {}, context)).item.status, "open");
      await update(idle, { dep: [`id=${prefix}dependent,kind=blocks`] }, context);
    });
  } finally {
    await lease.release();
  }
});

test("Projects pull releases source fences before the sibling of a timed out guard", { timeout: testTime(120_000) }, async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-source-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-timeout-cleanup-";
  const fixture = await prepareSourceSetRace(root, prefix);
  await create({ id: prefix + "slow", type: "Task", title: "Slow source" }, context);
  const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () =>
    withEnv({ PM_LOCK_WAIT_MS: "0" }, () => sourcePull(root, [fixture.blocker])));
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 1, pullFailed: 0, prefer: "pm" }, stderr);
  assert.match(stderr, /auto_unblock_failed:fixture-timeout-cleanup-dependent:.*timed out/);
  assert.equal((await fixture.read("dependent")).status, "blocked", stderr);
  assert.equal((await fixture.read("dependent")).blocked_by, fixture.blocker);
  assert.ok(existsSync(join(root, prefix + "sibling-acquired")), stderr);
});

test("Projects pull preserves strict missing history policy for automatic writes", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-prerequisite-strict-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-prerequisite-strict-";
  const blocker = prefix + "blocker";
  const dependent = prefix + "dependent";
  await create({ id: blocker, type: "Task", title: "Closing blocker", tags: projectItemTag(ref, blocker) }, context);
  await create({ id: dependent, type: "Task", title: "Dependent", status: "blocked", blockedBy: blocker }, context);
  const settings = await readSettings(root);
  await writeSettings(root, { ...settings, history: { ...settings.history, missing_stream: "strict_error" } });
  const file = getHistoryPath(root, dependent);
  unlinkSync(file);
  const { receipt, stderr } = await withPullBoard(prefix, [["blocker", "Done"]], () => sourcePull(root, [blocker]));
  assert.ok(receipt, stderr);
  assert.match(stderr, /strict_error/);
  assert.equal((await get(dependent, {}, context)).item.status, "blocked");
  assert.equal(existsSync(file), false);
  assert.equal((await reopen(blocker, "The SDK refusal released its lock", {}, context)).item.status, "open");
});

test("Projects pull checks the current receipt for rows fulfilled by automatic unblocking", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-fulfilled-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-fulfilled-";
  const first = prefix + "first";
  const rows = ["canceled", "cycled", "deleted", "moved", "stable"];
  await create({ id: first, type: "Task", title: "Blocker", tags: projectItemTag(ref, first) }, context);
  for (const row of [...rows, "ztrigger"]) {
    const id = prefix + row;
    await create({ id, type: "Task", title: row, status: "blocked", blockedBy: first,
      ...(row !== "ztrigger" && { tags: projectItemTag(ref, id) }) }, context);
  }
  const board = [["first", "Done"], ...rows.map(row => [row, "Open"] as const)] as const;
  const { receipt, stderr } = await withPullBoard(prefix, board, () => sourcePull(root, [first, ...rows.map(row => prefix + row)]));
  assert.deepEqual(receipt, { project: "acme/5", pushed: 0, pushFailed: 0, pulled: 2, pullFailed: 4, prefer: "pm" }, stderr);
  assert.equal((await get(prefix + "canceled", {}, context)).item.status, "canceled");
  assert.equal((await get(prefix + "cycled", {}, context)).item.status, "open");
  await assert.rejects(get(prefix + "deleted", {}, context), /deleted|not found/i);
  for (const row of ["canceled", "cycled", "deleted", "moved"]) assert.ok(stderr.includes(`pull ${prefix + row} "${row}":`), stderr);
  assert.equal((await get(prefix + "stable", {}, context)).item.status, "open");
});

test("Projects board cleanup failures preserve committed receipts and original refusals", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const { item } = await create({ type: "Task", title: "Native item" }, context);
  const effects = { related: async () => undefined, committed() {},
    async release() { throw new Error("fixture cleanup failure"); } };
  const committed = await captureStderr(() => withGithubItemConsistency(root, item.id, [], () =>
    update(item.id, { status: "in_progress" }, context), undefined, effects));
  assert.equal(committed.result.item.status, "in_progress");
  assert.equal((await get(item.id, {}, context)).item.status, "in_progress");
  assert.match(committed.stderr.join("\n"), /Projects cleanup failed:.*fixture cleanup failure/);
  const refused = await captureStderr(() => assert.rejects(
    withGithubItemConsistency(root, item.id, [], () => update(item.id, { status: "open" }, context), () => {
      throw new Error("fixture ownership refusal");
    }, effects), /fixture ownership refusal/));
  assert.match(refused.stderr.join("\n"), /Projects cleanup failed:.*fixture cleanup failure/);
  assert.equal((await get(item.id, {}, context)).item.status, "in_progress");
});

test("Projects pull preserves board Status just written by PM preference", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-pushed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-pushed-";
  const first = prefix + "first";
  const dependent = prefix + "dependent";
  await create({ id: first, type: "Task", title: "Blocker", tags: projectItemTag(ref, first) }, context);
  await create({ id: dependent, type: "Task", title: "Dependent", status: "blocked", blockedBy: first,
    tags: projectItemTag(ref, dependent) }, context);
  await withPullBoard(prefix, [["first", "Done"], ["dependent", "In Progress"]], async server => {
    const { receipt, stderr } = await sourcePull(root, undefined, undefined, true);
    const counts = receipt as { pushed: number; pushFailed: number; pulled: number; pullFailed: number };
    assert.deepEqual([counts.pushed, counts.pushFailed, counts.pulled, counts.pullFailed], [1, 0, 1, 0], stderr);
    const pushes = server.requests.map(request => JSON.parse(request.body)).filter(request => request.query.includes("updateProjectV2ItemFieldValue"));
    assert.deepEqual(pushes.map(({ variables }) => [variables.i, variables.o]), [[dependent, "Blocked"]]);
    assert.equal((await get(first, {}, context)).item.status, "closed");
    const item = (await get(dependent, { depth: "full" }, context)).item;
    assert.equal(item.status, "blocked");
    assert.equal(item.blocked_by, first);
  }, ["Done", "In Progress", "Blocked"]);
});

test("Projects pull tolerates an absent stream discovered during history enumeration", async t => {
  const root = mkdtempSync(join(tmpdir(), "project-pull-enumeration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pmRoot: root, noExtensions: true };
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
  const prefix = "fixture-enumeration-";
  const id = prefix + "row";
  await create({ type: "Task", id, title: "Native item", status: "open", tags: projectItemTag(ref, id) }, context);
  const file = getHistoryPath(root, id);
  const readDirectory = fs.readdirSync;
  let removed = false;
  fs.readdirSync = new Proxy(readDirectory, {
    apply(target, receiver, args) {
      const entries = Reflect.apply(target, receiver, args);
      if (!removed && args[0] === dirname(file)) {
        unlinkSync(file);
        removed = true;
      }
      return entries;
    },
  });
  t.after(() => { fs.readdirSync = readDirectory; });
  const { receipt, stderr } = await withPullBoard(prefix, [["row", "Done"]], () => sourcePull(root, [id]));
  assert.ok(removed, "the native history stream disappeared between listing and stat");
  assert.ok(receipt, stderr);
  const counts = receipt as { pulled: number; pullFailed: number };
  assert.deepEqual([counts.pulled, counts.pullFailed], [1, 0]);
  assert.equal((await get(id, {}, context)).item.status, "closed");
  assert.ok(existsSync(file), "the SDK created the missing history");
});

for (const peer of [true, false]) test(`Projects pull guards and advances native close fan-out (${peer ? "peer" : "single writer"})`,
  { timeout: testTime(120_000) }, async t => {
    const root = mkdtempSync(join(tmpdir(), "project-pull-fanout-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, noExtensions: true });
    const prefix = `fixture-fanout-${peer ? "peer" : "single"}-`;
    const { board, ids, read } = await prepareFanout(root, prefix, peer);
    const { receipt, stderr } = await withPullBoard(prefix, board, () => sourcePull(root, ids));
    const counts = receipt as { pulled: number; pullFailed: number };
    assert.equal((await read("blocker")).status, "closed");
    if (peer) {
      for (const row of ["selected", "unselected", "after"]) {
        assert.equal((await read(row)).status, "canceled", row);
      }
      assert.equal((await read("trigger")).status, "open");
      assert.equal((await read("working")).title, "Independent native title");
      for (const row of ["new", "rewired", "reason"]) assert.equal((await read(row)).status, "blocked", row);
      assert.equal((await read("rewired")).blocked_by, prefix + "seed");
      assert.equal((await read("reason")).blocked_reason, "Original native reason");
      assert.match(stderr, /auto_unblock_failed:.*-unselected/);
      assert.deepEqual([counts.pulled, counts.pullFailed], [3, 2], stderr);
    } else {
      assert.equal((await read("retained")).status, "blocked");
      assert.equal((await read("reached")).status, "open");
      assert.match(stderr, /would undo a Status already pulled/);
      assert.deepEqual([counts.pulled, counts.pullFailed], [4, 0], stderr);
    }
    assert.equal((await read("working")).status, "in_progress");
  });

type RunPackedPull = (launcher: string, format: string, baseUrl: string, extra?: string[]) =>
  Promise<{ receipt: unknown; stderr: string }>;

/** Install the tested package once per matrix and initialize a disposable non-git consumer. */
async function withPackedProjectsPull(run: (pmRoot: string, pull: RunPackedPull) => Promise<void>): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "project-pull-status-"));
  await withPackedFixture(base, async ({ root, env }) => {
    const pmRoot = join(root, ".agents/pm");
    const context = { cwd: root, pmRoot, noExtensions: true };
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, context);
    await schemaAddStatus("waiting", { alias: ["queued"], role: ["blocked"] }, context);
    symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
    writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const staging = join(base, "package");
    const build = await boundedCli("npm", ["run", "build", "--", "--outDir", join(staging, "dist")], repository, env);
    assert.equal(build.code, 0, build.stderr);
    const metadata = JSON.parse(readFileSync(join(repository, "package.json"), "utf8")) as { files: string[] };
    for (const file of ["package.json", "LICENSE", "scripts/prepare-merge-driver.ts", ...metadata.files]) {
      if (file === "dist/") continue;
      mkdirSync(dirname(join(staging, file)), { recursive: true });
      copyFileSync(join(repository, file), join(staging, file));
    }
    const pack = await boundedCli("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", base], staging, env);
    assert.equal(pack.code, 0, pack.stderr);
    const [{ filename }] = JSON.parse(pack.stdout) as [{ filename: string }];
    const installed = join(pmRoot, "extensions/pm-github");
    mkdirSync(installed, { recursive: true });
    const unpack = await boundedCli("tar", ["-xf", join(base, filename), "--strip-components=1", "-C", installed], root, env);
    assert.equal(unpack.code, 0, unpack.stderr);
    installPeerHook(pmRoot);

    /** Decode the actual host's output without relying on human progress text. */
    async function packedPull(launcher: string, format: string, baseUrl: string, extra: string[] = []) {
      const flags = launcher === "bunx" ? ["--bun", "--no-install"] : ["--no-install"];
      const result = await boundedCli(launcher, [...flags, "pm", "--path", pmRoot, "--output-format", format,
        "github", "project", "sync", "acme/5", "--apply", "--pull", ...extra], root, { ...env,
        PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", PM_GITHUB_API_BASE: baseUrl });
      assert.equal(result.code, 0, result.stderr);
      return { receipt: format === "json" ? JSON.parse(result.stdout) as unknown : decode(result.stdout), stderr: result.stderr };
    }

    const config = await boundedCli("npx", ["--no-install", "pm", "--path", pmRoot, ...documentedHistoryPolicyArgs()], root,
      { ...env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" });
    assert.equal(config.code, 0, config.stderr);
    await run(pmRoot, packedPull);
  });
}

test("standalone pull preserves intervening Status edits and reports mixed outcomes in packed npm and Bun hosts", { timeout: testTime(240_000) }, async () => {
  await withPackedProjectsPull(async (pmRoot, packedPull) => {
    const context = { cwd: dirname(dirname(pmRoot)), pmRoot, noExtensions: true };
    for (const [launcher, format, scoped] of [["npx", "json", false], ["bunx", "toon", false], ["bunx", "json", true]] as const) {
      const id = `fixture-${launcher}-${format}-missing`;
      await create({ type: "Task", id, title: "missing", status: "open", tags: projectItemTag(ref, id) }, context);
      const historyDir = dirname(getHistoryPath(pmRoot, id));
      rmSync(historyDir, { recursive: true });
      assert.equal(existsSync(historyDir), false);
      await withPullBoard(id.slice(0, -"missing".length), [["missing", "In Progress"]], async server => {
        const { receipt } = await packedPull(launcher, format, server.baseUrl, scoped ? ["--ids", id] : []);
        const counts = receipt as { pulled: number; pullFailed: number };
        assert.deepEqual([counts.pulled, counts.pullFailed], [1, 0]);
        assert.equal((await get(id, {}, context)).item.status, "in_progress");
        assert.equal(existsSync(getHistoryPath(pmRoot, id)), true);
      });
    }

    for (const [launcher, format] of [["source", "json"], ["npx", "json"], ["npx", "toon"], ["bunx", "json"], ["bunx", "toon"]]) {
      const prefix = `fixture-${launcher}-${format}-`;
      for (const [card] of cards) await create({ type: "Task", id: prefix + card, title: card,
        status: "queued", tags: projectItemTag(ref, prefix + card) }, context);
      // A legacy row without history can still make its first guarded transition.
      unlinkSync(getHistoryPath(pmRoot, prefix + "first"));
      await withPullBoard(prefix, cards, async server => {
        const { receipt, stderr } = launcher === "source" ? await sourcePull(pmRoot) : await packedPull(launcher, format, server.baseUrl);
        const counts = receipt as { pulled: number; pullFailed: number };
        const peer = (await get(prefix + "unrelated", {}, context)).item;
        assert.equal(peer.title, "Native title", "peer writes landed during the first transition");
        assert.deepEqual([counts.pulled, counts.pullFailed], [2, 4], stderr);
        assert.match(stderr, /Status changed after planning/);
        assert.equal(server.requests.length, 2);
      });
      const rows = await Promise.all(cards.map(async ([id]) => (await get(prefix + id, {}, context)).item));
      assert.deepEqual(rows.map(row => row.status), ["closed", "open", "open", "waiting", "in_progress", "in_progress"]);
      assert.ok(rows[0]!.closed_at);
      assert.equal(rows[2]!.closed_at, undefined);
      assert.equal(rows[5]!.title, "Native title");
    }

    for (const [launcher, format, peer] of [["npx", "json", true], ["bunx", "toon", false]] as const) {
      const prefix = `fixture-${launcher}-fanout-${peer ? "peer" : "single"}-`;
      const { board, ids, read } = await prepareFanout(pmRoot, prefix, peer);
      await withPullBoard(prefix, board, async server => {
        const { receipt, stderr } = await packedPull(launcher, format, server.baseUrl, ["--ids", ids.join(",")]);
        const counts = receipt as { pulled: number; pullFailed: number };
        assert.deepEqual([counts.pulled, counts.pullFailed], peer ? [3, 2] : [4, 0], stderr);
        assert.equal((await read("working")).status, "in_progress");
        if (peer) assert.equal((await read("unselected")).status, "canceled");
      });
    }

    const terminalPrefix = "fixture-packed-terminal-";
    const terminal = await prepareTerminalFanout(pmRoot, terminalPrefix);
    await withPullBoard(terminalPrefix, [["first", "Done"]], async server => {
      const { receipt } = await packedPull("npx", "json", server.baseUrl, ["--ids", terminalPrefix + "first"]);
      assert.equal((receipt as { pulled: number }).pulled, 1);
      assert.equal((await terminal("direct")).status, "blocked");
      assert.equal((await terminal("inverse")).status, "blocked");
      assert.equal((await terminal("ready")).status, "open");
    });

    const alignedPrefix = "fixture-packed-aligned-";
    const aligned = await prepareAlignedFanout(pmRoot, alignedPrefix);
    await withPullBoard(alignedPrefix, aligned.board, async server => {
      const { receipt } = await packedPull("bunx", "toon", server.baseUrl,
        ["--ids", aligned.ids.join(","), "--status-map", "blocked=Frozen Queue"]);
      assert.equal((receipt as { pulled: number }).pulled, 1);
      assert.equal((await aligned.read("selected")).status, "blocked");
      assert.equal((await aligned.read("unselected")).status, "blocked");
      assert.equal((await aligned.read("unmapped-tag")).status, "blocked");
      assert.equal((await aligned.read("unmapped-issue")).status, "blocked");
    });

    const linkPrefix = "fixture-packed-late-link-";
    const links = await prepareLateLinkFanout(pmRoot, linkPrefix);
    await withPullBoard(linkPrefix, links.board, async server => {
      const { receipt, stderr } = await packedPull("npx", "json", server.baseUrl, ["--ids", links.first]);
      await assertLateLinks(linkPrefix, links, receipt, stderr);
    });

    const historyPrefix = "fixture-packed-history-race-";
    const historyRace = await prepareHistoryRace(pmRoot, historyPrefix);
    await withPullBoard(historyPrefix, [["first", "Done"]], async server => {
      const { receipt, stderr } = await packedPull("bunx", "toon", server.baseUrl, ["--ids", historyRace.first]);
      await assertHistoryRace(pmRoot, historyPrefix, historyRace, receipt, stderr);
    });
  });
});

test("Projects pull refuses fresh incoming sources in packed npm JSON and Bun TOON", { timeout: testTime(120_000) }, async () => {
  for (const [launcher, format] of [["npx", "json"], ["bunx", "toon"]] as const) {
    await withPackedProjectsPull(async (pmRoot, packedPull) => {
      const prefix = `fixture-packed-${launcher}-source-set-`;
      const fixture = await prepareSourceSetRace(pmRoot, prefix);
      await withPullBoard(prefix, [["blocker", "Done"]], async server => {
        const { receipt, stderr } = await packedPull(launcher, format, server.baseUrl, ["--ids", fixture.blocker]);
        await assertSourceSetRace(fixture, receipt, stderr);
      });
    });
  }
});
