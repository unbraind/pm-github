import { projectStatusResponse } from "./helpers/project-status-response.ts";
/**
 * Remaining reachable command, import, and planner paths.
 *
 * These cases use real temporary git repositories, the installed pm CLI, and
 * the local HTTP stand-in. Injected dependencies are the production seams
 * (fetch, commit, pm subprocess via PATH), not substitutes for the unit.
 */
import { createImportMirror } from "./helpers/import-mirror.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { init, normalizeItemId, create, mutateItem, readSettings, listAllComplete, certifyCompleteListResult, runWithActiveExtensions, setActiveExtensionHooks } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness, type ExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";

import extension, {
  acquireImportLock,
  deriveAtomicItemId, applyClientFilters,
  applyExportPlan,
  buildIssuesUrl,
  collectProjectsV2Pages,
  importGithubAtomic,
  importCommentSyncLockPath,
  linkImportedDependencies,
  listOwnerProjectsV2Nodes,
  parseImportOptions,
  runImport,
  syncGithubCommentsToAnnotations,
  type GhIssue,
  type ImportOptions, type PmItem,
} from "../index.ts";
import { nodeScenario } from "./helpers/node-scenario.ts";
import { withReadOnlyDirectory } from "./helpers/read-only-directory.ts";

// Root ignores directory write permissions, so read-only-directory fixtures
// cannot produce their write failures there; skip them visibly in that case.
const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
const nonRootOnly = { skip: runsAsRoot && "permission-based fixture: root ignores directory write permissions" };
import { projectItemTag } from "../projects.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";

const harnessPromise: Promise<ExtensionTestHarness> = createExtensionTestHarness(extension, {
  capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"],
});

const REAL_PM = fileURLToPath(new URL("../node_modules/.bin/pm", import.meta.url));
// Standalone test invocations use the same pinned CLI as npm test.
process.env.PATH = path.dirname(REAL_PM) + path.delimiter + process.env.PATH;

function issue(overrides: Partial<GhIssue> = {}): GhIssue {
  return {
    number: 7,
    title: "Widget",
    body: "clean body",
    state: "open",
    labels: [{ name: "bug" }, { name: "" }],
    assignee: null,
    milestone: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    html_url: `https://github.com/acme/widgets/issues/${overrides.number ?? 7}`,
    user: null,
    ...overrides,
  };
}

function opts(extra: Record<string, unknown> = {}): ImportOptions {
  return parseImportOptions(extra);
}

function gitTracker(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(spawnSync("git", ["init", "-q", "-b", "main", root]).status, 0);
  assert.equal(spawnSync("git", ["-C", root, "config", "user.email", "fixture@example.com"]).status, 0);
  assert.equal(spawnSync("git", ["-C", root, "config", "user.name", "Fixture"]).status, 0);
  const tracker = path.join(root, ".agents", "pm");
  fs.mkdirSync(tracker, { recursive: true });
  const init = spawnSync(REAL_PM, ["--path", tracker, "init", "test"], { encoding: "utf8", cwd: root });
  assert.equal(init.status, 0, init.stderr);
  return root;
}

/** Create the real target represented by a command-failure fixture snapshot. */
async function seedGithubItem(root: string, number: number) {
  return (await createImportMirror({ title: "old", type: "Task", tags: `gh:acme/widgets#${number}` },
    { pmRoot: path.join(root, ".agents/pm") })).item;
}

/** Explicit importer-generated targets for command-failure snapshots. */
function mirrorId(number: number): string { return deriveAtomicItemId("acme/widgets", number, "test-", normalizeItemId); }

/** Prime source metadata so a readonly fixture isolates optional annotation writes. */
async function primeSourceTask(root: string): Promise<string> {
  const tracker = path.join(root, ".agents/pm");
  await captureStderr(() => runImport("acme/widgets", tracker, opts({ type: "Task" }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue()],
  }));
  const result = await listAllComplete({}, { pmRoot: tracker, noExtensions: true });
  certifyCompleteListResult(result);
  return result.items[0]!.id;
}

/** Exercise a real SDK policy refusal at its locked mutation boundary. */
async function withNativeRefusal(root: string, refuses: (before: PmItem | undefined, after: PmItem | undefined) => boolean, run: () => Promise<void>, onlyLive = false) {
  await runWithActiveExtensions({ path: path.join(root, ".agents/pm"), noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [], beforeMutation: [{ layer: "project", name: "fixture-native-refusal", run: context => {
      if ((!onlyLive || !("dry_run" in context && context.dry_run)) && refuses(context.before?.metadata, context.after?.metadata)) return { allow: false, code: "fixture_refused", remediation: "Fixture policy refusal" };
    } }] });
    await run();
  });
}

async function withFakePm(body: string, fn: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-fake-pm-"));
  fs.writeFileSync(path.join(dir, "pm"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousReal = process.env.REAL_PM;
  process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
  process.env.REAL_PM = REAL_PM;
  try {
    await fn();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousReal === undefined) delete process.env.REAL_PM;
    else process.env.REAL_PM = previousReal;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("client filters and issue URL query keep optional import constraints", () => {
  const open = issue({ number: 1, milestone: { title: "Now" } });
  const other = issue({ number: 2, milestone: { title: "Later" }, pull_request: {}, draft: true });
  const filtered = applyClientFilters([open, other], opts({ milestone: "Now", "include-prs": true, "skip-drafts": true }));
  assert.deepEqual(filtered.map((item) => item.number), [1]);
  const url = buildIssuesUrl("Acme/Widgets", opts({ labels: "bug", since: "2026-01-01T00:00:00Z", assignee: "octo", all: true }));
  assert.match(url, /labels=bug/);
  assert.match(url, /since=/);
  assert.match(url, /assignee=octo/);
  assert.match(url, /state=all/);
});

test("atomic import falls back when settings are unreadable and reports interruption", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-atomic-settings-"));
  try {
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
    const entry = {
      issueNumber: 7,
      title: "Widget",
      itemType: "Task",
      status: "open",
      description: "GH issue #7: https://github.com/acme/widgets/issues/7",
      body: "b",
      tags: ["gh:acme/widgets#7"],
      comments: [],
      syncAnnotations: false,
    };
    const committed = await importGithubAtomic(root, "acme/widgets", [entry], {
      readSettings: async () => { throw Object.assign(new Error("settings unreadable"), { code: "EACCES" }); },
      normalizeItemId: (value) => value,
      commitItemMutations: async () => ({ status: "committed", recovered: false, transactionId: "tx", results: {} }),
    });
    assert.equal(committed.recovered, false);
    const settingsFault = new Error("Unexpected settings failure");
    await assert.rejects(importGithubAtomic(root, "acme/widgets", [entry], {
      readSettings: async () => { throw settingsFault; },
    }), error => error === settingsFault);
    const interrupted = new Error("stopped");
    interrupted.name = "WorkspaceTransactionInterruptedError";
    await assert.rejects(
      importGithubAtomic(root, "acme/widgets", [entry], {
        readSettings: async () => ({}),
        normalizeItemId: (value) => value,
        commitItemMutations: async () => { throw interrupted; },
      }),
      /interrupted/,
    );
    await assert.rejects(
      importGithubAtomic(root, "acme/widgets", [entry], {
        readSettings: async () => ({}),
        normalizeItemId: (value) => value,
        commitItemMutations: async () => { throw "plain failure"; },
      }),
      /plain failure/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveGitHubToken does not throw when gh cannot be spawned", () => {
  nodeScenario(`
    import assert from 'node:assert/strict';
    import { resolveGitHubToken } from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    assert.equal(resolveGitHubToken(), undefined);
  `, { GITHUB_TOKEN: undefined, GH_TOKEN: undefined, PATH: "" });
});

test("project page collection stops on a missing connection, null nodes, and a cursorless next page", async () => {
  const pages = await collectProjectsV2Pages(async (cursor) => {
    if (cursor === undefined) return { nodes: [null, { number: 1, title: "A", url: "u", closed: false }], pageInfo: { hasNextPage: true, endCursor: "c1" } };
    if (cursor === "c1") return { pageInfo: { hasNextPage: true } };
    return null;
  });
  assert.equal(pages.length, 1);
  const org = await listOwnerProjectsV2Nodes("acme", async () => ({
    user: null,
    organization: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [{ number: 3, title: "Org", url: "o", closed: true }] } },
  }));
  assert.equal(org[0]?.number, 3);
});

test("export apply records a non-Error failure and an update missing its number", async () => {
  const { stderr, result } = await captureStderr(() => applyExportPlan([
    { action: "update", id: "pm-1", payload: { title: "T", body: "", labels: [], state: "open" } },
    { action: "create", payload: { title: "C", body: "", labels: [], state: "open" } },
  ], "acme/widgets", "tok", async () => { throw "exporter down"; }));
  assert.equal(result.failed, 2);
  assert.match(stderr.join("\n"), /exporter down/);
  assert.match(stderr.join("\n"), /missing its GitHub issue number/);
});

test("dependency linking reports an unavailable snapshot and a detector failure", async () => {
  const skipped = await linkImportedDependencies("acme/widgets", [issue({ body: "Blocked by #2" })], "unused", {
    listItemMetadata: async () => { throw Object.assign(new Error("metadata down"), { code: "EIO" }); },
  });
  assert.match(skipped.failures[0] ?? "", /metadata down/);
  const advised = await linkImportedDependencies("acme/widgets", [issue({ number: 1, body: "Blocked by #2" })], "unused", {
    listItemMetadata: async () => [
      { id: "pm-1", github_repo: "acme/widgets", github_number: 1, tags: ["gh:acme/widgets#1"], status: "open" },
      { id: "pm-2", github_repo: "acme/widgets", github_number: 2, tags: ["gh:acme/widgets#2"], status: "open" },
    ],
    applyDependencyLink: () => ({ ok: true, stderr: "" }),
    collectOrderingCycleWarnings: () => { throw Object.assign(new Error("detector down"), { code: "EIO" }); },
  });
  assert.deepEqual(advised.failures, ["ordering-cycle advisory skipped: detector down"]);
  assert.deepEqual(advised.orderingCycleWarnings, []);
  assert.equal(advised.linked, 1);
});

test("optional comment fetches skip nonfatal errors while mandatory reads propagate unexpected errors", async () => {
  const root = gitTracker("pm-github-classifier-");
  try {
    const source = issue({ body: "Blocked by #2", comments: 1 });
    const incoming = [source, issue({ number: 2, html_url: "https://github.com/acme/widgets/issues/2" })];
    const fetch = { resolveToken: () => undefined, fetchIssues: async () => incoming };
    const fault = new Error("Unexpected collaborator failure");
    const fail = async () => { throw fault; };
    const sameFault = (error: unknown) => error === fault;
    const skipped = await captureStderr(() => runImport("acme/widgets", root, opts({ "with-comments": true, dryRun: true }), {
      ...fetch, fetchIssueComments: fail,
    }));
    assert.equal(Reflect.get(skipped.result, "wouldImport"), 2);
    assert.match(skipped.stderr.join("\n"), /failed to fetch comments.*Unexpected collaborator failure/);
    await assert.rejects(runImport("acme/widgets", root, opts({ gate: true, "link-deps": true }), {
      ...fetch, listItemMetadata: fail,
    }), sameFault);
    await assert.rejects(linkImportedDependencies("acme/widgets", incoming, root, { listItemMetadata: fail }), sameFault);

    const metadata = incoming.map(({ number }) => ({ id: `pm-${number}`, github_repo: "acme/widgets", github_number: number, tags: [] }));
    await assert.rejects(linkImportedDependencies("acme/widgets", incoming, root, {
      listItemMetadata: async () => metadata,
      applyDependencyLink: () => ({ ok: true, stderr: "" }),
      collectOrderingCycleWarnings: () => { throw fault; },
    }), sameFault);

    const privacyRefusal = Object.assign(new Error("Fixture privacy refusal"), { code: "github_import_preflight_failed" });
    await assert.rejects(runImport("acme/widgets", root, opts({ "with-comments": true }), {
      ...fetch, fetchIssueComments: async () => { throw privacyRefusal; },
    }), error => error === privacyRefusal);
    await assert.rejects(runImport("acme/widgets", root, opts({}), {
      ...fetch, fetchIssues: async () => { throw privacyRefusal; },
    }), error => error === privacyRefusal);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("annotation reads propagate an unreadable existing item before syncing or staging", nonRootOnly, async () => {
  const root = gitTracker("pm-github-unreadable-comments-");
  const pmRoot = path.join(root, ".agents/pm");
  try {
    const id = await primeSourceTask(root);
    const { items: [match] } = await listAllComplete({}, { pmRoot, noExtensions: true });
    const file = path.join(pmRoot, "tasks", `${id}.toon`);
    const permissions = fs.statSync(file).mode & 0o777;
    const comment = { id: 71, body: "Pending comment", created_at: "2026-01-02T00:00:00Z", user: null };
    fs.chmodSync(file, 0o000);
    try {
      await assert.rejects(syncGithubCommentsToAnnotations(id, [comment], pmRoot, 7), { code: "EACCES" });
      await assert.rejects(importGithubAtomic(pmRoot, "acme/widgets", [{
        issueNumber: 7, itemType: "Task", status: "open", title: "Widget", body: "Replacement",
        description: "GH issue #7: https://github.com/acme/widgets/issues/7", tags: ["gh:acme/widgets#7"],
        match, comments: [comment], syncAnnotations: true,
      }]), (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, "EACCES");
        assert.match(error.message, /could not read existing annotations.*during preflight/);
        assert.equal((error.cause as NodeJS.ErrnoException).code, "EACCES");
        return true;
      });
    } finally { fs.chmodSync(file, permissions); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("ungated import skips a blank title, reports comment-fetch failure, and previews link-deps", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-import-preview-"));
  try {
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot: root, noExtensions: true });
    const { stderr, result } = await captureStderr(() => runImport("acme/widgets", root, opts({ "link-deps": true, dryRun: true, "with-comments": true }), {
      resolveToken: () => "tok",
      readItems: () => [],
      fetchIssues: async () => [issue({ title: "   ", number: 1 }), issue({ number: 2, body: "Blocked by #9" })],
      fetchIssueComments: async () => { throw Object.assign(new Error("comments down"), { code: "ECONNRESET" }); },
    }));
    assert.ok("dryRun" in result);
    assert.equal(result.dryRun, true);
    assert.match(stderr.join("\n"), /failed to fetch comments/);
    assert.match(stderr.join("\n"), /comments down/);
    assert.match(stderr.join("\n"), /link-deps/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("gated atomic import reports a recovered journal and fails closed after a post-write leak", async () => {
  const root = gitTracker("pm-github-gate-write-");
  try {
    const recovered = await captureStderr(() => runImport("acme/widgets", path.join(root, ".agents", "pm"), opts({ atomic: true }), {
      resolveToken: () => "tok",
      readItems: () => [],
      fetchIssues: async () => [issue()],
      commitAtomic: async () => ({
        transactionId: "tx-recovered",
        recovered: true,
        imported: 0,
        updated: 0,
        recoveredItems: 1,
        itemIds: new Map([[7, "pm-recovered"]]),
      }),
    }));
    assert.match(recovered.stderr.join("\n"), /recovered transaction tx-recovered/);

    await assert.rejects(captureStderr(() => runImport("acme/widgets", path.join(root, ".agents", "pm"), opts({ atomic: true, gate: true }), {
      resolveToken: () => "tok",
      fetchIssues: async () => [issue({ body: "clean" })],
      commitAtomic: async (tracker, repo, entries) => {
        const receipt = await importGithubAtomic(tracker, repo, entries);
        fs.writeFileSync(path.join(root, ".agents", "pm", "issues", "leak.txt"), `body: "token ${"ghp_" + "b".repeat(36)}"\n`);
        return receipt;
      },
    })), /FAIL/);
    fs.rmSync(path.join(root, ".agents", "pm", "issues", "leak.txt"));

    await assert.rejects(captureStderr(() => runImport("acme/widgets", path.join(root, ".agents", "pm"), opts({ atomic: true, gate: true }), {
      resolveToken: () => "tok",
      fetchIssues: async () => [issue({ body: "still clean" })],
      commitAtomic: async (tracker, repo, entries) => {
        const receipt = await importGithubAtomic(tracker, repo, entries);
        fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
        return receipt;
      },
    })), /could not read the proposed tracker change|not inside a Git work tree/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a gated non-atomic import fails closed when a planned write fails", async () => {
  // The close reconciliation is refused: the item keeps its provenance tag, so
  // only the write count can show that the tracker no longer matches the plan.
  const root = gitTracker("pm-github-gated-write-fail-");
  try {
    const existing = await seedGithubItem(root, 8);
    const clean = await seedGithubItem(root, 9);
    await withNativeRefusal(root, (_before, after) => after?.id === existing.id && after.status === "closed", async () => {
      await captureStderr(() => assert.rejects(runImport("acme/widgets", root, opts({ gate: true }), {
        resolveToken: () => "tok",
        readItems: () => [existing, clean],
        // #9 updates cleanly, so the import is not an all-failed run; only the
        // write count can show that #8's close never happened.
        fetchIssues: async () => [
          issue({ number: 8, state: "closed", state_reason: "completed", closed_at: "2026-02-01T00:00:00Z" }),
          issue({ number: 9 }),
        ],
      }), /planned write\(s\) failed/));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const linking of [false, true]) {
  test(`a refused ${linking ? "provider link" : "source cancellation"} cannot pass the import gate`, async () => {
    const root = gitTracker("pm-github-fidelity-refused-");
    const tracker = path.join(root, ".agents/pm");
    const recorded = JSON.parse(fs.readFileSync(new URL("fixtures/import-fidelity/pm-beads-85.json", import.meta.url), "utf8")) as GhIssue;
    const source: GhIssue = { ...recorded, state_reason: "not_planned",
      ...(linking ? { body: "Mirrored from https://linear.app/fixture/issue/ENG-85" } : {}) };
    try {
      const owner = (await (linking ? create : createImportMirror)({ title: "Existing owner", type: "Task",
        description: linking ? "[linear] linear_id=fixture linear_url=https://linear.app/fixture/issue/ENG-85" : "Existing GitHub owner",
        tags: linking ? "linear:fixture" : "gh:unbraind/pm-beads#85" }, { pmRoot: tracker })).item;
      await withNativeRefusal(root, (before, after) => after?.id === owner.id && (linking
        ? !before?.tags?.includes("gh:unbraind/pm-beads#85") && Boolean(after.tags?.includes("gh:unbraind/pm-beads#85"))
        : after.status === "canceled"), async () => {
        await withMockGithub((request, response) => {
          jsonResponse(response, 200, request.url?.includes("/timeline") ? [] : [source]);
        }, async () => {
          await captureStderr(() => assert.rejects(runImport("unbraind/pm-beads", tracker, opts({ gate: true }),
            { resolveToken: () => undefined }), linking ? /Could not link/ : /Could not cancel/));
        });
      });
      const corpus = certifyCompleteListResult(await listAllComplete({}, { pmRoot: tracker, noExtensions: true }));
      assert.equal(corpus.items.length, 1);
      assert.equal(corpus.items[0]!.id, owner.id);
      assert.equal(corpus.items[0]!.status, "open");
      assert.equal(corpus.items[0]!.closed_at, undefined);
      assert.equal(corpus.items[0]!.github_state, undefined);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

// A gated --comments-mode annotations|both import must be all-or-nothing for
// native comments too: a contended comment-sync lock, a refused per-comment
// add, and an unparsable created id all leave planned comments unwritten while
// every other check stays green, so the plan-divergence refusal is the only
// thing that can fail the run closed. The ungated twins pin the unchanged
// warn-and-continue behaviour.

test("a gated import fails closed when the comment-sync lock is contended", async () => {
  const root = gitTracker("pm-github-gated-lock-");
  const existing = await seedGithubItem(root, 7);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  try {
    assert.ok(holder.pid && holder.pid > 0);
    const lockPath = importCommentSyncLockPath(root, existing.id);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, token: "held", created_at: new Date().toISOString() }) + "\n");
    await withFakePm(`exec "$REAL_PM" "$@"`, async () => {
      const gated = await captureStderr(() => assert.rejects(runImport("acme/widgets", root, opts({ gate: true, "comments-mode": "annotations" }), {
        resolveToken: () => "tok",
        readItems: () => [existing],
        fetchIssues: async () => [issue({ comments: 1 })],
        fetchIssueComments: async () => [{ id: 3, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "held note" }],
      }), /planned write\(s\) failed/));
      assert.match(gated.stderr.join("\n"), /another import holds the comment-sync lock/);
    });
  } finally {
    holder.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a gated import fails closed when a per-comment add fails mid-sync", nonRootOnly, async () => {
  const root = gitTracker("pm-github-gated-add-fail-");
  const tracker = path.join(root, ".agents", "pm");
  const itemId = await primeSourceTask(root);
  const syncedComment = { id: 21, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "already synced" };
  const failingComment = { id: 22, user: { login: "octo" }, created_at: "2026-01-02T00:00:00Z", body: "cannot land" };
  await syncGithubCommentsToAnnotations(itemId, [syncedComment], tracker, 7);
  try {
    await withReadOnlyDirectory(path.join(tracker, "tasks"), async () => {
      const gated = await captureStderr(() => assert.rejects(runImport("acme/widgets", root, opts({ type: "Task", gate: true, "comments-mode": "annotations" }), {
        resolveToken: () => "tok", fetchIssues: async () => [issue({ comments: 2 })],
        fetchIssueComments: async () => [syncedComment, failingComment],
      }), /planned write\(s\) failed/));
      assert.match(gated.stderr.join("\n"), /comment 22 sync failed/);
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("native creation returns its planned identity and synchronizes annotations without CLI output parsing", async () => {
  const root = gitTracker("pm-github-native-create-");
  try {
    const { result } = await captureStderr(() => runImport("acme/widgets", root, opts({ gate: true, "comments-mode": "annotations" }), {
      resolveToken: () => "tok", fetchIssues: async () => [issue({ comments: 1 })],
      fetchIssueComments: async () => [{ id: 31, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "note" }],
    }));
    assert.equal("imported" in result && result.imported, 1);
    const item = certifyCompleteListResult(await listAllComplete({ includeBody: true }, { pmRoot: path.join(root, ".agents/pm") })).items[0]!;
    assert.equal(item.id, mirrorId(7));
    assert.equal(item.comments?.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a gated atomic import fails closed when committed items lack their planned comments", async () => {
  const root = gitTracker("pm-github-gated-atomic-comments-");
  const tracker = path.join(root, ".agents", "pm");
  try {
    await runWithActiveExtensions({ path: tracker, noExtensions: true }, async () => {
      setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], onRead: [], onWrite: [], onIndex: [], beforeMutation: [{ layer: "project", name: "fixture-comments", run: context => {
        if (context.operation === "comment_add") return { allow: false, code: "fixture_annotation_refused", remediation: "Repair source comments on a normal sync" };
      } }] });
      await assert.rejects(captureStderr(() => runImport("acme/widgets", tracker, opts({ atomic: true, gate: true, "comments-mode": "annotations" }), {
        resolveToken: () => "tok", fetchIssues: async () => [issue({ comments: 1 })],
        fetchIssueComments: async () => [{ id: 41, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "note" }],
      })), { code: "fixture_annotation_refused" });
    });
    assert.equal((await listAllComplete({}, { pmRoot: tracker })).items.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(tracker, "transactions/pm-github")).filter(name => name.endsWith(".json")), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the same comment-sync failures without --gate still import with a warning", nonRootOnly, async () => {
  const root = gitTracker("pm-github-ungated-comments-");
  const tracker = path.join(root, ".agents", "pm");
  const itemId = await primeSourceTask(root);
  assert.ok(itemId);
  const failingComment = { id: 52, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "cannot land" };
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    assert.ok(holder.pid && holder.pid > 0);
    const lockPath = importCommentSyncLockPath(root, itemId);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, token: "held", created_at: new Date().toISOString() }) + "\n");
    {
      const contended = await captureStderr(() => runImport("acme/widgets", root, opts({ type: "Task", "comments-mode": "annotations" }), {
        resolveToken: () => "tok",
        fetchIssues: async () => [issue({ comments: 1 })],
        fetchIssueComments: async () => [failingComment],
      }));
      assert.ok("updated" in contended.result && contended.result.updated === 0);
      assert.ok("commentWriteFailures" in contended.result && contended.result.commentWriteFailures === 1);
      assert.match(contended.stderr.join("\n"), /another import holds the comment-sync lock/);
    }
    fs.rmSync(lockPath, { force: true });
    const tasksDir = path.join(tracker, "tasks");
    await withReadOnlyDirectory(tasksDir, async () => {
      {
        const refused = await captureStderr(() => runImport("acme/widgets", root, opts({ type: "Task", "comments-mode": "annotations" }), {
          resolveToken: () => "tok",
          fetchIssues: async () => [issue({ comments: 1 })],
          fetchIssueComments: async () => [failingComment],
        }));
        assert.ok("updated" in refused.result && refused.result.updated === 0);
        assert.ok("commentWriteFailures" in refused.result && refused.result.commentWriteFailures === 1);
        assert.match(refused.stderr.join("\n"), /comment 52 sync failed/);
      }
    });
  } finally {
    holder.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("non-atomic import reports native update, close, reopen and create guard refusals", async () => {
  const root = gitTracker("pm-github-import-fail-");
  try {
    const existing7 = await seedGithubItem(root, 7);
    const existing8 = await seedGithubItem(root, 8);
    await captureStderr(() => runImport("acme/widgets", root, opts({ atomic: true }), { resolveToken: () => undefined,
      fetchIssues: async () => [issue({ number: 9, state: "closed", state_reason: "completed", closed_at: "2026-02-01T00:00:00Z" })], fetchIssueTimeline: async () => [] }));
    const cases = [
      { source: issue({ assignee: { login: "octo" }, milestone: { title: "Now" } }), id: existing7.id, operation: "update", refuses: (before: PmItem | undefined, after: PmItem | undefined) => before?.title !== after?.title },
      { source: issue({ number: 8, state: "closed", state_reason: "completed", closed_at: "2026-02-01T00:00:00Z" }), id: existing8.id, operation: "import", refuses: (_before: PmItem | undefined, after: PmItem | undefined) => after?.status === "closed" },
      { source: issue({ number: 9 }), id: mirrorId(9), operation: "import", refuses: (before: PmItem | undefined, after: PmItem | undefined) => before?.status === "closed" && after?.status === "open" },
      { source: issue({ number: 10 }), id: mirrorId(10), operation: "create", refuses: (before: PmItem | undefined) => !before },
    ];
    for (const entry of cases) await withNativeRefusal(root, (before, after) => after?.id === entry.id && entry.refuses(before, after), async () => {
      await assert.rejects(runImport("acme/widgets", root, opts(), {
        resolveToken: () => "tok", fetchIssues: async () => [entry.source], fetchIssueTimeline: async () => [],
      }), { code: "fixture_refused", message: new RegExp(`denied ${entry.operation}`) });
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("comment-lock acquisition backs off and retries when it cannot stat the published lock", { timeout: 5000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-lock-retry-"));
  const { statSync } = fs;
  const { setTimeout } = globalThis;
  const clock = Date.now;
  t.after(() => {
    fs.statSync = statSync;
    globalThis.setTimeout = setTimeout;
    Date.now = clock;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const itemId = "fixture-retry";
  const lockPath = importCommentSyncLockPath(root, itemId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.symlinkSync(path.join(root, "missing-lock-target"), lockPath);
  const now = clock();
  Date.now = () => now;
  let removed = false;
  let waited = false;
  globalThis.setTimeout = new Proxy(setTimeout, {
    apply(timer, receiver, args) {
      const delay = args[1];
      if (removed && typeof delay === "number" && delay > 0 && delay <= 80) waited = true;
      return Reflect.apply(timer, receiver, args);
    },
  });
  fs.statSync = new Proxy(statSync, {
    apply(stat, receiver, args) {
      if (args[0] === lockPath && !removed) {
        fs.unlinkSync(lockPath);
        removed = true;
      }
      return Reflect.apply(stat, receiver, args);
    },
  });
  const result = await acquireImportLock(root, itemId, { waitMs: 80 });
  assert.equal(result.status, "acquired");
  result.lock.release();
  assert.equal(removed, true);
  assert.equal(waited, true);
});

test("comment sync skips a contended lock and reports a per-comment write failure", nonRootOnly, async () => {
  const root = gitTracker("pm-github-comments-");
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    assert.ok(holder.pid && holder.pid > 0);
    const created = spawnSync(REAL_PM, ["--path", root, "create", "task", "Commented", "--description", "d"], { encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    const listed = spawnSync(REAL_PM, ["--pm-path", root, "--json", "list", "--full"], { encoding: "utf8" });
    const items = JSON.parse(listed.stdout) as { items?: Array<{ id: string }> };
    const itemId = items.items?.[0]?.id;
    assert.ok(itemId);
    const lockPath = importCommentSyncLockPath(root, itemId);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, token: "held", created_at: new Date().toISOString() }) + "\n");
    const contended = await captureStderr(() => syncGithubCommentsToAnnotations(itemId, [
      { id: 4, user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", body: "held" },
    ], path.join(root, ".agents", "pm"), 7));
    assert.match(contended.stderr.join("\n"), /another import holds the comment-sync lock/);
    fs.rmSync(lockPath, { force: true });

    const itemFile = fs.readdirSync(path.join(root, ".agents", "pm", "tasks"))[0];
    assert.ok(itemFile);
    const tasksDir = path.join(root, ".agents", "pm", "tasks");
    await withReadOnlyDirectory(tasksDir, async () => {
      const failed = await captureStderr(() => syncGithubCommentsToAnnotations(itemId, [
        { id: 5, body: "", user: null, created_at: "2026-01-01T00:00:00Z" },
      ], path.join(root, ".agents", "pm"), 7));
      assert.equal(failed.result.added, 0);
      assert.match(failed.stderr.join("\n"), /sync failed/);
    });
  } finally {
    holder.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("registered commands print text diagnostics and reject empty project and export selectors", async () => {
  const ext = await harnessPromise;
  await withEnv({ GITHUB_TOKEN: "tok", GH_TOKEN: undefined, PM_GITHUB_SYNC: undefined }, async () => {
    await assert.rejects(
      ext.runCommand({ command: "github project list", args: [], options: {}, global: { json: true } }),
      /Usage: pm github project list/,
    );
    await assert.rejects(
      ext.runCommand({ command: "github export", options: { ids: "" }, global: { json: true }, pmRoot: fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-export-empty-")) }),
      /--ids requires at least one/,
    );

    const listed = await captureStderr(() => withMockGithub((_req, res) => {
      jsonResponse(res, 200, { data: {
        user: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [
          { number: 5, title: null, url: null, closed: true, shortDescription: null },
          { number: 6, title: "Open", url: "", closed: false },
        ] } },
        organization: null,
      } });
    }, () => ext.runCommand({ command: "github project list", args: ["acme"], global: { json: false } })));
    assert.match(listed.stderr.join("\n"), /Projects for acme/);
    assert.match(listed.stderr.join("\n"), /\[closed\]/);

    const fields = await captureStderr(() => withMockGithub((_req, res) => {
      jsonResponse(res, 200, { data: {
        user: { projectV2: { id: "PVT", title: "Board", url: "https://example.test/board", statusField: null } },
        organization: null,
        node: { fields: { nodes: [
          { __typename: "ProjectV2FieldCommon", name: "Notes", dataType: "TEXT" },
          null,
        ] } },
      } });
    }, () => ext.runCommand({ command: "github project fields", args: ["acme/5"], global: { json: false } })));
    assert.match(fields.stderr.join("\n"), /Status field: \(none/);

    const validated = await captureStderr(() => withMockGithub((_req, res) => {
      jsonResponse(res, 404, { message: "missing" });
    }, async () => {
      await assert.rejects(
        ext.runCommand({ command: "github validate", args: ["acme/missing"], global: { json: false } }),
        /check failed/,
      );
    }));
    assert.match(validated.stderr.join("\n"), /check failed/);

  });
});

test("project import dry-run counts an update and apply fails closed when every create fails", async () => {
  const ext = await harnessPromise;
  const root = gitTracker("pm-github-project-import-");
  try {
    const tag = projectItemTag({ owner: "acme", number: 5 }, "PVTI_known");
    const created = spawnSync(REAL_PM, ["--path", root, "create", "task", "Linked board item", "--tags", tag], { encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    await withEnv({ GITHUB_TOKEN: "tok", GH_TOKEN: undefined }, async () => {
      const preview = await captureStderr(() => withMockGithub((_req, res) => {
        jsonResponse(res, 200, { data: {
          user: { projectV2: { id: "PVT", title: "Board", url: "https://example.test/board", statusField: { id: "F", name: "Status", options: [{ id: "o", name: "Todo" }] } } },
          organization: null,
          node: { items: { pageInfo: { hasNextPage: false }, nodes: [
            { id: "PVTI_known", content: { __typename: "DraftIssue", title: "Linked", body: "b" } },
            { id: "PVTI_pr", content: { __typename: "PullRequest", title: "PR", number: 4, url: "https://example.test/pr/4", state: "OPEN", repository: { nameWithOwner: "acme/widgets" } } },
            { id: "PVTI_redacted", content: null },
          ] } },
        } });
      }, () => ext.runCommand({
        command: "github project import",
        args: ["acme/5"],
        options: { "dry-run": true },
        pmRoot: root,
        global: { json: false },
      })));
      assert.match(preview.stderr.join("\n"), /dry-run/);

      const project = { id: "PVT", title: "Board", url: "https://example.test/board", statusField: null };
      const nodes = [{ id: "PVTI_new", content: { __typename: "DraftIssue", title: "New", body: "b" } }];
      await withMockGithub((_req, res, body) => {
        const { query, variables } = JSON.parse(body);
        jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
          : { data: { user: { projectV2: project }, node: { items: { nodes } } } });
      }, async () => {
        await withNativeRefusal(root, before => !before, async () => {
          await assert.rejects(ext.runCommand({
            command: "github project import",
            args: ["acme/5"],
            pmRoot: root,
            global: { json: true },
          }), /Imported 0 project item/);
        }, true);
      });
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sync reports a non-retryable PATCH failure and the after-command hook names the upstream repo", async () => {
  const ext = await harnessPromise;
  const root = gitTracker("pm-github-sync-hook-");
  try {
    const created = spawnSync(REAL_PM, ["--path", root, "create", "task", "Linked", "--status", "closed", "--tags", "gh:acme/widgets#5"], { encoding: "utf8" });
    if (created.status !== 0) {
      const open = spawnSync(REAL_PM, ["--path", root, "create", "task", "Linked", "--tags", "gh:acme/widgets#5"], { encoding: "utf8" });
      assert.equal(open.status, 0, open.stderr);
      const listed = spawnSync(REAL_PM, ["--pm-path", root, "--json", "list", "--full"], { encoding: "utf8" });
      const id = (JSON.parse(listed.stdout) as { items?: Array<{ id: string }> }).items?.[0]?.id;
      assert.ok(id);
      assert.equal(spawnSync(REAL_PM, ["--path", root, "close", id, "--reason", "fixture closed"], { encoding: "utf8" }).status, 0);
    }
    const tracker = path.join(root, ".agents/pm");
    const linked = (await listAllComplete({}, { pmRoot: tracker })).items[0]!;
    const linkedId = linked.id;
    await mutateItem({ pmRoot: tracker, settings: await readSettings(tracker), id: linkedId, author: "fixture", op: "update", mutate: document => {
      document.metadata.github_url = "https://github.com/acme/widgets/issues/5";
      return { changedFields: ["github_url"] };
    } });
    await withEnv({ GITHUB_TOKEN: "tok", GH_TOKEN: undefined }, async () => {
      const patched = await captureStderr(() => withMockGithub((req, res) => {
        if (req.method === "PATCH") jsonResponse(res, 422, { message: "no" });
        else jsonResponse(res, 200, { state: "open", title: "Linked", number: 5 });
      }, () => ext.runCommand({
        command: "github sync",
        options: { repo: "acme/widgets", "allow-reference-tags": true },
        pmRoot: root,
        global: { json: false },
      })));
      assert.match(patched.stderr.join("\n"), /PATCH failed/);
      assert.match(patched.stderr.join("\n"), /github_api_http_422/);
    });

    await withEnv({ PM_GITHUB_SYNC: "1" }, async () => {
      const nudged = await captureStderr(() => ext.runHook({
        kind: "after_command",
        context: { command: "close", args: [linkedId], pm_root: root, ok: true },
      }));
      assert.match(nudged.stderr.join("\n"), /pm github sync --repo acme\/widgets/);
      const silent = await captureStderr(() => ext.runHook({
        kind: "after_command",
        context: { command: "close", args: ["fixture-missing"], pm_root: root, ok: true },
      }));
      assert.equal(silent.stderr.join("\n"), "");
      await ext.runHook({ kind: "after_command", context: { command: "list", args: [linkedId], pm_root: root, ok: true } });
      await ext.runHook({ kind: "after_command", context: { command: "close", args: [], pm_root: root, ok: true } });
      await ext.runHook({ kind: "after_command", context: { command: "close", args: [linkedId], pm_root: "", ok: true } });
      await ext.runHook({ kind: "after_command", context: { command: "close", args: [linkedId], pm_root: root, ok: false } });
    });
    await ext.runHook({ kind: "after_command", context: { command: "close", args: [linkedId], pm_root: root, ok: true } });
  } finally {
    delete process.env.FAKE_PM_MODE;
    delete process.env.PM_GITHUB_SYNC;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("plain imports preserve assigned metadata and synchronize existing annotations", async () => {
  const root = gitTracker("pm-github-metadata-");
  const tracker = path.join(root, ".agents/pm");
  try {
    const common = { resolveToken: () => undefined, fetchIssues: async () => [issue({ assignee: { login: "fixture" }, milestone: { title: "Sprint" }, comments: 1 })],
      fetchIssueComments: async () => [{ id: 11, body: "public note", user: null, created_at: "2026-01-01T00:00:00Z" }] };
    const first = await captureStderr(() => runImport("acme/widgets", tracker, opts({ "comments-mode": "annotations" }), common));
    assert.ok("imported" in first.result && first.result.imported === 1);
    const second = await captureStderr(() => runImport("acme/widgets", tracker, opts({ "comments-mode": "annotations" }), common));
    assert.ok("updated" in second.result && second.result.updated === 0);
    const items = JSON.parse(spawnSync(REAL_PM, ["--path", tracker, "list", "--json", "--full"], { encoding: "utf8" }).stdout) as { items: Array<{ assignee: string; sprint: string; comments: Array<{ text: string }> }> };
    assert.equal(items.items[0]?.assignee, "fixture");
    assert.equal(items.items[0]?.sprint, "Sprint");
    assert.equal(items.items[0]?.comments.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("plain create and finalization propagate typed guard refusals", async () => {
  const root = gitTracker("pm-github-create-boundary-");
  const tracker = path.join(root, ".agents/pm");
  try {
    await withNativeRefusal(root, (_before, after) => after?.id === mirrorId(7) && after.status === "closed", async () => {
      await assert.rejects(runImport("acme/widgets", tracker, opts(), {
        resolveToken: () => undefined, fetchIssues: async () => [issue({ state: "closed", closed_at: null })],
      }), { code: "fixture_refused", message: /denied import/ });
    });
    await withNativeRefusal(root, (before, after) => !before && after?.id === mirrorId(2), async () => {
      await assert.rejects(runImport("acme/widgets", tracker, opts({ "comments-mode": "annotations" }), {
        resolveToken: () => undefined, fetchIssues: async () => [issue({ number: 2 })], fetchIssueComments: async () => [],
      }), { code: "fixture_refused", message: /denied create/ });
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("gated comment failures stop before mutation and recovered receipts permit omitted item count", async () => {
  const root = gitTracker("pm-github-gated-comments-");
  const tracker = path.join(root, ".agents/pm");
  try {
    await assert.rejects(runImport("acme/widgets", tracker, opts({ gate: true, atomic: true, "with-comments": true }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue()], fetchIssueComments: async () => { throw Object.assign(new Error("comments unavailable"), { code: "ECONNRESET" }); },
    }), /comments for issue #7 could not be read/);
    assert.deepEqual(fs.readdirSync(path.join(tracker, "issues")).filter(name => name.endsWith(".toon")), []);
    const recovered = await captureStderr(() => runImport("acme/widgets", tracker, opts({ atomic: true }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue()],
      commitAtomic: async (root, repo, entries) => {
        await importGithubAtomic(root, repo, entries);
        const receipt = await importGithubAtomic(root, repo, entries);
        const { recoveredItems: _count, ...legacy } = receipt;
        return legacy;
      },
    }));
    assert.match(recovered.stderr.join("\n"), /covering 1 item/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Projects import fails closed at each local mutation boundary", async () => {
  const root = gitTracker("pm-project-import-boundaries-");
  try {
    const created = spawnSync(REAL_PM, ["--path", root, "create", "task", "Linked", "--tags", projectItemTag({ owner: "acme", number: 5 }, "linked")], { encoding: "utf8" });
    assert.equal(created.status, 0, created.stderr);
    for (const fixture of [
      { id: "linked", fail: "update", diagnostic: /update failed/ },
      { id: "linked", fail: "close", diagnostic: /close failed after tracker update/ },
      { id: "linked", fail: "close", diagnostic: /close failed —/ },
      { id: "new", fail: "create", diagnostic: /create failed/ },
      { id: "new", fail: "close", diagnostic: /close failed after creating tracker item/ },
    ]) {
      const project = { id: "board", title: "Board", statusField: { id: "status", name: "Status", options: [{ id: "done", name: "Done" }] } };
      const nodes = [{ id: fixture.id, fieldValueByName: { name: "Done", optionId: "done" }, content: { __typename: "DraftIssue", title: "Closed candidate" } }];
      await withEnv({ GITHUB_TOKEN: "fixture-token", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
        const { query, variables } = JSON.parse(body);
        jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
          : { data: query.includes("projectV2(number:") ? { user: { projectV2: project } } : { node: { items: { nodes } } } });
      }, () => withNativeRefusal(root, (before, after) => fixture.fail === "create" ? !before
        : Boolean(before) && (fixture.fail === "close") === (after?.status === "closed"), async () => {
        const { stderr } = await captureStderr(() => assert.rejects((harnessPromise.then(ext => ext.runCommand({ command: "github project import", args: ["acme/5"], pmRoot: root }))), /Imported 0 project item/));
        assert.match(stderr.join("\n"), fixture.diagnostic);
      }, true)));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const existing of [false, true]) {
  test(`Projects policy preflights terminal rows without partial tracker writes (existing=${existing})`, async t => {
    const root = gitTracker("pm-project-import-policy-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pmRoot = path.join(root, ".agents", "pm");
    const ref = { owner: "acme", number: 5 };
    const tag = projectItemTag(ref, "terminal");
    if (existing) await create({ title: "Existing content", type: "Task", tags: tag }, { pmRoot });
    const policies = path.join(pmRoot, "schema", "policies.json");
    fs.mkdirSync(path.dirname(policies), { recursive: true });
    fs.writeFileSync(policies, JSON.stringify({ version: 1, enforcement: "refuse", policies: [{
      id: "board-close", subject: { operations: ["close"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] },
    }] }));
    const snapshot = () => Object.fromEntries(fs.readdirSync(pmRoot, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => path.join(entry.parentPath, entry.name))
      .map(file => [path.relative(pmRoot, file), fs.readFileSync(file, "hex")])
      .filter(([file]) => /^(tasks|history)[/\\]/.test(file!)));
    const original = snapshot();
    const project = { id: "board", title: "Board", statusField: { id: "status", name: "Status", options: [{ id: "done", name: "Done" }] } };
    const nodes = [{ id: "terminal", fieldValueByName: { name: "Done", optionId: "done" },
      content: { __typename: "DraftIssue", title: "Board content", body: "Updated from Projects" } }];
    await withEnv({ GITHUB_TOKEN: "fixture-token", GH_TOKEN: undefined }, () => withMockGithub((_req, res, body) => {
      const { query, variables } = JSON.parse(body);
      jsonResponse(res, 200, query.includes("nodes(ids:") ? projectStatusResponse(variables.ids, project, nodes)
        : { data: query.includes("projectV2(number:") ? { user: { projectV2: project } } : { node: { items: { nodes } } } });
    }, async server => {
      const ext = await harnessPromise;
      const run = (dryRun: boolean) => captureStderr(() => ext.runCommand({ command: "github project import", args: ["acme/5"],
        options: { "dry-run": dryRun }, pmRoot, global: { json: true } }));
      for (const dryRun of [true, false]) {
        await assert.rejects(run(dryRun), { code: "workflow_policy_refused", message: /Projects import policy preview for card terminal: close failed.*board-close/ });
        assert.deepEqual(snapshot(), original, "policy refusal must not alter an item, history, or source audit");
      }
      assert.equal(server.requests.filter(request => request.body.includes("nodes(ids:")).length, 0, "preflight stops before live writes");
      fs.rmSync(policies);
      const preview = (await run(true)).result.result;
      assert.deepEqual(preview, { dryRun: true, project: "acme/5", wouldImport: existing ? 0 : 1, wouldUpdate: existing ? 1 : 0, planned: 1 });
      assert.deepEqual(snapshot(), original, "an admitted preview still writes no source bytes");
      const applied = (await run(false)).result.result;
      assert.deepEqual(applied, { imported: existing ? 0 : 1, updated: existing ? 1 : 0, skipped: 0, project: "acme/5", planned: 1 });
      const { items } = await listAllComplete({ includeBody: true }, { pmRoot, noExtensions: true });
      assert.equal(items.length, 1);
      assert.equal(items[0]!.status, "closed");
      assert.ok(items[0]!.tags?.includes(tag));
      assert.equal(items[0]!.title, "Board content");
      const after = snapshot();
      assert.deepEqual((await run(true)).result.result, { dryRun: true, project: "acme/5", wouldImport: 0, wouldUpdate: 0, planned: 1 });
      assert.deepEqual((await run(false)).result.result, { imported: 0, updated: 0, skipped: 0, project: "acme/5", planned: 1 });
      assert.deepEqual(snapshot(), after, "a repeat retains item and history bytes");
    }));
  });
}
