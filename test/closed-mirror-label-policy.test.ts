import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { close, create, get, getHistoryPath, init, listAllComplete, mutateItem, readHistorySnapshot, readSettings, runWithActiveExtensions, setActiveExtensionHooks, update } from "@unbrained/pm-cli/sdk";
import { importGithubAtomic, parseImportOptions, prepareGithubImport, runImport, type GhIssue } from "../index.ts";
import { runRefresh } from "../refresh.ts";
import { jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";

const repo = "unbraind/pm-ops";
// Public REST projection used by the pm-ops lifecycle-policy regression.
const source: GhIssue = {
  number: 128,
  title: "Docstring and duplication gates silently skip .tsx sources (walker filters .ts; jscpd runs --format typescript only)",
  state: "closed",
  state_reason: "completed",
  created_at: "2026-09-27T10:37:24Z",
  updated_at: "2026-10-04T18:14:50Z",
  closed_at: "2026-10-04T18:14:50Z",
  html_url: "https://github.com/unbraind/pm-ops/issues/128",
  assignee: null,
  milestone: null,
  body: null,
  labels: [],
};

// The two policies applicable to a closed Issue at pm-ops commit 01def36.
const operations = ["create", "update", "close", "restore", "normalize"];
const policy = { version: 1, enforcement: "refuse", policies: [
  { id: "completeness-issue", subject: { types: ["Issue"], statuses: ["closed"], operations },
    rule: { kind: "require_fields", fields: ["repro_steps", "expected_result"] }, effect: "refuse" },
  { id: "fleet-closed-resolution", subject: { statuses: ["closed"], operations },
    rule: { kind: "require_fields", fields: ["resolution"] }, effect: "refuse" },
] };

/** Set up an isolated real tracker, with git when needed by the publication gate. */
async function tracker(t: TestContext, git: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "pm-closed-mirror-policy-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  if (git) execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  const pmRoot = join(cwd, ".agents/pm");
  const scope = { pmRoot, cwd, noExtensions: true };
  await init("ops", { defaults: true, withPackages: false, agentGuidance: "skip" }, scope);
  mkdirSync(join(pmRoot, "schema"), { recursive: true });
  writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify(policy));
  return scope;
}

/** Replay the recorded REST issue through the public SDK import entry. */
function importFrom(pmRoot: string, issue: GhIssue, flags: Record<string, unknown> = {}) {
  return runImport(repo, pmRoot, parseImportOptions({ state: "all", "with-comments": true, ...flags }), {
    resolveToken: () => undefined,
    fetchIssues: async () => [issue],
    fetchIssueTimeline: async () => [],
    fetchIssueComments: async () => [],
  });
}

/** Read the single source mirror, including fields omitted by compact listing. */
async function mirror(scope: Awaited<ReturnType<typeof tracker>>) {
  const { items } = await listAllComplete({}, scope);
  const target = items.find(item => item.github_number === source.number);
  assert.ok(target);
  return (await get(target.id, { full: true }, scope)).item;
}

for (const atomic of [true, false]) {
  test(`closed mirror labels use import under the original pm-ops policy (${atomic ? "gated atomic" : "plain non-git"})`, async t => {
    const scope = await tracker(t, atomic);
    const { pmRoot } = scope;
    /** Bind each gated apply to the snapshot from its own dry run. */
    const sync = async (issue: GhIssue, action: "Import" | "Update" | "Repeat") => {
      if (!atomic) return importFrom(pmRoot, issue);
      const preview = await importFrom(pmRoot, issue, { atomic, gate: true, "dry-run": true });
      assert.equal(Reflect.get(preview, "wouldImport"), Number(action === "Import"));
      assert.equal(Reflect.get(preview, "wouldUpdate"), Number(action === "Update"));
      assert.equal(Reflect.get(preview, "mutationValidation"), undefined);
      assert.match(Reflect.get(preview, "source_snapshot"), /^[a-f0-9]{64}$/);
      return importFrom(pmRoot, issue, { atomic, gate: true, "expect-source": Reflect.get(preview, "source_snapshot") });
    };

    const first = await sync(source, "Import");
    assert.equal(Reflect.get(first, "imported"), 1);
    const initial = await mirror(scope);
    const path = getHistoryPath(pmRoot, initial.id);
    assert.equal((await readHistorySnapshot(path, initial.id)).entries.at(-1)?.op, "import");

    const relabeled = { ...source, updated_at: "2026-10-05T18:14:50Z", labels: [{ name: "coverage" }] };
    const applied = await sync(relabeled, "Update");
    assert.equal(Reflect.get(applied, "updated"), 1);
    const item = await mirror(scope);
    assert.deepEqual(item.tags, ["coverage", "gh:unbraind/pm-ops#128"]);
    assert.equal(item.status, "closed");
    assert.equal(item.created_at, source.created_at);
    assert.equal(item.closed_at, source.closed_at);
    assert.equal(item.completed_at, source.closed_at);
    assert.equal(item.github_closed_at, source.closed_at);
    assert.equal(item.github_updated_at, relabeled.updated_at);
    assert.match(item.description!, /updated 2026-10-05T18:14:50Z$/);
    for (const field of ["repro_steps", "expected_result", "resolution"]) assert.equal(Reflect.get(item, field), undefined);
    const last = (await readHistorySnapshot(path, item.id)).entries.at(-1);
    assert.equal(last?.op, "import");
    assert.ok(last?.patch.some(field => /^\/metadata\/tags(?:\/|$)/.test(field.path)));
    const history = readFileSync(path, "utf8");
    const repeated = await sync(relabeled, "Repeat");
    assert.equal(Reflect.get(repeated, "updated"), 0);
    assert.equal(readFileSync(path, "utf8"), history);

    await assert.rejects(importFrom(pmRoot, { ...relabeled, body: "A changed source body", labels: [] },
      { atomic, ...(atomic ? { gate: true, "dry-run": true } : {}) }), { code: "workflow_policy_refused" });
    assert.equal(readFileSync(path, "utf8"), history);

    const opened = await create({ title: "Native issue", type: "Issue" }, scope);
    await assert.rejects(close(opened.item.id, "Native close", {}, scope), { code: "workflow_policy_refused" });
    assert.equal((await get(opened.item.id, {}, scope)).item.status, "open");

    const evidence = { reproSteps: "Real reproduction", expectedResult: "Real expected result", resolution: "Real resolution" };
    await update(item.id, evidence, scope);
    const anotherLabel = { ...relabeled, labels: [{ name: "release" }] };
    assert.equal(Reflect.get(await sync(anotherLabel, "Update"), "updated"), 1);
    const withEvidence = await mirror(scope);
    assert.equal(withEvidence.repro_steps, evidence.reproSteps);
    assert.equal(withEvidence.expected_result, evidence.expectedResult);
    assert.equal(withEvidence.resolution, evidence.resolution);
    await assert.rejects(update(item.id, { resolution: null }, scope), { code: "workflow_policy_refused" });
    assert.equal((await mirror(scope)).resolution, evidence.resolution);
  });
}

test("refresh uses the same closed mirror label policy operation and preserves the source body and history on repeat", async t => {
  const scope = await tracker(t, false);
  await importFrom(scope.pmRoot, { ...source, body: "Original body" });
  const initial = await mirror(scope);
  const path = getHistoryPath(scope.pmRoot, initial.id);
  const node = { number: source.number, title: source.title, body: "Ignored by refresh", state: "CLOSED",
    stateReason: "COMPLETED", createdAt: source.created_at, updatedAt: "2026-10-04T20:14:50+02:00", closedAt: source.closed_at,
    url: source.html_url, author: null, labels: { nodes: [{ name: "coverage" }], pageInfo: { hasNextPage: false, endCursor: null } } };
  await withEnv({ GITHUB_TOKEN: "fixture" }, () => withMockGithub((request, response, body) => {
    const issue = { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } };
    jsonResponse(response, 200, request.method === "POST" ? { data: { repository: body.includes("timelineItems") ? { issue } : { i128: node } } } : []);
  }, async () => {
    const before = readFileSync(path, "utf8");
    const preview = await runRefresh(repo, scope.pmRoot, { atomic: true, "dry-run": true });
    assert.deepEqual(preview.plan[0]?.changes.map(change => change.field), ["tags"]);
    assert.equal(readFileSync(path, "utf8"), before);
    const applied = await runRefresh(repo, scope.pmRoot, { atomic: true });
    assert.deepEqual(applied.plan, preview.plan);
    assert.equal(applied.updated, 1);
    const item = await mirror(scope);
    assert.deepEqual(item.tags, ["coverage", "gh:unbraind/pm-ops#128"]);
    assert.equal(item.body, initial.body);
    assert.equal(item.closed_at, initial.closed_at);
    assert.equal(item.github_updated_at, initial.github_updated_at);
    const last = (await readHistorySnapshot(path, item.id)).entries.at(-1);
    assert.equal(last?.op, "import");
    assert.ok(last?.patch.some(field => /^\/metadata\/tags(?:\/|$)/.test(field.path)));
    node.updatedAt = "2026-10-05T18:14:50Z";
    node.labels.nodes.push({ name: "release" });
    assert.equal((await runRefresh(repo, scope.pmRoot, {})).updated, 1);
    assert.equal((await mirror(scope)).github_updated_at, node.updatedAt);
    const history = readFileSync(path, "utf8");
    assert.equal((await runRefresh(repo, scope.pmRoot, {})).updated, 0);
    assert.equal(readFileSync(path, "utf8"), history);
  }));
});

test("a label refresh still honors policies explicitly scoped to import", async t => {
  const scope = await tracker(t, true);
  await importFrom(scope.pmRoot, source, { atomic: true });
  const item = await mirror(scope);
  const path = getHistoryPath(scope.pmRoot, item.id);
  const history = readFileSync(path, "utf8");
  const importPolicy = { id: "import-tag-writers", subject: { statuses: ["closed"], operations: ["import"] }, effect: "refuse",
    rule: { kind: "field_writers", fields: ["tags"], authors: ["fixture-reviewer"] } };
  writeFileSync(join(scope.pmRoot, "schema/policies.json"), JSON.stringify({ ...policy, policies: [importPolicy] }));
  for (const atomic of [true, false]) {
    const relabeled = { ...source, labels: [{ name: "blocked-label" }] };
    await assert.rejects(importFrom(scope.pmRoot, relabeled, { atomic, gate: true, "dry-run": true }), {
      code: "workflow_policy_refused", message: /import-tag-writers.*field_writers/,
    });
    assert.equal(readFileSync(path, "utf8"), history);
  }
});

test("an atomic closed label plan refuses evidence written after its snapshot", async t => {
  const scope = await tracker(t, false);
  const { pmRoot } = scope;
  const opts = parseImportOptions({ atomic: true });
  await importFrom(pmRoot, source, { atomic: true });
  const item = await mirror(scope);
  const relabeled = { ...source, labels: [{ name: "coverage" }] };
  const entry = await prepareGithubImport(relabeled, repo, opts, undefined, item, undefined,
    { items: [item], releases: [], timeline: async () => [] });
  assert.ok(entry);
  const resolution = "Local evidence written after planning";
  await assert.rejects(importGithubAtomic(pmRoot, repo, [entry], {
    onPlanStaged: async () => {
      await update(item.id, { reproSteps: "Reproduction", expectedResult: "Expected result", resolution }, scope);
    },
  }), { code: "github_import_closure_changed" });
  const after = await mirror(scope);
  assert.deepEqual(after.tags, item.tags);
  assert.equal(after.resolution, resolution);
});

test("plain labels refuse when the selected mirror content changes before the paired read", async t => {
  const scope = await tracker(t, false);
  await importFrom(scope.pmRoot, source);
  const old = await mirror(scope);
  await update(old.id, { title: "Native title", reproSteps: "Reproduction", expectedResult: "Expected result", resolution: "Current resolution" }, scope);
  const relabeled = { ...source, labels: [{ name: "coverage" }] };
  await assert.rejects(runImport(repo, scope.pmRoot, parseImportOptions({ state: "all" }), {
    resolveToken: () => undefined, fetchIssues: async () => [relabeled], readItems: () => [old],
  }), { code: "github_import_closure_changed" });
  const current = await mirror(scope);
  assert.equal(current.title, "Native title");
  assert.deepEqual(current.tags, old.tags);
});

test("plain labels refuse a native evidence write between the history snapshot and locked finalization", async t => {
  const scope = await tracker(t, false);
  const { pmRoot } = scope;
  await importFrom(pmRoot, source);
  const old = await mirror(scope);
  const history = getHistoryPath(pmRoot, old.id);
  const resolution = "Evidence recorded after the snapshot";
  const evidence = { repro_steps: "Reproduction", expected_result: "Expected result", resolution };
  const settings = await readSettings(pmRoot);
  let captured = false;
  let changed = false;
  let writeFailure: unknown;
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onWrite: [], onIndex: [], beforeMutation: [],
      onRead: [{ layer: "project", name: "plain-closure-writer", run: async context => {
        if (context.path === history) captured = true;
        if (!captured || changed || context.path !== join(pmRoot, "settings.json")) return;
        changed = true;
        await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, () => mutateItem({
          pmRoot, id: old.id, settings, author: "fixture", op: "update",
          mutate: document => {
            Object.assign(document.metadata, evidence);
            return { changedFields: Object.keys(evidence) };
          },
        })).catch(error => { writeFailure = error; });
      } }],
    });
    const error = await importFrom(pmRoot, { ...source, labels: [{ name: "coverage" }] }).catch((failure: unknown) => failure);
    assert.ifError(writeFailure);
    assert.ok(error instanceof Error);
    assert.match(error.message, /closure evidence changed/);
  });
  assert.equal(changed, true);
  const current = await mirror(scope);
  assert.equal(current.resolution, resolution);
  assert.deepEqual(current.tags, old.tags);
});

test("plain gated label preview reports an extension refusal and leaves source history alone", async t => {
  const scope = await tracker(t, true);
  const { pmRoot } = scope;
  await importFrom(pmRoot, source);
  const old = await mirror(scope);
  const history = getHistoryPath(pmRoot, old.id);
  const before = readFileSync(history, "utf8");
  await runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [],
      beforeMutation: [{ layer: "project", name: "plain-label-review", run: context => {
        if (context.operation !== "import" || !context.after?.metadata.tags?.includes("coverage")) return;
        return { allow: false, code: "plain_label_review", message: "Review these labels.", remediation: "Approve the labels and retry." };
      } }],
    });
    await assert.rejects(importFrom(pmRoot, { ...source, labels: [{ name: "coverage" }] }, { gate: true, "dry-run": true }), {
      code: "plain_label_review", message: /planned write\(s\) failed during preflight/,
    });
  });
  assert.equal(readFileSync(history, "utf8"), before);
});
