import { workflowCorpus } from "./support/corpus.ts";
import { loadScopeFixtureOutputs, scopeFixtureEnvironment, workflowChangelogProbe } from "./helpers/workflow-changelog-probe.ts";
import { testTime } from "./support/time.ts";
// Gated import pipeline: plan completeness + provenance idempotency verified
// BEFORE any mutation, the fail-closed tracker privacy gate AFTER it, and the
// full workflow sequence replayed on a REAL Git repository with a bare remote —
// the adversarial cases prove a malicious issue body, comment, email, or host
// path fails the gated import step so nothing is ever committed or pushed to
// the remote. The positive case proves the whole sequence: plan → gated import
// → caller changelog → privacy gate → caller policy → strict health → commit/push → CI dispatch
// → a second gated run that is a no-op for item
// identity via the provenance tag.
//
// Malicious fixtures are syntactically valid but FAKE and assembled from parts
// at run time, so no tracked blob holds a complete credential or host path.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { init, comments, create, deleteItem, get, getItemPath, mutateItem, readSettings, normalizeItemId, readLocatedItem, serializeItemDocument, WorkspaceTransactionInterruptedError } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness, type ExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";

import extension, {
  CommandError,
  deriveAtomicItemId,
  importGithubAtomic,
  listRetainedGithubImportPlans,
  scanGithubImportPreflight,
  parseImportOptions,
  runCommandTrackerGate,
  runImport,
  verifyImportPlanCompleteness,
  verifyImportIdempotency,
  verifyImportedProvenance,
  type GhComment,
  type GhIssue,
  type ImportGateReceipt,
  composeBody,
  type PmItem,
  type PreparedGithubImport,
} from "../index.ts";
import { createImportMirror } from "./helpers/import-mirror.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { jsonResponse, withMockGithub, type MockGithubHandler } from "./helpers/mock-github-server.ts";

const MANIFEST_CAPABILITIES = ["commands", "importers", "schema", "hooks", "preflight", "search"] as const;
const harnessPromise: Promise<ExtensionTestHarness> =
  createExtensionTestHarness(extension, { capabilities: [...MANIFEST_CAPABILITIES] });

// Match npm and CI even when this file is invoked directly beside a newer global host.
const sdkPackage = fileURLToPath(import.meta.resolve("@unbrained/pm-cli/package.json"));
const PM_BIN = path.resolve(path.dirname(sdkPackage), "../../.bin", process.platform === "win32" ? "pm.cmd" : "pm");
// Real scratch trackers must not inherit unrelated globally installed extensions.
const fixtureGlobalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-gate-global-"));
test.after(() => fs.rmSync(fixtureGlobalRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const PM_SPAWN_OPTS = { encoding: "utf-8" as const, shell: process.platform === "win32",
  env: { ...process.env, PM_GLOBAL_PATH: fixtureGlobalRoot, PM_TELEMETRY_INLINE_FLUSH: "1" } };
const SYNC_BRANCH = "automation/pm-github-sync";

// --- Fake-but-well-formed malicious fixtures, assembled from parts.
const GH_TOKEN = "ghp_" + "A".repeat(36);
const PERSONAL_EMAIL = "alice.person@example.dev";
const HOME_PATH = "/" + "home" + "/alice/report.txt";
const HIGH_ENTROPY_SECRET = "Zj9kP2mQ7xW4" + "nB8vC5tR1sD";

/**
 * Build one GitHub issue REST payload for the mock server.
 *
 * @param number - The issue number.
 * @param title - The issue title.
 * @param body - The issue body (may carry a malicious fixture).
 * @returns A REST-shaped issue object.
 */
function issue(number: number, title: string, body: string | null): GhIssue {
  return {
    number,
    title,
    body,
    state: "open",
    labels: [],
    assignee: null,
    milestone: null,
    user: { login: "octocat" },
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-02T00:00:00Z",
    html_url: `https://github.com/acme/widgets/issues/${number}`,
    comments: body === null ? 0 : 1,
  };
}

/**
 * Build one plan entry for the pure verification functions.
 *
 * Only the fields the verifiers read (issue number, tags, match) vary; the rest
 * are the same inert defaults every prepared entry carries.
 *
 * @param issueNumber - The issue the entry plans.
 * @param tags - The provenance/label tags the entry would write.
 * @param match - The existing item it would update, when linked.
 * @returns A prepared plan entry.
 */
function planEntry(issueNumber: number, tags: string[], match?: PmItem): PreparedGithubImport {
  return {
    issueNumber,
    title: `Title ${issueNumber}`,
    itemType: "Issue",
    status: "open",
    description: "d",
    body: "b",
    tags,
    comments: [],
    syncAnnotations: false,
    match,
  };
}

test("recovered journals cannot substitute for a complete persisted provenance corpus", () => {
  const prepared = [planEntry(1, ["gh:acme/widgets#1"])];
  assert.throws(() => verifyImportedProvenance([], prepared, "acme/widgets"), CommandError);
  assert.equal(verifyImportedProvenance([{ id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }], prepared, "acme/widgets"), 1);
  assert.throws(() => verifyImportedProvenance([
    { id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }, { id: "item-b", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] },
  ], prepared, "acme/widgets"), { code: "github_import_owner_conflict" });
});

test("gated comment imports scan persisted values without importing REST user metadata", async () => {
  const { root, base } = initSyncRepo();
  try {
    const comment = { id: 101, body: "Public comment", created_at: "2026-10-02T00:00:00Z",
      user: { login: "octocat", events_url: "https://api.github.com/users/octocat/events{/privacy}" } };
    await withMockGithub(githubHandler([issue(1, "Public issue", "Public body")], new Map([[1, [comment]]])), async () => {
      const result = await runGatedImport(root, { atomic: true, gate: true, "with-comments": true, "comments-mode": "both" });
      assert.equal(result.imported, 1);
      assert.equal((result.gate as ImportGateReceipt).verdict, "pass");
      const tracker = path.join(root, ".agents/pm");
      const item = fs.readdirSync(path.join(tracker, "issues")).find(file => file.endsWith(".toon"));
      assert.ok(item);
      const text = fs.readFileSync(path.join(tracker, "issues", item), "utf8");
      assert.ok(text.includes("Public comment"));
      assert.ok(!text.includes("events_url"));
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a real completed SDK journal with reset tracker files imports them again", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    await withMockGithub(githubHandler([issue(1, "Synthetic issue", "Public body")]), async () => {
      const first = await runGatedImport(root, { atomic: true, gate: true });
      assert.equal(git(["add", ".agents/pm"]).status, 0);
      assert.equal(git(["reset", "--hard", "HEAD"]).status, 0);
      const retried = await runGatedImport(root, { atomic: true, gate: true });
      assert.equal(retried.imported, 1);
      assert.equal(retried.recovered, false);
      assert.notEqual(retried.transactionId, first.transactionId);
      assert.equal((await runGatedImport(root, { atomic: true, gate: true })).unchanged, true);
      assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

/**
 * Build the mock GitHub handler serving one issues page plus per-issue comments.
 *
 * Comments are served for every issue so the `--with-comments` paths can embed
 * adversarial comment fixtures exactly as the real REST API would deliver them.
 *
 * @param issues - The issues the "repository" holds.
 * @param commentsByNumber - Comment fixtures keyed by issue number.
 * @returns The request handler.
 */
function githubHandler(
  issues: readonly GhIssue[],
  commentsByNumber: ReadonlyMap<number, readonly GhComment[]> = new Map(),
): MockGithubHandler {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/graphql") {
      jsonResponse(res, 200, { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      return;
    }
    if (/\/issues\/\d+\/timeline$/.test(url.pathname)) {
      jsonResponse(res, 200, []);
      return;
    }
    const commentsMatch = /\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (commentsMatch) {
      jsonResponse(res, 200, commentsByNumber.get(Number(commentsMatch[1])) ?? []);
      return;
    }
    jsonResponse(res, 200, issues);
  };
}

/**
 * Create a REAL Git worktree with a pm tracker and a bare remote.
 *
 * The worktree is committed and pushed to the bare remote exactly like a fleet
 * checkout, so the adversarial cases can assert the remote's ref list never
 * gains the sync branch when the gate fails, and the positive case can push a
 * real commit to it.
 *
 * @returns The worktree root, the bare remote path, and a git helper bound to the worktree.
 */
function initSyncRepo(preset?: "strict"): { root: string; bare: string; base: string; git: (args: readonly string[]) => { stdout: string; status: number | null } } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-import-gate-"));
  const bare = path.join(base, "remote.git");
  const root = path.join(base, "work");
  fs.mkdirSync(root, { recursive: true });
  const git = (args: readonly string[]) =>
    spawnSync("git", ["-C", root, ...args], { encoding: "utf-8" });

  assert.strictEqual(spawnSync("git", ["init", "--bare", "-b", "main", bare]).status, 0, "git init --bare failed");
  assert.strictEqual(git(["init", "-b", "main"]).status, 0, "git init failed");
  // Inside a Git work tree the tracker lives at the repository-local path,
  // exactly like a fleet checkout.
  const init = spawnSync(PM_BIN, ["--path", path.join(root, ".agents", "pm"), "init", "test", ...(preset ? ["--preset", preset] : [])], PM_SPAWN_OPTS);
  assert.strictEqual(init.status, 0, `pm init failed: ${init.error?.message ?? init.stderr}`);
  assert.strictEqual(git(["config", "user.name", "Sync Fixture"]).status, 0);
  assert.strictEqual(git(["config", "user.email", "fixture@example.invalid"]).status, 0);
  assert.strictEqual(git(["add", ".agents/pm"]).status, 0);
  // The init also writes the repo-root .gitattributes/.gitignore pair; they
  // join the baseline so the gated dry-run can assert a pristine tree.
  assert.strictEqual(git(["add", ".gitattributes", ".gitignore"]).status, 0);
  assert.strictEqual(git(["commit", "-m", "baseline tracker"]).status, 0, "baseline commit failed");
  assert.strictEqual(git(["remote", "add", "origin", bare]).status, 0);
  assert.strictEqual(git(["push", "-u", "origin", "main"]).status, 0, "baseline push failed");
  return { root, bare, base, git };
}

/** List the refs the bare remote currently holds. */
function remoteRefs(bare: string): string[] {
  const result = spawnSync("git", ["--git-dir", bare, "for-each-ref", "--format=%(refname)"], { encoding: "utf-8" });
  assert.strictEqual(result.status, 0, "for-each-ref failed");
  return result.stdout.trim().split("\n").filter(Boolean);
}

/** Run the registered gated importer through pm's real dispatch engine. */
async function runGatedImport(
  pmRoot: string,
  options: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ext = await harnessPromise;
  const result = await ext.runImporter({
    importer: "github",
    args: ["acme/widgets"],
    options,
    pmRoot,
  });
  assert.strictEqual(result.handled, true);
  return result.result as Record<string, unknown>;
}

test("pm-web 218 public regex and deep GitHub URLs pass gated import in a real tracker", async () => {
  // Read-only REST snapshot; public body/comment text is unchanged. Comment
  // attribution uses a synthetic login instead of retaining provider identities.
  const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures/privacy-match-evidence.json"), "utf8")) as {
    issue: GhIssue; comments: GhComment[];
  };
  for (const atomic of [false, true]) {
    const { root, base } = initSyncRepo();
    try {
      const result = await runImport("unbraind/pm-web", root, parseImportOptions({ gate: true, atomic, "with-comments": true }), {
        resolveToken: () => undefined, fetchIssues: async () => [fixture.issue],
        fetchIssueComments: async () => fixture.comments, fetchIssueTimeline: async () => [],
      });
      assert.equal("imported" in result ? result.imported : undefined, 1);
      const items = fs.readdirSync(path.join(root, ".agents/pm/issues")).filter(file => file.endsWith(".toon")).sort();
      assert.equal(items.length, 1);
      const published = fs.readFileSync(path.join(root, ".agents/pm/issues", items[0]!), "utf8");
      assert.ok(published.includes("private paused = true;/.test(source)"));
      assert.ok(published.includes("round4/revert-proofs.json"));
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

test("gated import replaces a committed stale mirror body with clean source", async () => {
  const { root, base, git } = initSyncRepo();
  const incoming = issue(44, "Updated mirror", "Public replacement");
  const stale = "/" + "tmp/obsolete-fixture";
  try {
    const { item } = await createImportMirror({ title: "Previous mirror", type: "Issue", tags: "gh:acme/widgets#44",
      body: stale, expectedResult: stale }, { pmRoot: path.join(root, ".agents/pm") });
    assert.equal(git(["add", ".agents/pm"]).status, 0);
    assert.equal(git(["commit", "-m", "Earlier mirror"]).status, 0);
    const historyFile = path.join(root, ".agents/pm/history", `${item.id}.jsonl`);
    const oldHistory = fs.readFileSync(historyFile, "utf8");
    const options = { atomic: true, gate: true };
    const source = { resolveToken: () => undefined, fetchIssues: async () => [incoming], fetchIssueTimeline: async () => [] };
    const preview = await runImport("acme/widgets", root, parseImportOptions({ ...options, dryRun: true }), source);
    assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
    assert.equal(git(["status", "--porcelain", "--", ".agents/pm"]).stdout, "");
    let stages = 0;
    const applied = await runImport("acme/widgets", root, parseImportOptions(options), {
      ...source, commitAtomic: (tracker, repo, entries) => importGithubAtomic(tracker, repo, entries, {
        gate: true, onPlanStaged: ({ staged }) => {
          const saved = fs.readFileSync(staged, "utf8");
          assert.ok(!saved.includes(stale));
          assert.equal(JSON.parse(saved).entries[0].match.id, item.id);
          stages++;
        },
      }),
    });
    assert.equal(stages, 1);
    assert.equal(Reflect.get(applied, "updated"), 1);
    assert.equal(Reflect.get(applied, "gate").verdict, "pass");
    const stored = await get(item.id, {}, { pmRoot: path.join(root, ".agents/pm") });
    assert.equal(stored.item.body, incoming.body);
    assert.equal(stored.item.expected_result, stale, "local acceptance fields remain locally owned");
    assert.ok(fs.readFileSync(historyFile, "utf8").startsWith(oldHistory));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

for (const atomic of [false, true]) test(`gated import replaces an unstaged mirror body (atomic=${atomic})`, async () => {
  const { root, base, git } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const stale = "/" + "tmp/unstaged-old-body";
  const incoming = issue(44, "Updated mirror", "Public replacement");
  try {
    const { item } = await createImportMirror({ title: "Previous mirror", type: "Issue", tags: "gh:acme/widgets#44",
      body: "Original public body", expectedResult: "Local acceptance" }, { pmRoot });
    const { item: other } = await createImportMirror({ title: "Other mirror", type: "Issue", tags: "gh:acme/widgets#45",
      body: "Other public body" }, { pmRoot });
    const relative = `.agents/pm/issues/${item.id}.toon`;
    const otherFile = path.join(pmRoot, "issues", `${other.id}.toon`);
    const otherOriginal = fs.readFileSync(otherFile, "utf8");
    const file = path.join(root, relative);
    const original = fs.readFileSync(file, "utf8");
    assert.equal(git(["add", ".agents/pm"]).status, 0);
    assert.equal(git(["commit", "-m", "Original mirror"]).status, 0);
    const dirty = original.replace("Original public body", stale);
    assert.notEqual(dirty, original);
    fs.writeFileSync(file, dirty);
    const source = { resolveToken: () => undefined, fetchIssues: async () => [incoming], fetchIssueTimeline: async () => [] };
    const options = { atomic, gate: true };
    const preview = await runImport("acme/widgets", root, parseImportOptions({ ...options, dryRun: true }), source);
    assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
    assert.equal(fs.readFileSync(file, "utf8"), dirty);

    const blocked = async (field: string, id = item.id) => {
      const bytes = fs.readFileSync(file, "utf8");
      await assert.rejects(() => runImport("acme/widgets", root, parseImportOptions(options), source), (error: unknown) => {
        assert.ok(error instanceof CommandError);
        const report = JSON.parse(error.message) as { findings: { field: string; item_id: string }[] };
        assert.ok(report.findings.some(finding => finding.field === field && finding.item_id === id));
        return true;
      });
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    };
    fs.writeFileSync(file, dirty.replace("Local acceptance", stale));
    await blocked("expected_result");
    fs.writeFileSync(file, dirty);
    assert.equal(git(["add", relative]).status, 0);
    await blocked("body");
    assert.equal(git(["reset", "HEAD", "--", relative]).status, 0);
    fs.writeFileSync(otherFile, otherOriginal.replace("Other public body", stale));
    await blocked("body", other.id);
    fs.writeFileSync(otherFile, otherOriginal);

    const applied = await runImport("acme/widgets", root, parseImportOptions(options), source);
    assert.equal(Reflect.get(applied, "updated"), 1);
    assert.equal(Reflect.get(applied, "gate").verdict, "pass");
    assert.equal((await get(item.id, {}, { pmRoot })).item.body, incoming.body);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("gated import replaces the old body of an untracked Markdown mirror", async () => {
  const { root, base } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const stale = "/" + "tmp/untracked-legacy-body";
  const incoming = issue(44, "Updated mirror", "Public replacement");
  try {
    const { item } = await createImportMirror({ title: "Previous mirror", type: "Task", tags: "gh:acme/widgets#44",
      body: "Old text", expectedResult: "Local acceptance" }, { pmRoot });
    const toon = path.join(pmRoot, "tasks", `${item.id}.toon`);
    const markdown = path.join(pmRoot, "tasks", `${item.id}.md`);
    await storeLegacyMarkdownTask(item.id, toon, markdown);
    const original = fs.readFileSync(markdown, "utf8");
    const dirty = original.replace(/^\{/m, "{ ").replace("Old text", `Old text\n${stale}`);
    const options = parseImportOptions({ gate: true, atomic: true, type: "Task" });
    const source = { resolveToken: () => undefined, fetchIssues: async () => [incoming], fetchIssueTimeline: async () => [] };
    fs.writeFileSync(markdown, dirty);
    const result = await runImport("acme/widgets", root, options, source);
    assert.equal(Reflect.get(result, "updated"), 1);
    assert.equal(Reflect.get(result, "gate").verdict, "pass");
    const { item: stored } = await get(item.id, {}, { pmRoot });
    assert.equal(stored.body, incoming.body);
    assert.equal(stored.expected_result, "Local acceptance");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

for (const mode of ["prepared", "prepared with public body", "step_applied", "committed"] as const) {
  test(`gated stale-body recovery checks pending body updates (${mode})`, async () => {
    const interruption = mode === "prepared with public body" ? "prepared" : mode;
    const linkDeps = interruption === "committed";
    const { root, base, git } = initSyncRepo();
    const pmRoot = path.join(root, ".agents/pm");
    const stale = "/" + "tmp/recovery-old-body";
    const originalBody = "Original public body";
    const incoming = issue(44, "Updated mirror", "Public replacement");
    try {
      const { item } = await createImportMirror({ title: "Previous mirror", type: "Issue", tags: "gh:acme/widgets#44",
        body: originalBody }, { pmRoot });
      const relative = `.agents/pm/issues/${item.id}.toon`;
      const file = path.join(root, relative);
      assert.equal(git(["add", ".agents/pm"]).status, 0);
      assert.equal(git(["commit", "-m", "Original mirror"]).status, 0);
      if (mode === "prepared") fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(originalBody, stale));
      const source = { resolveToken: () => undefined, fetchIssues: async () => [incoming, issue(45, "New mirror", "Public body")], fetchIssueTimeline: async () => [] };
      const options = parseImportOptions({ gate: true, atomic: true, "link-deps": linkDeps });
      await assert.rejects(() => runImport("acme/widgets", root, options, { ...source,
        commitAtomic: (tracker, repo, entries) => importGithubAtomic(tracker, repo, entries, { gate: true, requireGitGate: true, linkDeps,
          onTransition: ({ transition, stepId }) => {
            if (transition === interruption && (!stepId || /^\d+-update-/.test(stepId))) {
              throw new WorkspaceTransactionInterruptedError("fixture stops at the selected transition");
            }
          },
        }),
      }), interruption === "committed" ? /has a committed journal/ : /was interrupted/);
      const plans = path.join(pmRoot, "transactions", "pm-github");
      const saved = fs.readdirSync(plans);
      assert.equal(saved.length, 1);
      const journal = path.join(pmRoot, "transactions", "sdk", saved[0]!);
      const checkpoint = fs.readFileSync(journal);
      if (interruption === "step_applied" || interruption === "committed") {
        const updated = fs.readFileSync(file, "utf8");
        assert.ok(updated.includes(incoming.body!));
        const retained = updated.replace(incoming.body!, stale);
        fs.writeFileSync(file, retained);
        await assert.rejects(() => runImport("acme/widgets", root, options, source), /FAIL before write/);
        assert.equal(fs.readFileSync(file, "utf8"), retained);
        assert.deepEqual(fs.readdirSync(plans), saved);
        assert.deepEqual(fs.readFileSync(journal), checkpoint, "the failed gate must not advance native recovery");
      } else {
        if (mode === "prepared") {
          assert.equal(git(["add", "--", relative]).status, 0);
          await assert.rejects(() => runImport("acme/widgets", root, options, source), /FAIL before write/);
          assert.deepEqual(fs.readdirSync(plans), saved);
          assert.deepEqual(fs.readFileSync(journal), checkpoint, "a staged leak must leave the retry position unchanged");
          assert.equal(git(["reset", "HEAD", "--", relative]).status, 0);
        }
        const recovered = await runImport("acme/widgets", root, options, source);
        assert.equal(Reflect.get(recovered, "replayedOriginalPlan"), true);
        assert.equal((await get(item.id, {}, { pmRoot })).item.body, incoming.body);
        assert.deepEqual(fs.readdirSync(plans), []);
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

test("gated recovery translates a foreign tombstone refusal from the SDK preview", async () => {
  const { root, base } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const repo = "acme/widgets";
  try {
    const incoming = issue(46, "Pending mirror", "Public body");
    const options = parseImportOptions({ gate: true, atomic: true });
    await withMockGithub(githubHandler([incoming]), async server => {
      await assert.rejects(() => runImport(repo, root, options, {
        commitAtomic: (tracker, repository, entries) => importGithubAtomic(tracker, repository, entries, {
          onTransition: ({ transition }) => {
            if (transition === "prepared") throw new WorkspaceTransactionInterruptedError("Stop before the create");
          },
        }),
      }), /was interrupted/);
      const [record] = await listRetainedGithubImportPlans(pmRoot);
      const [number, id] = record!.itemIds![0]!;
      assert.equal(number, incoming.number);
      await create({ id, type: "Issue", title: "Native item", author: "fixture" }, { pmRoot });
      await deleteItem(id, { force: true, author: "fixture" }, { pmRoot });
      const unrelated = (await create({ type: "Task", title: "Local work", body: "Public body" }, { pmRoot })).item;
      const unrelatedPath = getItemPath(pmRoot, unrelated.type, unrelated.id);
      fs.writeFileSync(unrelatedPath, fs.readFileSync(unrelatedPath, "utf8").replace("Public body", "/" + "tmp/dirty-gate-fixture"));
      assert.notEqual(runCommandTrackerGate({ pmRoot }).verdict, "pass", "recovery must enter the SDK preview");

      /** Compare durable tracker bytes, including both transaction files, and ignore derived caches. */
      const snapshot = () => fs.readdirSync(pmRoot, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => path.relative(pmRoot, path.join(entry.parentPath, entry.name)))
        .filter(file => !["runtime", "locks", "search"].includes(file.split(path.sep)[0]!))
        .sort()
        .map(file => [file, fs.readFileSync(path.join(pmRoot, file))]);
      const before = snapshot();
      const requests = server.requests.length;
      let guidance: string | undefined;
      await assert.rejects(() => runImport(repo, root, options), (error: Error) => {
        assert.equal(Reflect.get(error, "code"), "github_import_plan_drift");
        assert.match(error.message, /reconcile the reserved identity/);
        assert.doesNotMatch(error.message, /pm restore/);
        guidance = error.message;
        return true;
      });
      assert.deepEqual(snapshot(), before, "preview refusal must preserve the plan, journal and tracker");

      const journalPath = path.join(pmRoot, "transactions", "sdk", `${record!.transactionId}.json`);
      const originalJournal = fs.readFileSync(journalPath);
      const journal = JSON.parse(originalJournal.toString()) as { stepIds: string[] };
      journal.stepIds[0] += "-different";
      fs.writeFileSync(journalPath, JSON.stringify(journal));
      const mismatched = snapshot();
      await assert.rejects(() => runImport(repo, root, options), (error: Error) => {
        assert.equal(Reflect.get(error, "code"), "github_import_plan_drift");
        assert.match(error.message, /Keep both files, restore the one that changed, then retry/);
        assert.doesNotMatch(error.message, /pm restore/);
        return true;
      });
      assert.deepEqual(snapshot(), mismatched);

      // A journal the SDK refuses is not a plan conflict: its own error must reach the caller.
      fs.writeFileSync(journalPath, JSON.stringify({ ...JSON.parse(originalJournal.toString()), schemaVersion: 999 }));
      const refused = snapshot();
      await assert.rejects(() => runImport(repo, root, options), { code: "transaction_journal_invalid" });
      assert.deepEqual(snapshot(), refused);
      fs.writeFileSync(journalPath, originalJournal);

      // A preview refusal about the tracker itself is no plan conflict either, so it keeps its own code.
      const link = path.join(path.dirname(unrelatedPath), "linked.toon");
      fs.symlinkSync(unrelatedPath, link);
      const linked = snapshot();
      await assert.rejects(() => runImport(repo, root, options), { code: "transaction_preview_non_regular_file" });
      assert.deepEqual(snapshot(), linked);
      fs.rmSync(link);

      await assert.rejects(() => runImport(repo, root, parseImportOptions({ atomic: true })), {
        code: "github_import_plan_drift", message: guidance,
      });
      fs.rmSync(journalPath);
      const withoutJournal = snapshot();
      await assert.rejects(() => runImport(repo, root, options), { code: "github_import_plan_drift", message: guidance });
      assert.deepEqual(snapshot(), withoutJournal, "a disposable preview must not create a source journal");
      assert.equal(server.requests.length, requests, "recovery must refuse before fetching");
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("gated import refuses the unsafe replacement body before writing", async () => {
  const { root, base, git } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const stale = "/" + "tmp/unstaged-old-body";
  const incoming = issue(44, "Updated mirror", "/" + "tmp/unsafe-replacement");
  try {
    const { item } = await createImportMirror({ title: "Previous mirror", type: "Issue", tags: "gh:acme/widgets#44",
      body: "Original public body" }, { pmRoot });
    assert.equal(git(["add", ".agents/pm"]).status, 0);
    assert.equal(git(["commit", "-m", "Original mirror"]).status, 0);
    const file = path.join(pmRoot, "issues", `${item.id}.toon`);
    const dirty = fs.readFileSync(file, "utf8").replace("Original public body", stale);
    fs.writeFileSync(file, dirty);
    const source = { resolveToken: () => undefined, fetchIssues: async () => [incoming], fetchIssueTimeline: async () => [] };
    const expectedHash = createHash("sha256").update(incoming.body!).digest("hex");
    await assert.rejects(() => runImport("acme/widgets", root, parseImportOptions({ gate: true }), source), (error: unknown) => {
      assert.ok(error instanceof CommandError);
      const report = JSON.parse(error.message) as { findings: { field: string; item_id: string; hash: string }[] };
      assert.deepEqual(report.findings.map(({ field, item_id, hash }) => ({ field, item_id, hash })),
        [{ field: "body", item_id: item.id, hash: expectedHash }]);
      return true;
    });
    assert.equal(fs.readFileSync(file, "utf8"), dirty);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

for (const atomic of [false, true]) test(`dependency snapshot failure leaves gated content import intact (atomic=${atomic})`, async () => {
  const { root, base } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const repo = "acme/widgets";
  const issues = [issue(44, "Current source", "Depends on #45"), issue(45, "Peer", "Clean peer")];
  const options = { atomic, gate: true, linkDeps: true };
  const failure = "fixture dependency snapshot unavailable";
  let reads = 0;
  try {
    const dependencies = { resolveToken: () => undefined, fetchIssues: async () => issues, fetchIssueTimeline: async () => [],
      listItemMetadata: async () => { reads++; throw Object.assign(new Error(failure), { code: "EIO" }); },
      applyDependencyLink: () => { assert.fail("no edge write may follow failed relocation preflight"); } };
    const result = await runImport(repo, root, parseImportOptions(options), dependencies);
    assert.equal(reads, 1);
    assert.equal(Reflect.get(result, "imported"), 2);
    assert.equal(Reflect.get(result, "linkedDependencies"), 0);
    assert.deepEqual(Reflect.get(result, "dependencyLinkFailures"), [`dependency linking skipped: ${failure}`]);
    assert.equal(Reflect.get(result, "gate").verdict, "pass");
    const { id_prefix: prefix } = await readSettings(pmRoot);
    const { item } = await get(deriveAtomicItemId(repo, 44, prefix, normalizeItemId), {}, { pmRoot });
    assert.equal(item.body, issues[0]!.body);
    assert.ok(!item.dependencies?.length);
    const preview = await runImport(repo, root, parseImportOptions({ ...options, dryRun: true }), dependencies);
    assert.equal(Reflect.get(preview, "wouldUpdate"), 0);
    assert.deepEqual(Reflect.get(preview, "dependencyLinkFailures"), [`dependency linking skipped: ${failure}`]);
    assert.equal(reads, 2);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("atomic type moves scan the full new file in preview and apply", async () => {
  for (const field of ["expected_result", "local_review_note", undefined]) {
    const { root, base, git } = initSyncRepo();
    const pmRoot = path.join(root, ".agents/pm");
    const stale = "/" + "tmp/stale-mirror";
    const source = issue(44, "Current source", "Clean body");
    try {
      const { item } = await createImportMirror({ title: "Original Task", type: "Task", tags: "gh:acme/widgets#44",
        body: stale, expectedResult: "Local acceptance" }, { pmRoot });
      if (field) await mutateItem({ pmRoot, id: item.id, settings: await readSettings(pmRoot), author: "fixture", op: "update",
        mutate: document => {
          Object.assign(document.metadata, { [field]: stale });
          return { changedFields: [field] };
        } });
      assert.equal(git(["add", ".agents/pm"]).status, 0);
      assert.equal(git(["commit", "-m", "Earlier Task mirror"]).status, 0);
      const oldFile = path.join(pmRoot, "tasks", `${item.id}.toon`);
      const newFile = path.join(pmRoot, "issues", `${item.id}.toon`);
      const history = path.join(pmRoot, "history", `${item.id}.jsonl`);
      const before = [fs.readFileSync(oldFile, "utf8"), fs.readFileSync(history, "utf8")];
      if (!field) {
        for (const dryRun of [false, true]) {
          await assert.rejects(() => runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic: true, dryRun, type: "UnregisteredFixtureType" }),
            { fetchIssues: async () => [source], resolveToken: () => undefined }), /destination type.*not registered/);
          assert.deepEqual([fs.readFileSync(oldFile, "utf8"), fs.readFileSync(history, "utf8")], before);
          assert.equal(fs.existsSync(path.join(pmRoot, "transactions/pm-github")), false);
        }
        const savedHistory = path.join(base, "saved-history");
        fs.renameSync(history, savedHistory);
        try {
          const preview = await runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic: true, dryRun: true, type: "issue" }),
            { fetchIssues: async () => [source], resolveToken: () => undefined });
          assert.equal(Reflect.get(preview, "wouldUpdate"), 1);
          assert.equal(fs.existsSync(history), false);
        } finally { fs.renameSync(savedHistory, history); }
      }
      for (const dryRun of [true, false]) {
        const invoke = () => runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic: true, dryRun, type: "issue" }),
          { fetchIssues: async () => [source], resolveToken: () => undefined });
        if (field) await assert.rejects(invoke, (error: unknown) => {
          assert.ok(error instanceof CommandError);
          const findings = JSON.parse(error.message).findings as { item_id: string; field: string }[];
          assert.ok(findings.some(hit => hit.item_id === item.id && hit.field === field));
          assert.ok(!findings.some(hit => hit.field === "body"));
          assert.ok(!error.message.includes(stale));
          return true;
        }); else await invoke();
        if (dryRun || field) {
          assert.deepEqual([fs.readFileSync(oldFile, "utf8"), fs.readFileSync(history, "utf8")], before);
          assert.equal(fs.existsSync(newFile), false);
          assert.equal(fs.existsSync(path.join(pmRoot, "transactions/pm-github")), false);
        }
      }
      if (!field) {
        const stored = (await get(item.id, {}, { pmRoot })).item;
        assert.equal(stored.type, "Issue");
        assert.equal(stored.body, source.body);
        assert.equal(stored.expected_result, "Local acceptance");
        assert.equal(fs.existsSync(oldFile), false);
        assert.equal(fs.existsSync(newFile), true);
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

/** Convert an existing task fixture to the released native Markdown representation. */
async function storeLegacyMarkdownTask(id: string, toon: string, markdown: string): Promise<void> {
  const { document } = await readLocatedItem({ id, type: "Task", itemPath: toon, item_format: "toon" });
  fs.writeFileSync(markdown, serializeItemDocument(document, { format: "json_markdown" }));
  fs.unlinkSync(toon);
}

for (const atomic of [true, false]) for (const dryRun of [true, false]) test(`format moves scan retained fields in a committed Markdown mirror (atomic=${atomic}, dryRun=${dryRun})`, async () => {
  for (const field of ["expected_result", "local_review_note", undefined]) {
    const { root, base, git } = initSyncRepo();
    const pmRoot = path.join(root, ".agents/pm");
    const stale = "/" + "tmp/format-move-fixture";
    const source = issue(44, "Current source", "Clean body");
    try {
      const { item } = await createImportMirror({ title: "Existing mirror", type: "Task", tags: "gh:acme/widgets#44",
        body: stale, expectedResult: "Local acceptance" }, { pmRoot });
      if (field) await mutateItem({ pmRoot, id: item.id, settings: await readSettings(pmRoot), author: "fixture", op: "update",
        mutate: document => {
          Object.assign(document.metadata, { [field]: stale });
          return { changedFields: [field] };
        } });
      const newFile = path.join(pmRoot, "tasks", `${item.id}.toon`);
      const oldFile = path.join(pmRoot, "tasks", `${item.id}.md`);
      const history = path.join(pmRoot, "history", `${item.id}.jsonl`);
      await storeLegacyMarkdownTask(item.id, newFile, oldFile);
      assert.equal(git(["add", ".agents/pm"]).status, 0);
      assert.equal(git(["commit", "-m", "Earlier Markdown mirror"]).status, 0);
      const before = [fs.readFileSync(oldFile, "utf8"), fs.readFileSync(history, "utf8")];
      const invoke = () => runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic, dryRun, type: "Task" }),
        { fetchIssues: async () => [source], resolveToken: () => undefined });
      if (field) await assert.rejects(invoke, (error: unknown) => {
        assert.ok(error instanceof CommandError);
        assert.equal(Reflect.get(error, "code"), "github_import_preflight_failed");
        const findings = JSON.parse(error.message).findings as { item_id: string; field: string }[];
        assert.ok(findings.some(hit => hit.item_id === item.id && hit.field === field));
        assert.ok(!findings.some(hit => hit.field === "body"));
        assert.ok(!error.message.includes(stale));
        return true;
      }); else await invoke();
      if (dryRun || field) {
        assert.deepEqual([fs.readFileSync(oldFile, "utf8"), fs.readFileSync(history, "utf8")], before);
        assert.equal(fs.existsSync(newFile), false);
        assert.equal(fs.existsSync(path.join(pmRoot, "transactions/pm-github")), false);
      }
      if (!field && !dryRun) {
        assert.equal(fs.existsSync(oldFile), false);
        assert.equal(fs.existsSync(newFile), true);
        const stored = (await get(item.id, {}, { pmRoot })).item;
        assert.equal(stored.body, source.body);
        assert.equal(stored.expected_result, "Local acceptance");
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

for (const sideData of ["annotations", "dependencies"] as const) test(`format preflight checks ${sideData} on an unchanged Markdown mirror`, async () => {
  const { root, base, git } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const repo = "acme/widgets";
  const issues = [issue(44, "Current source", "Depends on #45"), issue(45, "Peer", "Clean peer")];
  const note = { id: 8, body: "Public annotation", user: { login: "octocat" }, created_at: issues[0]!.created_at };
  const fetchIssues = async () => issues;
  try {
    await runImport(repo, root, parseImportOptions({ atomic: true, type: "Task" }), { fetchIssues, resolveToken: () => undefined });
    const settings = await readSettings(pmRoot);
    const id = deriveAtomicItemId(repo, 44, settings.id_prefix, normalizeItemId);
    await mutateItem({ pmRoot, id, settings, author: "fixture", op: "update", mutate: document => {
      document.metadata.expected_result = "/" + "tmp/retained-on-side-write";
      return { changedFields: ["expected_result"] };
    } });
    const toon = path.join(pmRoot, "tasks", `${id}.toon`);
    const markdown = path.join(pmRoot, "tasks", `${id}.md`);
    const history = path.join(pmRoot, "history", `${id}.jsonl`);
    await storeLegacyMarkdownTask(id, toon, markdown);
    assert.equal(git(["add", ".agents/pm"]).status, 0);
    assert.equal(git(["commit", "-m", "Unchanged Markdown mirror"]).status, 0);
    const before = [fs.readFileSync(markdown, "utf8"), fs.readFileSync(history, "utf8")];
    const control = await runImport(repo, root, parseImportOptions({ gate: true, atomic: true, dryRun: true, type: "Task" }),
      { fetchIssues, resolveToken: () => undefined });
    assert.equal(Reflect.get(control, "wouldUpdate"), 0);
    for (const dryRun of [true, false]) {
      await assert.rejects(() => runImport(repo, root, parseImportOptions({ gate: true, atomic: true, dryRun, type: "Task",
        ...(sideData === "annotations" ? { commentsMode: "annotations" } : { linkDeps: true }) }),
        { fetchIssues, resolveToken: () => undefined, fetchIssueComments: async source => source.number === 44 ? [note] : [] }),
      { code: "github_import_preflight_failed" });
      assert.deepEqual([fs.readFileSync(markdown, "utf8"), fs.readFileSync(history, "utf8")], before);
      assert.equal(fs.existsSync(toon), false);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

for (const atomic of [true, false]) test(`live annotation relocation preflights a lost marker (atomic=${atomic})`, async t => {
  const { root, base } = initSyncRepo();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pmRoot = path.join(root, ".agents/pm");
  const source = issue(44, "Current source", "Clean body");
  const note = { id: 8, body: "Public annotation", user: { login: "octocat" }, created_at: source.created_at };
  const options = parseImportOptions({ atomic, type: "Task", commentsMode: "annotations" });
  const dependencies = { fetchIssues: async () => [source], resolveToken: () => undefined, fetchIssueComments: async () => [note] };
  await runImport("acme/widgets", root, options, dependencies);
  const id = deriveAtomicItemId("acme/widgets", 44, (await readSettings(pmRoot)).id_prefix, normalizeItemId);
  const toon = path.join(pmRoot, "tasks", `${id}.toon`);
  const markdown = path.join(pmRoot, "tasks", `${id}.md`);
  const history = path.join(pmRoot, "history", `${id}.jsonl`);
  const marker = "<!-- pm-github:comment:8 -->";
  await mutateItem({ pmRoot, id, settings: await readSettings(pmRoot), author: "fixture", op: "update", mutate: document => {
    document.metadata.expected_result = "/" + "tmp/retained-on-annotation-recheck";
    return { changedFields: ["expected_result"] };
  } });
  await storeLegacyMarkdownTask(id, toon, markdown);

  const repeated = await runImport("acme/widgets", root, options, dependencies);
  assert.equal(Reflect.get(repeated, "commentWriteFailures"), undefined);
  assert.equal(fs.existsSync(toon), false);
  const before = fs.readFileSync(history, "utf8");
  let afterDeletion = "";
  await assert.rejects(() => runImport("acme/widgets", root, options, { ...dependencies, afterAnnotationPlan: async () => {
    const { document } = await readLocatedItem({ id, type: "Task", itemPath: markdown, item_format: "json_markdown" });
    const stored = await comments(id, {}, { pmRoot });
    assert.ok(stored.comments.some(entry => entry.text.endsWith(marker)));
    delete document.metadata.comments;
    afterDeletion = serializeItemDocument(document, { format: "json_markdown" });
    fs.writeFileSync(markdown, afterDeletion);
  } }), { code: "github_import_preflight_failed", message: /item relocation/ });
  assert.equal(fs.readFileSync(markdown, "utf8"), afterDeletion);
  assert.equal(fs.readFileSync(history, "utf8"), before);
  assert.equal(fs.existsSync(toon), false);
});

const annotationReadFailures = [["transient", true], ["transient", false], ["persistent", true], ["policy", true]] as const;
for (const [failure, atomic] of annotationReadFailures) test(`annotation preflight handles a ${failure} read on a clean Markdown mirror (atomic=${atomic})`, async t => {
  const { root, base, git } = initSyncRepo();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pmRoot = path.join(root, ".agents/pm");
  const repo = "acme/widgets";
  const source = issue(44, "Current source", "Clean body");
  const existing = { id: 8, body: "Existing annotation", user: { login: "octocat" }, created_at: source.created_at };
  const incoming = { ...existing, id: 9, body: "New annotation" };
  const options = { atomic: true, type: "Task", commentsMode: "annotations" };
  const dependencies = { fetchIssues: async () => [source], resolveToken: () => undefined };
  await runImport(repo, root, parseImportOptions(options), { ...dependencies, fetchIssueComments: async () => [existing] });
  const id = deriveAtomicItemId(repo, 44, (await readSettings(pmRoot)).id_prefix, normalizeItemId);
  const toon = path.join(pmRoot, "tasks", `${id}.toon`);
  const markdown = path.join(pmRoot, "tasks", `${id}.md`);
  const history = path.join(pmRoot, "history", `${id}.jsonl`);
  await storeLegacyMarkdownTask(id, toon, markdown);
  assert.equal(git(["add", ".agents/pm"]).status, 0);
  assert.equal(git(["commit", "-m", "Clean legacy annotation mirror"]).status, 0);
  const before = [fs.readFileSync(markdown, "utf8"), fs.readFileSync(history, "utf8")];
  const readFile = fs.promises.readFile;
  let failures = 0;
  t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof readFile>) => {
    // Fail only the annotation marker read, not the item inventory or relocation scan.
    if (args[0] === markdown && (failures === 0 || failure === "persistent") && new Error().stack?.includes("readStoredComments")) {
      failures++;
      throw Object.assign(new Error("Fixture annotation read refused"), { code: failure === "policy" ? "workflow_policy_refused" : "EIO" });
    }
    return Reflect.apply(readFile, fs.promises, args);
  });
  const apply = () => runImport(repo, root, parseImportOptions({ ...options, atomic, gate: true }),
    { ...dependencies, fetchIssueComments: async () => [existing, incoming] });
  if (failure === "transient") {
    const receipt = await apply();
    assert.equal(failures, 1, "the transient read was exercised");
    assert.equal(Reflect.get(receipt, "updated"), 0);
    assert.equal(Reflect.get(receipt, "addedComments"), 1);
    assert.equal(fs.existsSync(markdown), false);
    assert.equal(fs.existsSync(toon), true);
    const stored = await comments(id, {}, { pmRoot });
    assert.deepEqual(stored.comments.map(entry => entry.text.match(/<!-- pm-github:comment:(\d+) -->$/)?.[1]).sort(), ["8", "9"]);
    const events = fs.readFileSync(history, "utf8").slice(before[1]!.length).trim().split("\n");
    assert.deepEqual(events.map(line => JSON.parse(line).op), ["comment_add"]);
    return;
  }
  await assert.rejects(apply, { code: failure === "policy" ? "workflow_policy_refused" : "EIO" });
  assert.equal(failures, failure === "persistent" ? 2 : 1);
  assert.deepEqual([fs.readFileSync(markdown, "utf8"), fs.readFileSync(history, "utf8")], before);
  assert.equal(fs.existsSync(toon), false);
});

test("gated preview discloses the effective type and comment projection across import modes", async () => {
  const { root, base } = initSyncRepo();
  const pmRoot = path.join(root, ".agents/pm");
  const source = issue(44, "Public title", "Public body");
  const note = { id: 8, body: "Public comment", user: { login: "octocat" }, created_at: source.created_at };
  try {
    await createImportMirror({ title: "Previous mirror", type: "Task", tags: "gh:acme/widgets#44" }, { pmRoot });
    const dependencies = { resolveToken: () => undefined, fetchIssues: async () => [source],
      fetchIssueComments: async () => [note], fetchIssueTimeline: async () => [] };
    const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const modes = [
      { destination: "Without comments", embedded: 0, annotations: 0 },
      { destination: "Body only", embedded: 1, annotations: 0 },
      { destination: "Native annotations only", embedded: 0, annotations: 1 },
      { destination: "Body and native annotations", embedded: 1, annotations: 1 },
    ];
    for (const atomic of [false, true]) for (const { destination, embedded, annotations } of modes) {
      const row = readme.split("\n").find(line => line.startsWith(`| ${destination} | `));
      assert.ok(row, `README must provide the complete option set for ${destination}`);
      const tokens = (row.match(/`([^`]+)`/)?.[1] ?? "").split(" ");
      const flags = {
        ...(tokens.includes("--with-comments") ? { "with-comments": true } : {}),
        ...(tokens.includes("--include-comments") ? { "include-comments": true } : {}),
        ...(tokens.includes("--comments-mode") ? { "comments-mode": tokens[tokens.indexOf("--comments-mode") + 1] } : {}),
      };
      const result = await runImport("acme/widgets", root, parseImportOptions({ gate: true, dryRun: true, atomic, type: "issue", ...flags }), dependencies);
      const [projection] = Reflect.get(result, "plan");
      assert.equal(projection.previous_type, "Task");
      assert.equal(projection.type, atomic ? "Issue" : "Task");
      assert.deepEqual(projection.github_comments, { embedded_in_body: embedded, mirrored_as_annotations: annotations });
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("preflight attributes each saved entry, dependency input and mutation across a reordered batch", () => {
  const first = planEntry(44, [], { id: "local-mirror" });
  const second = planEntry(12, []);
  const ids = [[44, "local-mirror"], [12, "planned-create"]];
  const unsafe = "/" + "tmp/fixture";
  const pmRoot = fixtureGlobalRoot;
  for (const [left, right] of [[first, second], [second, first]]) {
    const plan = { entries: [{ ...left, sourceBody: unsafe }, right], itemIds: ids,
      dependencyIssues: [{ number: right.issueNumber, body: unsafe }],
      mutations: [{ op: "update", id: "other-target", options: { description: unsafe } }] };
    const receipt = scanGithubImportPreflight(pmRoot, [first, second], [], plan);
    const findings = receipt.diagnostic?.findings.map(hit => [hit.item_id, hit.field]).sort();
    assert.deepEqual(findings, [
      [left === first ? "local-mirror" : "planned-create", "sourceBody"],
      [right === first ? "local-mirror" : "planned-create", "body"],
      ["other-target", "description"],
    ].sort());
    assert.ok(!JSON.stringify(receipt).includes(unsafe));
  }
});

test("preflight scans unrecognized plan metadata and dependency-only sources", () => {
  const marker = "/" + "tmp/fixture";
  const entry = planEntry(2, []);
  const pmRoot = fixtureGlobalRoot;
  const url = "https://github.com/acme/widgets/issues/70";
  const mutations = [{ op: "update" as const, id: "local-target", options: { body: marker } }];
  for (const payload of [marker, { entries: [null, { opaque: marker }], itemIds: [null, [false, 0], [1, null]],
    extra: { custom: marker }, dependencyIssues: [{ number: 70, html_url: url, body: marker }] }]) {
    const report = scanGithubImportPreflight(pmRoot, [entry], mutations, payload);
    assert.equal(report.verdict, "fail");
    const findings = report.diagnostic!.findings;
    assert.ok(findings.some(hit => hit.item_id === "local-target" && hit.field === "body"));
    if (typeof payload === "string") assert.ok(findings.some(hit => hit.field === "payload"));
    else {
      assert.ok(findings.some(hit => hit.field === "custom"));
      assert.ok(findings.some(hit => hit.field === "opaque"));
      assert.ok(findings.some(hit => hit.item_id === url && hit.field === "body"));
    }
  }
});

test("gated host path refusals identify the imported field and redact match evidence", async () => {
  for (const field of ["title", "body", "comments", "labels"] as const) {
    const { root, base, git } = initSyncRepo();
    const leak = "/" + "home/private-fixture/work/report.txt";
    const input = issue(219, "Public title", "Public body");
    const malicious = { ...input, ...(field === "title" || field === "body" ? { [field]: leak } : {}),
      labels: field === "labels" ? [{ name: leak }] : [] };
    try {
      for (const atomic of [false, true]) {
        await assert.rejects(runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic, "with-comments": true }), {
          resolveToken: () => undefined, fetchIssues: async () => [malicious], fetchIssueTimeline: async () => [],
          fetchIssueComments: async () => [{ id: 1, body: field === "comments" ? leak : "Public comment",
            user: { login: "octocat" }, created_at: input.created_at }],
        }), (error: unknown) => {
          assert.ok(error instanceof CommandError);
          const report = JSON.parse(error.message) as { findings: Array<{ rule: string; item_id: string; field: string; excerpt: string; match_offset: number }> };
          const expectedField = field === "labels" ? "tags" : field === "comments" ? "body" : field;
          const finding = report.findings.find(hit => hit.rule === "absolute-host-path" && hit.field === expectedField);
          assert.ok(finding, error.message);
          assert.equal(finding.item_id, deriveAtomicItemId("acme/widgets", 219, "test-", normalizeItemId));
          assert.ok(report.findings.every(hit => hit.item_id === finding.item_id));
          assert.equal(finding.excerpt, "/h***/…");
          assert.ok(finding.match_offset >= 0);
          assert.ok(!error.message.includes(leak));
          assert.ok(!error.message.includes("private-fixture"));
          return true;
        });
        assert.equal(git(["status", "--porcelain", "--", ".agents/pm"]).stdout.trim(), "");
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

// ---------------------------------------------------------------------------
// Plan verification — completeness and provenance idempotency, fail-closed
// ---------------------------------------------------------------------------

test("parseImportOptions reads the gate flag without changing defaults", () => {
  assert.strictEqual(parseImportOptions({}).gate, false);
  assert.strictEqual(parseImportOptions({ gate: true }).gate, true);
  assert.strictEqual(parseImportOptions({ gate: "1" }).gate, true);
});

test("gated previews refuse and redact unsafe issue titles and labels in both import modes", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-preview-"));
  const root = path.join(directory, "tracker");
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
  const original = console.error;
  const messages: string[] = [];
  console.error = (...values: unknown[]) => { messages.push(values.join(" ")); };
  try {
    for (const atomic of [false, true]) {
      const malicious = { ...issue(1, GH_TOKEN, "Public body"), labels: [{ name: GH_TOKEN }] };
      await assert.rejects(runImport("acme/widgets", root, parseImportOptions({ gate: true, dryRun: true, atomic }), {
        resolveToken: () => undefined, fetchIssues: async () => [malicious],
      }), (error: unknown) => {
        assert.match((error as Error).message, /github-token-classic/);
        assert.ok(!(error as Error).message.includes(GH_TOKEN));
        return true;
      });
    }
    assert.ok(!messages.join("\n").includes(GH_TOKEN));
  } finally {
    console.error = original;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("verifyImportPlanCompleteness passes a reconciling plan and fails every drift", () => {
  const issues = [issue(1, "One", "b1"), issue(2, "Two", "b2"), issue(3, "Blank", "   ")];

  // Reconciling plan: two prepared entries plus one explicit skip.
  const prepared = [planEntry(1, ["gh:acme/widgets#1"]), planEntry(2, ["gh:acme/widgets#2"])];
  const receipts = verifyImportPlanCompleteness(issues, prepared, [3]);
  assert.deepStrictEqual(receipts, { fetched: 3, planned: 2, skipped: 1 });

  // An unaccounted issue (fetch delivered it, the plan lost it).
  assert.throws(
    () => verifyImportPlanCompleteness(issues, prepared, []),
    (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.match(err.message, /import plan is incomplete/);
      assert.match(err.message, /unaccounted \[3\]/);
      return true;
    },
  );

  // An entry planned outside the fetched set.
  assert.throws(
    () =>
      verifyImportPlanCompleteness(
        [issue(1, "One", "b1")],
        [planEntry(7, ["gh:acme/widgets#7"])],
        [],
      ),
    (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.match(err.message, /out-of-plan \[7\]/);
      return true;
    },
  );

  // The same issue planned twice.
  assert.throws(
    () =>
      verifyImportPlanCompleteness(
        [issue(1, "One", "b1")],
        [planEntry(1, ["gh:acme/widgets#1"]), planEntry(1, ["gh:acme/widgets#1"])],
        [],
      ),
    (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.match(err.message, /duplicates 1/);
      return true;
    },
  );
});

test("verifyImportIdempotency fails duplicate provenance, untagged creates, and conflicting targets", () => {
  const existing = [
    { id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] },
    { id: "item-b", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }, // duplicate provenance
  ];
  assert.throws(
    () =>
      verifyImportIdempotency(existing, [planEntry(1, ["gh:acme/widgets#1"])], "acme/widgets"),
    (err: unknown) => {
      assert.equal((err as { code: string }).code, "github_import_owner_conflict");
      assert.match(String(err), /multiple existing owners/);
      return true;
    },
  );

  // Unrelated conflicts are outside this receipt's incoming issue scope.
  assert.equal(verifyImportIdempotency(existing, [planEntry(2, ["gh:acme/widgets#2"])], "acme/widgets").new_entries, 1);

  // A new entry that would be born without its provenance tag.
  assert.throws(
    () =>
      verifyImportIdempotency([], [planEntry(2, [])], "acme/widgets"),
    (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.match(err.message, /without a provenance tag/);
      return true;
    },
  );

  // Two plan entries resolving to the same existing item.
  assert.throws(
    () =>
      verifyImportIdempotency(
        [{ id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }],
        [
          planEntry(1, ["gh:acme/widgets#1"], { id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }),
          planEntry(2, ["gh:acme/widgets#2"], { id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }),
        ],
        "acme/widgets",
      ),
    (err: unknown) => {
      assert.ok(err instanceof CommandError);
      assert.match(err.message, /1 conflicting target/);
      return true;
    },
  );

  // A clean plan is proven a no-op: every entry matched by provenance or born tagged.
  const receipts = verifyImportIdempotency(
    [{ id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }],
    [
      planEntry(1, ["gh:acme/widgets#1"], { id: "item-a", github_url: "https://github.com/acme/widgets/issues/1", tags: ["gh:acme/widgets#1"] }),
      planEntry(2, ["gh:acme/widgets#2"]),
    ],
    "acme/widgets",
  );
  assert.deepStrictEqual(receipts, { adopted: 0, provenance_indexed: 1, matched_by_provenance: 1, new_entries: 1 });
});

test("a gated import refuses to write when the corpus cannot yield an idempotent plan", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-duplicate-preview-"));
  const root = path.join(directory, "tracker");
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
  const ids: string[] = [];
  for (const title of ["Duplicate A", "Duplicate B"]) {
    const item = (await create({ title, type: "Task", tags: "gh:acme/widgets#1" }, { pmRoot: root })).item;
    ids.push(item.id);
    await mutateItem({ pmRoot: root, id: item.id, settings: await readSettings(root), author: "fixture", op: "update", mutate: document => {
      document.metadata.github_url = "https://github.com/acme/widgets/issues/1";
      return { changedFields: ["github_url"] };
    } });
  }
  const before = await Promise.all(ids.map(id => get(id, {}, { pmRoot: root })));
  const issues = [issue(1, "One", "b1"), issue(2, "Two", "b2")];
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (...values: unknown[]) => messages.push(values.join(" "));
  try {
    await assert.rejects(
      runImport("acme/widgets", root, parseImportOptions({ gate: true, dryRun: true }), {
        resolveToken: () => undefined,
        fetchIssues: async () => issues,
      }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "github_import_owner_conflict");
        assert.match(String(err), /import plan is not idempotent/);
        for (const id of ids) assert.ok(String(err).includes(id));
        return true;
      },
    );
    assert.ok(
      !messages.some((message) => /pm github gate: plan verified/.test(message)),
      "the idempotency refusal happens before the plan is reported as verified",
    );
    assert.deepEqual((await Promise.all(ids.map(id => get(id, {}, { pmRoot: root })))).map(result => result.item_hash), before.map(result => result.item_hash));
  } finally {
    console.error = originalError;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Adversarial full-sequence — malicious fixtures can never reach the remote
// ---------------------------------------------------------------------------

test("adversarial: token in a body, token in a comment, email, and host path prevent any push", async () => {
  const { root, bare, base, git } = initSyncRepo();
  try {
    const malicious = [
      issue(1, "Leaked token in body", `CI config: use ${GH_TOKEN} for deploys`),
      issue(2, "Leaked token in comment", "clean body"),
      issue(3, "Personal email in body", `contact ${PERSONAL_EMAIL} for the fix`),
      issue(4, "Host path in body", `crash log at ${HOME_PATH}`),
    ];
    const comments = new Map<number, GhComment[]>([
      [2, [{ id: 101, user: { login: "mallory" }, created_at: "2026-10-02T00:00:00Z", body: `psst: ${GH_TOKEN}` }]],
    ]);

    await withMockGithub(githubHandler(malicious, comments), async () => {
      const ext = await harnessPromise;

      // Atomic previews inspect the entire future recovery payload, even without --gate.
      await assert.rejects(ext.runImporter({
        importer: "github", args: ["acme/widgets"],
        options: { atomic: true, dryRun: true, "with-comments": true }, pmRoot: root,
      }), { code: "github_import_preflight_failed" });
      assert.equal(git(["status", "--porcelain", "--", ".agents/pm"]).stdout.trim(), "");

      // The gated import refuses before staging or SDK writes and cannot publish.
      await assert.rejects(
        ext.runImporter({
          importer: "github",
          args: ["acme/widgets"],
          options: { atomic: true, gate: true, "with-comments": true },
          pmRoot: root,
        }),
        (err: unknown) => {
          assert.strictEqual((err as { exitCode?: number }).exitCode, 1);
          const message = (err as Error).message;
          assert.match(message, /FAIL/);
          assert.match(message, /github-token-classic/);
          assert.match(message, /email-address/);
          assert.match(message, /absolute-host-path/);
          assert.ok(!message.includes(GH_TOKEN), "the failure must never echo the token");
          assert.ok(!message.includes(PERSONAL_EMAIL), "the failure must never echo the email");
          return true;
        },
      );

      // The workflow stops here: no commit, no push, and the bare remote still
      // holds exactly the baseline ref it started with.
      assert.deepStrictEqual(remoteRefs(bare), ["refs/heads/main"]);

      // In-memory preflight rejects the import before sensitive values reach
      // disk. The post-write gate remains a separate protection for formatting.
      const clean = await ext.runCommand({ command: "github gate", global: { json: true }, pmRoot: root });
      assert.equal((clean.result as { verdict: string }).verdict, "pass");

    });
    assert.strictEqual(git(["status", "--porcelain", "--", ".agents/pm"]).stdout.trim(), "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("adversarial: a high-entropy secret assignment in a body fails the gate", async () => {
  const { root, bare, base } = initSyncRepo();
  try {
    await withMockGithub(githubHandler([issue(9, "Hardcoded secret", `deploy_token: "${HIGH_ENTROPY_SECRET}"`)]), async () => {
      const ext = await harnessPromise;
      await assert.rejects(
        ext.runImporter({
          importer: "github",
          args: ["acme/widgets"],
          options: { atomic: true, gate: true },
          pmRoot: root,
        }),
        (err: unknown) => {
          assert.match((err as Error).message, /high-entropy-assignment/);
          return true;
        },
      );
      assert.deepStrictEqual(remoteRefs(bare), ["refs/heads/main"]);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Positive full-sequence — clean import passes the gate, pushes to the remote,
// and a second gated run is a provenance-keyed no-op
// ---------------------------------------------------------------------------

test("clean flow: gated import passes, health stays strict, the push reaches the remote, and a second run is a no-op", async () => {
  const { root, bare, base, git } = initSyncRepo();
  try {
    const clean = [issue(1, "Feature one", "needs a flag"), issue(2, "Bug two", "crashes on start")];
    await withMockGithub(githubHandler(clean), async () => {
      const ext = await harnessPromise;

      // Gated import: plan checks pass, the write lands, the gate scans and passes.
      const first = await runGatedImport(root, { atomic: true, gate: true });
      assert.strictEqual(first.imported, 2);
      assert.strictEqual(first.updated, 0);
      const receipt = first.gate as ImportGateReceipt;
      assert.strictEqual(receipt.verdict, "pass");
      assert.strictEqual(receipt.findings, 0);
      assert.ok(receipt.scanned_files >= 2, "the new items and their history were scanned");

      // Workflow step: strict health over the freshly imported tracker.
      const health = spawnSync(PM_BIN, ["--path", root, "health", "--strict-exit"], PM_SPAWN_OPTS);
      assert.strictEqual(health.status, 0, `strict health failed: ${health.stdout} ${health.stderr}`);

      // Workflow step: commit the gated change and push the sync branch.
      assert.strictEqual(git(["add", ".agents/pm"]).status, 0);
      const staged = git(["diff", "--cached", "--name-only", "--", ".agents/pm"]).stdout.trim().split("\n").filter(Boolean);
      const toonFiles = staged.filter((changed) => changed.endsWith(".toon"));
      assert.strictEqual(toonFiles.length, 2, "one staged .toon per imported issue");
      assert.strictEqual(git(["commit", "-m", "chore(pm): sync GitHub issues (gated)"]).status, 0);
      assert.strictEqual(git(["push", "--force", "origin", `main:refs/heads/${SYNC_BRANCH}`]).status, 0);
      assert.ok(
        remoteRefs(bare).includes(`refs/heads/${SYNC_BRANCH}`),
        "the clean gated change reaches the remote",
      );

      // An identical source projection needs no new transaction or item writes.
      const second = await runGatedImport(root, { atomic: true, gate: true });
      assert.strictEqual(second.imported, 0);
      assert.strictEqual(second.updated, 0);
      assert.strictEqual(second.unchanged, true);
      assert.strictEqual(second.recovered, false);
      assert.strictEqual(second.transactionId, undefined);
      assert.strictEqual(git(["diff", "--name-only", "--", ".agents/pm"]).stdout.trim(), "");
      assert.strictEqual((second.gate as ImportGateReceipt).verdict, "pass");

      const list = spawnSync(
        PM_BIN,
        ["--pm-path", root, "--output-include", "full", "--output-limit", "unbounded", "--output-budget", "unbounded", "list", "--all", "--json"],
        PM_SPAWN_OPTS,
      );
      assert.strictEqual(list.status, 0, "pm list --all failed after the second run");
      const parsed = JSON.parse(list.stdout) as { items?: Array<{ id: string; tags?: string[] }> };
      assert.strictEqual(parsed.items?.length, 2, "no item was duplicated by the re-import");
      const provenance = parsed.items!.flatMap((item) => item.tags ?? []).filter((tag) => tag.startsWith("gh:acme/widgets#"));
      assert.deepStrictEqual([...provenance].sort(), ["gh:acme/widgets#1", "gh:acme/widgets#2"]);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("gated dry-run embeds the verified plan receipts and writes nothing", async () => {
  const { root, base, git } = initSyncRepo();
  try {
    await withMockGithub(githubHandler([issue(1, "Feature one", "needs a flag")]), async () => {
      const preview = await runGatedImport(root, { atomic: true, gate: true, dryRun: true });
      assert.strictEqual(preview.dryRun, true);
      assert.strictEqual(preview.wouldImport, 1);
      const gate = preview.gate as Record<string, unknown>;
      assert.deepStrictEqual(gate.completeness, { fetched: 1, planned: 1, skipped: 0 });
      assert.deepStrictEqual(gate.idempotency, { adopted: 0, provenance_indexed: 0, matched_by_provenance: 0, new_entries: 1 });
      assert.strictEqual(gate.scan, "plan");
      // Nothing was written: the working tree still matches the baseline commit.
      assert.strictEqual(git(["status", "--porcelain"]).stdout.trim(), "");
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The reusable workflow contract — the file a fleet repo actually calls
// ---------------------------------------------------------------------------

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workflowPath = path.join(repoRoot, ".github", "workflows", "pm-github-sync.yml");
const workflow = fs.readFileSync(workflowPath, "utf-8");
const callerExample = fs.readFileSync(path.join(repoRoot, "docs", "sync-workflow-caller.yml"), "utf-8");

/** Offset of one named step within the workflow source, for ordering assertions. */
function stepOffset(name: string): number {
  const match = new RegExp(`^\\s*- name: ${name.replace(/[.*+?^${}()|[\]\\\\]/g, "\\$&")}$`, "m").exec(workflow);
  assert.ok(match, `workflow should contain the step "${name}"`);
  return match.index;
}

test("the reusable sync workflow is a workflow_call with an optional legacy version input", () => {
  assert.match(workflow, /^on:\n  workflow_call:/m);
  assert.match(workflow, /pm-github-version:\n\s+description:[^\n]+\n\s+type: string\n\s+required: false/);
  assert.match(workflow, /repository:\n\s+description:/);
  assert.match(workflow, /post-import-script:[\s\S]*?default: "@auto"/);
  assert.match(workflow, /ci-workflows:[\s\S]*?default: "ci.yml codeql.yml"/);
  assert.doesNotMatch(workflow, /^on:\n  schedule:/m, "the schedule stays with the caller");
  // Job permissions cover issue reads, branch pushes, review PR writes and dispatch.
  const permissions = /^    permissions:\n      contents: write\n      pull-requests: write\n      issues: read\n      actions: write\n/m;
  assert.match(workflow, permissions);
  assert.ok(
    (workflow.match(/^    permissions:/gm) ?? []).length === 1,
    "no second, broader permission block",
  );
});

test("the caller default branch guard is first and preserves the remaining step order", () => {
  const steps = workflow.split(/\n      - name: /).slice(1);
  assert.deepEqual(steps.map(step => step.split("\n")[0]), [
    "Require caller default branch", "Resolve pm-github release version", "Validate sync inputs", "Checkout caller default branch",
    "Validate npm project directory", "Setup Node.js", "Prepare sync branch from default branch",
    "Install dependencies", "Check pm CLI host compatibility", "Resolve sync commit scope", "Require clean setup artifacts", "Install pinned pm-github extension",
    "Configure PM merge drivers", "Isolate workflow setup artifacts", "Verify gate is available", "Validate GitHub access",
    "Revalidate GitHub blockers (report only)", "Preview GitHub to pm plan",
    "Gated GitHub to pm import", "Verify repeat import is a no-op", "Run caller post-import script",
    "Gate proposed commit", "Check caller changelog policy", "Verify strict pm health",
    "Create automation app token", "Validate publication credentials",
    "Commit gated sync changes and open review PR", "Dispatch caller CI and report parked runs",
    "Confirm caller CI registration and summarize handoff",
    "Record safe failure rules", "Reconcile sync failure tracking issue",
  ]);
  assert.match(steps[0]!, /RUN_REF: \$\{\{ github.ref \}\}/);
  assert.match(steps[0]!, /EVENT_DEFAULT_BRANCH: \$\{\{ github.event.repository.default_branch \}\}/);
  assert.match(steps[0]!, /shell: bash/);
  assert.doesNotMatch(steps[0]!, /\n        (?:if|continue-on-error):/);
  assert.doesNotMatch(workflowShell(["Require caller default branch"]), /\$\{\{|=~/);
  assert.match(callerExample, /Callers need no guard of their own/);
});

/** Bind realistic caller event metadata and inject only the external gh command. */
function guardEnvironment(base: string, payload: { repository?: { default_branch: string }; [key: string]: unknown },
  ref: string, apiBranch: string, apiStatus = 0): NodeJS.ProcessEnv {
  const eventPath = path.join(base, "event.json");
  fs.writeFileSync(eventPath, JSON.stringify(payload));
  const event = JSON.parse(fs.readFileSync(eventPath, "utf8")) as typeof payload;
  // These assertions tie the simulated runner bindings to the actual step env.
  const guard = workflow.slice(stepOffset("Require caller default branch"), stepOffset("Validate sync inputs"));
  assert.match(guard, /RUN_REF: \$\{\{ github.ref \}\}/);
  assert.match(guard, /EVENT_DEFAULT_BRANCH: \$\{\{ github.event.repository.default_branch \}\}/);
  assert.match(guard, /GH_TOKEN: \$\{\{ github.token \}\}/);
  const command = path.join(base, "gh");
  fs.writeFileSync(command, `#!/usr/bin/env bash
set -euo pipefail
[[ "$*" == 'api repos/acme/widgets --jq .default_branch // empty' ]] || exit 98
[[ "$GH_TOKEN" == synthetic-test-token ]] || exit 99
printf '%s' "$API_BRANCH"
exit "$API_STATUS"
`, { mode: 0o755 });
  return { ...process.env, RUN_REF: ref, EVENT_DEFAULT_BRANCH: event.repository?.default_branch ?? "",
    DEFAULT_BRANCH: "", GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: "schedule" in event ? "schedule" : "workflow_dispatch",
    GITHUB_REPOSITORY: "acme/widgets", GH_TOKEN: "synthetic-test-token", PATH: base + path.delimiter + process.env.PATH,
    API_BRANCH: apiBranch, API_STATUS: String(apiStatus),
    GITHUB_OUTPUT: path.join(base, "guard-output"), GITHUB_ENV: path.join(base, "guard-env") };
}

test("the first workflow step refuses non-default refs with one diagnostic naming both refs", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-ref-"));
  try {
    for (const ref of ["refs/heads/feature/sync", "refs/tags/main", "refs/heads/main-extra", "refs/heads/$(printf injected)", ""]) {
      const env = guardEnvironment(base, { inputs: {}, ref, repository: { default_branch: "main" } }, ref, "main");
      const result = await executeWorkflow(workflowShell(["Require caller default branch"]), repoRoot, env);
      assert.equal(result.code, 1, `must refuse ${ref}`);
      assert.equal(result.stdout, `::error::Sync ref "${ref}" must match caller default branch ref "refs/heads/main".\n`);
      assert.equal(result.stderr, "");
      assert.ok(!fs.existsSync(env.GITHUB_OUTPUT!), "a refused ref cannot provide a checkout branch");
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("the first workflow step accepts realistic schedule payloads without repository and dispatched payloads", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-events-"));
  try {
    for (const branch of ["main", "trunk", "release/stable"]) {
      for (const payload of [{ schedule: "17 2 * * *" }, { inputs: {}, ref: branch, repository: { default_branch: branch } }]) {
        const env = guardEnvironment(base, payload, `refs/heads/${branch}`, branch);
        for (const file of [env.GITHUB_OUTPUT!, env.GITHUB_ENV!]) fs.rmSync(file, { force: true });
        const result = await executeWorkflow(workflowShell(["Require caller default branch"]), repoRoot, env);
        assert.equal(result.code, 0, `${env.GITHUB_EVENT_NAME} on ${branch}: ${result.stdout + result.stderr}`);
        assert.equal(result.stdout + result.stderr, "");
        assert.equal(fs.readFileSync(env.GITHUB_OUTPUT!, "utf8"), `branch=${branch}\n`);
        assert.equal(fs.readFileSync(env.GITHUB_ENV!, "utf8"), `DEFAULT_BRANCH=${branch}\n`);
      }
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("the first workflow step prefers the API, falls back to present payload metadata and fails closed", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-resolution-"));
  try {
    const payload = { inputs: {}, repository: { default_branch: "trunk" } };
    for (const [apiBranch, status, accepted] of [["trunk", 0, true], ["", 1, true], ["", 0, true], ["main", 0, false]] as const) {
      const env = guardEnvironment(base, payload, "refs/heads/trunk", apiBranch, status);
      const result = await executeWorkflow(workflowShell(["Require caller default branch"]), repoRoot, env);
      assert.equal(result.code, accepted ? 0 : 1, result.stdout + result.stderr);
    }
    for (const [apiBranch, status] of [["", 1], ["", 0], ["trunk\nINJECTED=value", 0], ["null", 1]] as const) {
      const env = guardEnvironment(base, { schedule: "17 2 * * *" }, "refs/heads/trunk", apiBranch, status);
      fs.rmSync(env.GITHUB_OUTPUT!, { force: true });
      const result = await executeWorkflow(workflowShell(["Require caller default branch"]), repoRoot, env);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.equal(result.stdout, "::error::Cannot resolve a valid caller default branch from the repository API or event payload.\n");
      assert.ok(!fs.existsSync(env.GITHUB_OUTPUT!));
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("every action the workflow uses is pinned by commit SHA", () => {
  const uses = [...workflow.matchAll(/^\s*uses: ([^\s#]+)/gm)].map((match) => match[1]!);
  assert.ok(uses.length >= 2, "the workflow uses actions");
  for (const ref of uses) {
    assert.match(
      ref,
      /@([0-9a-f]{40})\s*$/,
      `action ${ref} must be pinned by SHA`,
    );
  }
});

test("the gated import runs after validate/plan and before health, commit, and push", () => {
  const validate = stepOffset("Validate GitHub access");
  const plan = stepOffset("Preview GitHub to pm plan");
  const gated = stepOffset("Gated GitHub to pm import");
  const health = stepOffset("Verify strict pm health");
  const commit = stepOffset("Commit gated sync changes and open review PR");
  const install = stepOffset("Install pinned pm-github extension");
  assert.ok(install < validate, "the pinned extension is installed before it is used");
  assert.ok(validate < plan && plan < gated, "validate and dry-run plan precede the gated import");
  const postImport = stepOffset("Run caller post-import script");
  const privacyGate = stepOffset("Gate proposed commit");
  const callerCheck = stepOffset("Check caller changelog policy");
  const dispatch = stepOffset("Dispatch caller CI and report parked runs");
  assert.ok(gated < postImport && postImport < privacyGate && privacyGate < callerCheck && callerCheck < health && health < commit && commit < dispatch,
    "post-import output is scanned before the caller check can log a diff, and CI follows the PR");
  assert.match(workflow, /import "\$\{REPOSITORY\}" --state all --atomic --gate/);
  assert.match(workflow, /pm health --strict-exit/);
  // No staged catch-all that could commit unscanned content.
  assert.doesNotMatch(workflow, /git add -A/);
  assert.match(workflow, /git --literal-pathspecs add --pathspec-from-file=/);
});

test("the caller default branch drives checkout, reset, PR bases and permanent item links", () => {
  const review = workflowShell(["Gate proposed commit"]);
  assert.match(review, /DEFAULT_BRANCH: base/);
  assert.match(review, /\burl\(base\)/, "permanent item links use the resolved default branch");
  assert.match(workflowShell(["Commit gated sync changes and open review PR"]), /publish_owned_pr/);
  const publisher = fs.readFileSync(path.join(repoRoot, ".github/scripts/pr-publication.sh"), "utf8");
  assert.match(publisher, /filters\+=\(-f "base=\$pr_inventory_base"\)/);
  assert.match(publisher, /operands=\(--base "\$DEFAULT_BRANCH"/);
  assert.doesNotMatch(workflow, /\bmain\b/, "no operation or documentation in the reusable workflow hard-codes main");
  assert.match(workflow, /ref: \$\{\{ steps.caller_branch.outputs.branch \}\}/);
  assert.match(workflowShell(["Prepare sync branch from default branch"]), /git switch --force-create "\$\{SYNC_BRANCH\}" "origin\/\$\{DEFAULT_BRANCH\}"/);
  // The push is explicit and force-resets only the automation branch.
  assert.match(workflow, /git push --force-with-lease=/);
});

test("the caller example pins the reusable workflow release", () => {
  assert.match(callerExample, /^on:\n  schedule:\n    - cron:/m, "the caller owns the schedule");
  assert.match(
    callerExample,
    /uses: unbraind\/pm-github\/\.github\/workflows\/pm-github-sync\.yml@RELEASE_COMMIT_SHA/,
  );
  assert.doesNotMatch(callerExample, /pm-github-version/);
  assert.match(callerExample, /npm-project-dir: "\."/);
  assert.match(callerExample, /npm-project-dir: tests\/oracle/);
  assert.match(callerExample, /^permissions:\n  contents: write\n  pull-requests: write\n/m);
  assert.match(callerExample, /^  actions: write/m);
  const lines = callerExample.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
  assert.ok(lines.length <= 40, "the caller stays a small, reviewable file");
});
/** Extract executable shell from the workflow so the real push ordering is tested. */
function workflowShell(names: readonly string[]): string {
  return names.map(name => {
    const start = stepOffset(name);
    const next = workflow.indexOf("\n      - name:", start + 1);
    const step = workflow.slice(start, next < 0 ? undefined : next);
    const block = /        run: \|\n([\s\S]*)/.exec(step);
    if (block) {
      const body = block[1]!.split("\n").filter(line => line.startsWith("          ")).map(line => line.slice(10)).join("\n");
      // Bound no-change exits and the health cleanup trap to their own shells.
      return ["Gate proposed commit", "Check caller changelog policy", "Verify strict pm health"].includes(name) ? `(\n${body}\n)` : body;
    }
    const single = /        run: (.+)/.exec(step);
    assert.ok(single, `${name} needs executable shell`);
    return single[1]!;
  }).join("\n");
}

/** Run a real workflow shell while allowing the local mock HTTP server to respond. */
function executeWorkflow(shell: string, root: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", "set -euo pipefail\n" + loadScopeFixtureOutputs + shell], { cwd: root, env });
    let stdout = "";
    let stderr = "";
    // Decode the streams, not each chunk, so a multibyte character split
    // across two chunks is not turned into replacement characters.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

/** Pack from the package tracker, even when npm runs prepare despite --ignore-scripts. */
function packWorkflowCandidate(packageRoot: string, destination: string, env: NodeJS.ProcessEnv): ReturnType<typeof executeWorkflow> {
  // npm 10's directory packer still invokes prepare with --ignore-scripts.
  // Its merge installer must use this checkout's tracker, not the caller fixture.
  // Keep any lifecycle stdout out of npm's JSON receipt on those versions.
  return executeWorkflow(`npm pack --ignore-scripts --foreground-scripts=false --json --pack-destination '${destination.replace(/'/g, "'\\''")}'`, packageRoot,
    { ...env, PM_PATH: path.join(packageRoot, ".agents", "pm") });
}

let candidateArchive: Promise<string> | undefined;
let candidateDirectory: string | undefined;
test.after(() => { if (candidateDirectory) fs.rmSync(candidateDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

/** Reuse one immutable build artifact; each workflow still installs into its own real consumer. */
function workflowCandidate(env: NodeJS.ProcessEnv): Promise<string> {
  return candidateArchive ??= (async () => {
    candidateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pm-workflow-candidate-"));
    const packed = await packWorkflowCandidate(repoRoot, candidateDirectory, env);
    assert.equal(packed.code, 0, packed.stderr);
    const [{ filename }] = JSON.parse(packed.stdout) as [{ filename: string }];
    console.info("workflow candidate: packed once for isolated consumers");
    return path.join(candidateDirectory, filename);
  })();
}

/** Install the candidate and create a local gh PR receipt boundary, never a network writer. */
async function prepareWorkflowFixture(root: string, base: string, inspectSetup?: () => void): Promise<NodeJS.ProcessEnv> {
  if (!fs.existsSync(path.join(root, "package.json"))) fs.writeFileSync(path.join(root, "package.json"), "{}\n");
  // Match caller dependency/runtime ignores before installing the extension;
  // fixture setup itself must not masquerade as a post-import change.
  fs.appendFileSync(path.join(root, ".gitignore"), "\nnode_modules/\n.agents/pm/extensions/\n.agents/pm/locks/\n.agents/pm/checkpoints/\n");
  // Positive callers need the same real dispatchable workflow the publisher now verifies.
  const ciWorkflow = path.join(root, ".github", "workflows", "ci.yml");
  if (!fs.existsSync(ciWorkflow)) {
    fs.mkdirSync(path.dirname(ciWorkflow), { recursive: true });
    fs.writeFileSync(ciWorkflow, "on:\n  pull_request:\n  workflow_dispatch:\n");
  }
  assert.equal(spawnSync("git", ["add", "--", "package.json", ".gitignore", ".github/workflows/ci.yml"], { cwd: root }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=Sync Fixture", "-c", "user.email=fixture@users.noreply.github.com",
    "commit", "-qm", "caller dependency configuration"], { cwd: root }).status, 0);
  const bin = path.join(root, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules/.bin/pm"), path.join(bin, "pm"));
  fs.mkdirSync(path.join(root, "node_modules/@unbrained"), { recursive: true });
  fs.symlinkSync(path.join(repoRoot, "node_modules/@unbrained/pm-cli"), path.join(root, "node_modules/@unbrained/pm-cli"));
  const tools = path.join(base, "tools");
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(tools, "gh"), `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "auth" && "$2" == "setup-git" ]]; then exit 0; fi
if [[ "$1" == "--version" ]]; then printf 'gh fixture\\n'; exit 0; fi
case "$1 $2" in
  "api repos/acme/widgets/pulls")
    printf '%s\\n' "$*" >> "\${REVIEW_ACTIONS}.pr-args"
    entries=""
    if [[ -z "\${OWN_OPEN_PR:-}" && -s "\${REVIEW_RECEIPT}" ]]; then OWN_OPEN_PR=1; fi
    if [[ -n "\${OWN_OPEN_PR:-}" ]]; then
      head="$(git rev-parse --verify "refs/remotes/origin/\${SYNC_BRANCH}" 2>/dev/null || git rev-parse HEAD)"
      entries+="$(jq -nc --argjson number "\${OWN_OPEN_PR}" --arg branch "\${SYNC_BRANCH}" --arg base "\${DEFAULT_BRANCH}" --arg sha "$head" --arg repo "\${REPOSITORY}" '{number:$number,state:"open",head:{repo:{full_name:$repo},ref:$branch,sha:$sha},base:{repo:{full_name:$repo},ref:$base}}'),"
    fi
    # A fork can open a PR from a branch with the same name as the sync branch.
    if [[ -n "\${FORK_OPEN_PR:-}" ]]; then
      entries+="$(jq -nc --argjson number "\${FORK_OPEN_PR}" --arg branch "\${SYNC_BRANCH}" --arg base "\${DEFAULT_BRANCH}" --arg repo "\${REPOSITORY}" '{number:$number,state:"open",head:{repo:{full_name:"fixture-fork/widgets"},ref:$branch},base:{repo:{full_name:$repo},ref:$base}}'),"
    fi
    printf '[%s]' "\${entries%,}"
    ;;
  "pr create"|"pr edit")
    printf '%s\\n' "$*" >> "\${REVIEW_ACTIONS}.pr-args"
    printf '%s\\n' "$2" >> "\${REVIEW_ACTIONS}"
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--body-file" ]]; then cp "$2" "\${REVIEW_RECEIPT}"; break; fi
      shift
    done
    printf 'https://github.com/acme/widgets/pull/1\\n'
    ;;
  "pr merge") exit "\${AUTO_MERGE_STATUS:-0}" ;;
  "pr view") printf '{"state":"MERGED"}\\n' ;;
  "pr close")
    printf 'close\\n' >> "\${REVIEW_ACTIONS}"
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--comment" ]]; then printf '%s\\n' "$2" >> "\${REVIEW_RECEIPT}.close-comment"; break; fi
      shift
    done
    ;;
  "workflow run")
    [[ -s "\${REVIEW_RECEIPT}" ]] || exit 2
    git ls-remote --exit-code origin "refs/heads/\${SYNC_BRANCH}" >/dev/null || exit 2
    printf '%s\\n' "$*" >> "\${REVIEW_ACTIONS}.dispatch"
    exit "\${DISPATCH_STATUS:-0}"
    ;;
  "run list")
    printf '%s\\n' "$*" >> "\${REVIEW_ACTIONS}.runs"
    printf '%s\\n' "\${PARKED_RUN_URL:-}"
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, ...workflowChangelogProbe(tools, bin + path.delimiter + process.env.PATH),
    GH_TOKEN: "synthetic-test-token", GITHUB_TOKEN: "synthetic-test-token", PM_AUTHOR: "codex-sol",
    PM_GLOBAL_PATH: fixtureGlobalRoot, PM_TELEMETRY_INLINE_FLUSH: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", PM_PATH: path.join(root, ".agents", "pm"), REPOSITORY: "acme/widgets", CALLING_REPOSITORY: "acme/widgets",
    NPM_PROJECT_PATH: root, GITHUB_WORKSPACE: root,
    POST_IMPORT_SCRIPT: "changelog:full", CI_WORKFLOWS: "ci.yml", SYNC_PR_NUMBER: "1",
    PM_SYNC_TRACKER: ".agents/pm", PM_GITHUB_VERSION: "2026.10.4", DEFAULT_BRANCH: "main", SYNC_BRANCH, SYNC_LEASE: "", RUNNER_TEMP: base,
    GITHUB_ENV: path.join(base, "job-env"), GITHUB_OUTPUT: path.join(base, "job-output"), GITHUB_STEP_SUMMARY: path.join(base, "job-summary"),
    REVIEW_RECEIPT: path.join(base, "review.md"), REVIEW_ACTIONS: path.join(base, "review-actions") };
  const candidate = await workflowCandidate(env);
  // Keep the original per-fixture locator as well as separate installed state;
  // only packing is shared, so SDK/package-manager caches remain independent.
  const consumerArchive = path.join(base, path.basename(candidate));
  fs.copyFileSync(candidate, consumerArchive);
  const archive = consumerArchive.replace(/'/g, "'\\''");
  const clean = await executeWorkflow(workflowShell(["Resolve sync commit scope", "Require clean setup artifacts"]), root, env);
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  const installed = await executeWorkflow(`./node_modules/.bin/pm package install '${archive}' --project`, root, env);
  assert.equal(installed.code, 0, installed.stderr);
  const configured = await executeWorkflow(workflowShell(["Configure PM merge drivers"]), root, env);
  assert.equal(configured.code, 0, configured.stderr);
  inspectSetup?.();
  const recorded = await executeWorkflow(workflowShell(["Isolate workflow setup artifacts", "Verify gate is available"]), root, env);
  assert.equal(recorded.code, 0, recorded.stdout + recorded.stderr);
  return env;
}

const WORKFLOW_IMPORT_SEQUENCE = ["Resolve sync commit scope", "Validate GitHub access", "Revalidate GitHub blockers (report only)", "Preview GitHub to pm plan", "Gated GitHub to pm import",
  "Verify repeat import is a no-op", "Run caller post-import script", "Gate proposed commit", "Check caller changelog policy",
  "Verify strict pm health", "Validate publication credentials", "Commit gated sync changes and open review PR", "Dispatch caller CI and report parked runs"] as const;

/** Generate staged tracker items and the exact evidence rows emitted by preview and apply. */
function syntheticSyncReview(root: string, env: NodeJS.ProcessEnv, count: number) {
  const conflicts: string[] = [];
  const links: string[] = [], references: string[] = [], curation: string[] = [];
  const itemDirectory = ".agents/pm/issues";
  fs.mkdirSync(path.join(root, itemDirectory), { recursive: true });
  for (let n = 1; n <= count; n++) {
    const title = `公開レビュー 🧪 ${n}`;
    const id = `fixture-${String(n).padStart(4, "0")}`;
    const file = `${itemDirectory}/${id}.toon`;
    fs.writeFileSync(path.join(root, file), `id: ${id}\ntitle: ${title}\n`);
    const uri = `${itemDirectory}/${encodeURIComponent(id)}.toon`;
    const repo = "https://github.com/acme/widgets/blob";
    links.push(`- [${id}](${repo}/main/${uri}) ([proposed](${repo}/${SYNC_BRANCH}/${uri}))`);
    conflicts.push(`- Issue #${n}: title differs (curated title preserved); state differs (provider state preserved)`);
    references.push(`- GitHub issue #${n} · \`${id}\` is related to \`fixture-link-${n}\``);
    curation.push(`- \`${id}\` · GitHub issue #${n} · deadline, acceptance_criteria, estimated_minutes, assignee`);
  }
  conflicts.push("- ambiguous_legacy_github_identity: 1 item(s) with ambiguous number-only provenance preserved; set github_repo or github_url explicitly.");
  fs.writeFileSync(path.join(env.RUNNER_TEMP!, "pm-github-import-conflicts.md"), conflicts.join("\n") + "\n");
  fs.writeFileSync(path.join(env.RUNNER_TEMP!, "pm-github-import-references.md"), "### Local items referencing imported issues\n\n" + references.join("\n") + "\n");
  fs.writeFileSync(path.join(env.RUNNER_TEMP!, "pm-github-import-curation.md"), "### Needs curation\n\n" + curation.join("\n") + "\n");
  return { links, review: [...conflicts, ...references, ...curation] };
}

const syncPublication = ["Gate proposed commit", "Check caller changelog policy", "Commit gated sync changes and open review PR"] as const;
const syncReportLink = /\[Complete sync review report\]\(https:\/\/github\.com\/acme\/widgets\/blob\/([a-f0-9]{40})\/(\.agents\/pm\/sync-review-[a-f0-9]{64}\.md)\)/;

test("generated sync reviews stay within the UTF-8 budget and preserve every review row on create and edit", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const baseline = git(["rev-parse", "HEAD"]).stdout.trim();
    let lease = "";
    const results: string[] = [];
    for (const [count, tier] of [[4, "inline"], [137, "inline"], [138, "review"], [240, "review"], [245, "report"], [360, "report"]] as const) {
      assert.equal(git(["switch", "-C", SYNC_BRANCH, baseline]).status, 0);
      // For each size replay from the same default branch and use the exact
      // prior bot head as the lease, including a failed stale-lease attempt.
      const { links, review } = syntheticSyncReview(root, env, count);
      if (count === 138) fs.rmSync(env.REVIEW_RECEIPT!); // The next large proposal must create a PR.
      if (count === 240) {
        const stale = await executeWorkflow(workflowShell(syncPublication), root, { ...env, SYNC_LEASE: "" });
        assert.notEqual(stale.code, 0);
        assert.match(stale.stderr, /stale info/);
        assert.equal(git(["ls-remote", "origin", `refs/heads/${SYNC_BRANCH}`]).stdout.split("\t")[0], lease);
        assert.equal(fs.readFileSync(env.REVIEW_ACTIONS!, "utf8"), results.join("\n") + "\n");
        assert.equal(git(["switch", "-C", SYNC_BRANCH, baseline]).status, 0);
        syntheticSyncReview(root, env, count);
      }
      const result = await executeWorkflow(workflowShell(syncPublication), root, { ...env, SYNC_LEASE: lease });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      lease = git(["ls-remote", "origin", `refs/heads/${SYNC_BRANCH}`]).stdout.split("\t")[0]!;
      assert.equal(lease, git(["rev-parse", "HEAD"]).stdout.trim());
      const body = fs.readFileSync(env.REVIEW_RECEIPT!, "utf8");
      assert.ok(Buffer.byteLength(body) < 65536, `${count} items produced ${Buffer.byteLength(body)} UTF-8 bytes`);
      assert.match(body, /Automated pm-github issue synchronization/);
      if (tier !== "inline") assert.ok(body.includes(`- Tracker items changed: ${count}\n- Import conflict entries: ${count + 1}\n- Local issue references: ${count}\n- Items needing curation: ${count}`));
      const link = syncReportLink.exec(body);
      assert.equal(Boolean(link), tier !== "inline");
      let evidence = body;
      if (link) {
        assert.equal(link[1], lease, "report link must resolve at this exact published commit");
        const blob = spawnSync("git", ["--git-dir", bare, "show", `${lease}:${link[2]}`], { encoding: "utf8" });
        assert.equal(blob.status, 0, blob.stderr);
        evidence = blob.stdout;
        assert.ok(Buffer.byteLength(evidence) >= 65536);
        assert.ok(link[2]!.includes(createHash("sha256").update(evidence).digest("hex")));
        assert.match(body, /complete per-item lists exceed the PR body budget/);
        assert.doesNotMatch(body, /\(\[proposed\]\(/, "overflow moves tracker links out as one list");
      }
      // Compare whole lines, including the final refusal, relationship and
      // curation row. Looking only for headings would accept dropped evidence.
      assert.doesNotMatch(evidence, /公開レビュー/, "conflict evidence must not quote the synthetic issue titles");
      const lines = evidence.split("\n");
      assert.deepEqual(lines.filter(line => line.includes("([proposed](")), links);
      assert.deepEqual(lines.filter(line => review.includes(line)), review);
      assert.deepEqual(body.split("\n").filter(line => review.includes(line)), tier === "report" ? [] : review);
      if (count === 138) assert.ok(evidence.length < 65536, "this overflow must specifically exercise UTF-8 byte sizing");
      results.push(results.length && count !== 138 ? "edit" : "create");
      assert.equal(fs.readFileSync(env.REVIEW_ACTIONS!, "utf8"), results.join("\n") + "\n");
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("secret present only in sync review text stops both inline and overflow publication", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const baseline = git(["rev-parse", "HEAD"]).stdout.trim();
    for (const count of [1, 360]) {
      assert.equal(git(["switch", "-C", SYNC_BRANCH, baseline]).status, 0);
      syntheticSyncReview(root, env, count);
      fs.appendFileSync(path.join(base, "pm-github-import-curation.md"), `- Refused synthetic evidence ${GH_TOKEN}\n`);
      const result = await executeWorkflow(workflowShell(syncPublication), root, env);
      assert.notEqual(result.code, 0);
      assert.match(result.stdout, /github-token-classic/);
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(GH_TOKEN));
      assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
      assert.equal(fs.existsSync(env.REVIEW_RECEIPT!), false);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("sync refuses changed report bytes and caller edits to the prepared review", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { "changelog:check": "node review-check.cjs" } }));
    fs.writeFileSync(path.join(root, "review-check.cjs"), [
      'const { appendFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      'if (process.env.EDIT_SYNC_REVIEW === "true") appendFileSync(join(process.env.RUNNER_TEMP, "pm-github-sync-pr.md"), "Caller edited the prepared body.\\n");',
    ].join("\n") + "\n");
    fs.appendFileSync(path.join(root, ".gitattributes"), "\n**/sync-review-*.md filter=sync-review-fixture\n");
    assert.equal(git(["add", "--", ".gitattributes", "package.json", "review-check.cjs"]).status, 0);
    assert.equal(git(["commit", "-qm", "Caller review integrity fixture"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    const baseline = git(["rev-parse", "HEAD"]).stdout.trim();
    for (const [name, count, edit, reason] of [
      ["Git clean filter changes the report before staging", 138, "false", /review report could not be staged byte-for-byte/],
      ["caller changelog check changes only the rendered PR body", 4, "true", /Caller changelog policy modified.*review evidence/],
    ] as const) {
      assert.equal(git(["reset", "--hard", baseline]).status, 0);
      assert.equal(git(["switch", "-C", SYNC_BRANCH, baseline]).status, 0);
      assert.equal(git(["config", "filter.sync-review-fixture.clean", "sed '1s/Automated/Converted/'"]).status, 0);
      syntheticSyncReview(root, env, count);
      const result = await executeWorkflow(workflowShell(syncPublication), root, { ...env, EDIT_SYNC_REVIEW: edit });
      assert.notEqual(result.code, 0, name + "\n" + result.stdout + result.stderr);
      assert.match(result.stdout, reason);
      assert.equal(git(["rev-parse", "HEAD"]).stdout.trim(), baseline, "must refuse before committing the proposal");
      assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
      assert.equal(fs.existsSync(env.REVIEW_RECEIPT!), false);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// Core unit tests above run in both tiers; exhaustive shell scenarios keep
// their original registrations and assertions, with a deterministic quick prefix.
const importWorkflowCorpus = workflowCorpus(test, "import-workflow");
const workflowTest = importWorkflowCorpus.test;


test("gated sync publishes pending tracker changes and stays mergeable after a sibling merge", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const installedBin = process.env.PM_GITHUB_TEST_PENDING_CHANGELOG_BIN;
    // Without an external artifact, exercise workflow policy and the real Git
    // publication boundary with a self-contained pending-aware caller.
    const generator = path.join(root, "fixture-changelog.cjs");
    fs.writeFileSync(generator, [
      'const fs = require("node:fs");',
      'if (process.argv.includes("--help")) { console.log("  --check-pending  Strict check"); process.exit(0); }',
      'if (process.argv.includes("--check")) { console.error("pending_only"); process.exit(0); }',
      'const pending = fs.readdirSync(".agents/pm/issues").some(name => name.endsWith(".toon"));',
      'fs.writeFileSync("CHANGELOG.md", "# Changelog\\n\\n## Unreleased\\n\\n" + (pending ? "- Synced delivery\\n\\n" : "") + "## 2026.9.2 - 2026-09-02\\n\\nNo changes.\\n");',
    ].join("\n"));
    const full = installedBin
      ? "pm-changelog --pm-root .agents/pm --mode replace --output CHANGELOG.md --status closed --all-release-tags --release-version-from-package --date-from-version --include-empty"
      : "node fixture-changelog.cjs";
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2026.9.2",
      scripts: { "changelog:full": full, "changelog:check": "npm run changelog:full -- --check" } }));
    assert.equal(git(["add", "--", "package.json", "fixture-changelog.cjs"]).status, 0);
    assert.equal(spawnSync("git", ["commit", "-qm", "Configure caller changelog"], { cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-09-02T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-02T12:00:00Z" } }).status, 0);
    assert.equal(git(["tag", "v2026.9.2"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    const bin = path.join(root, "node_modules/.bin/pm-changelog");
    if (installedBin) fs.symlinkSync(installedBin, bin);
    else fs.writeFileSync(bin, "#!/usr/bin/env bash\nexec node fixture-changelog.cjs \"$@\"\n", { mode: 0o755 });
    const pkg = path.join(root, "node_modules/pm-changelog");
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "2026.12.4" }));
    const baseline = await executeWorkflow("npm run changelog:full", root, env);
    assert.equal(baseline.code, 0, baseline.stdout + baseline.stderr);
    const baselinePath = path.join(root, "CHANGELOG.md");
    const rendered = fs.readFileSync(baselinePath, "utf8");
    if (!/^## Unreleased$/m.test(rendered)) fs.writeFileSync(baselinePath, rendered.replace(/^## /m, "## Unreleased\n\n## "));
    assert.equal(git(["add", "--", "CHANGELOG.md"]).status, 0);
    assert.equal(git(["commit", "-qm", "Record released changelog"]).status, 0);
    assert.equal(git(["push", "-q", "origin", "main"]).status, 0);

    const changelog = path.join(root, "CHANGELOG.md");
    const initial = fs.readFileSync(changelog, "utf8");
    assert.equal(git(["switch", "-c", "sibling-one"]).status, 0);
    assert.match(initial, /^## Unreleased$/m);
    fs.writeFileSync(changelog, initial.replace(/^## Unreleased$/m, "## Unreleased\n\n- Another pending change"));
    assert.equal(git(["commit", "-qam", "First sibling proposal"]).status, 0);
    assert.equal(git(["switch", "-c", "sibling-two", "main"]).status, 0);
    fs.writeFileSync(path.join(root, "sibling.txt"), "Independent proposal\n");
    assert.equal(git(["add", "--", "sibling.txt"]).status, 0);
    assert.equal(git(["commit", "-qm", "Second sibling proposal"]).status, 0);
    assert.equal(git(["push", "-q", "origin", "sibling-one", "sibling-two"]).status, 0);
    assert.equal(git(["switch", "-c", SYNC_BRANCH, "main"]).status, 0);
    const automatic = /post-import-script:\n(?:[^\n]+\n){3}\s+default: "([^"]*)"/.exec(workflow)?.[1];
    assert.notEqual(automatic, undefined);
    const handle = githubHandler([{ ...issue(1, "Synced delivery", null), state: "closed",
      state_reason: "completed", closed_at: "2026-10-02T00:00:00Z" }]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async server => {
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root,
        { ...env, POST_IMPORT_SCRIPT: automatic, CI_WORKFLOWS: "", PM_GITHUB_API_BASE: server.baseUrl });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /> (?:\S+ )?changelog:check$/m);
    });
    assert.deepEqual(remoteRefs(bare), ["refs/heads/" + SYNC_BRANCH, "refs/heads/main", "refs/heads/sibling-one", "refs/heads/sibling-two"].sort());
    assert.deepEqual(fs.readFileSync(env.REVIEW_ACTIONS!, "utf8").trim().split("\n"), ["create"]);
    const paths = git(["diff", "--name-only", "main", SYNC_BRANCH]).stdout.trim().split("\n");
    assert.equal(git(["switch", "main"]).status, 0);
    assert.equal(git(["merge", "--ff-only", "sibling-one"]).status, 0);
    assert.equal(git(["merge-tree", "--write-tree", "main", SYNC_BRANCH]).status, 0, "sync should merge after sibling one");
    assert.equal(git(["merge-tree", "--write-tree", "main", "sibling-two"]).status, 0, "sibling two should still merge");
    assert.equal(paths.length, 2);
    assert.ok(paths.every(file => /^\.agents\/pm\/(?:issues\/.*\.toon|history\/.*\.jsonl)$/.test(file)), paths.join("\n"));
    assert.equal(git(["merge", "--no-commit", "--no-ff", SYNC_BRANCH]).status, 0);
    assert.equal(fs.readFileSync(changelog, "utf8"), initial.replace(/^## Unreleased$/m, "## Unreleased\n\n- Another pending change"));
    const merged = await executeWorkflow("npm run changelog:check", root, env);
    assert.equal(merged.code, 0, merged.stdout + merged.stderr);
    assert.match(merged.stderr, /pending_only/i);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

for (const mode of ["declared", "undeclared", "disabled", "mixed", "private"] as const) {
  test(`generated artifact consumer: ${mode} sync hook and committed bundle`, async () => {
    const { root, base, bare, git } = initSyncRepo();
    try {
      fs.copyFileSync(path.join(repoRoot, "test/fixtures/generated-artifact-consumer.ts"), path.join(root, "self-host.ts"));
      fs.writeFileSync(path.join(root, "CHANGELOG.md"), "Fixture baseline\n");
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", scripts: {
        "accept:self-host": "node self-host.ts --check",
        "self-host:write": "node -e 'require(\"node:fs\").writeFileSync(\"CHANGELOG.md\", \"Tracker changed\\n\")' && node self-host.ts",
      } }));
      assert.equal(git(["add", "--", "CHANGELOG.md", "package.json", "self-host.ts"]).status, 0);
      assert.equal(spawnSync("node", ["self-host.ts"], { cwd: root }).status, 0);
      assert.equal(git(["add", "--", "selfhost.bundle"]).status, 0);
      assert.equal(git(["commit", "-qm", "caller bundle baseline"]).status, 0);
      const env = await prepareWorkflowFixture(root, base);
      const baseHead = git(["rev-parse", "HEAD"]).stdout.trim();
      assert.equal(git(["push", "-q", "origin", "main"]).status, 0);
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const handle = githubHandler([issue(1, "Public issue", "Reviewed public body.")]);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const workflowEnv = {
          ...env, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE,
          POST_IMPORT_SCRIPT: mode === "disabled" ? "" : "self-host:write",
          GENERATED_PATHS: mode === "declared" ? "selfhost.bundle\nsource.snapshot" : mode === "mixed" || mode === "private" ? "selfhost.bundle" : "",
          SECOND_ARTIFACT: mode === "declared" || mode === "mixed" ? "source.snapshot" : "",
          PRIVATE_ARTIFACT_VALUE: mode === "private" ? GH_TOKEN : "",
        };
        const shell = workflowShell(["Validate sync inputs", ...WORKFLOW_IMPORT_SEQUENCE]);
        const result = await executeWorkflow(shell, root, workflowEnv);
        if (mode === "undeclared" || mode === "mixed" || mode === "private") {
          assert.equal(result.code, 1, result.stdout + result.stderr);
          assert.match(result.stdout, mode === "private" ? /github-token-classic/
            : mode === "mixed" ? /Changed path outside sync commit scope: source\.snapshot/
              : /Changed path outside sync commit scope: selfhost\.bundle/);
          assert.ok(!result.stdout.includes(GH_TOKEN) && !result.stderr.includes(GH_TOKEN));
          assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
          assert.ok(!fs.existsSync(env.REVIEW_RECEIPT!));
          return;
        }
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.equal(git(["rev-parse", "HEAD^"]).stdout.trim(), baseHead);
        assert.equal(git(["rev-parse", `origin/${SYNC_BRANCH}`]).stdout, git(["rev-parse", "HEAD"]).stdout);
        assert.deepEqual(remoteRefs(bare), [`refs/heads/${SYNC_BRANCH}`, "refs/heads/main"]);
        const paths = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).stdout.split("\n");
        assert.ok(paths.some(name => /^\.agents\/pm\/issues\/.*\.toon$/.test(name)));
        assert.equal(paths.includes("selfhost.bundle"), mode === "declared");
        assert.equal(paths.includes("source.snapshot"), mode === "declared");
        assert.equal(paths.includes("CHANGELOG.md"), mode === "declared");
        const check = await executeWorkflow("npm run accept:self-host", root, env);
        assert.equal(check.code, mode === "declared" ? 0 : 1, check.stdout + check.stderr);
        if (mode === "disabled") {
          assert.match(check.stderr, /Committed bundle is stale/);
          return;
        }
        assert.equal(git(["show", "HEAD:source.snapshot"]).stdout, git(["show", "HEAD:selfhost.bundle"]).stdout);
        const patch = fs.readFileSync(path.join(base, "pm-github-sync.patch"), "utf8");
        assert.match(patch, /^\+\+\+ b\/selfhost\.bundle$/m);
        assert.match(patch, /^\+\+\+ b\/source\.snapshot$/m);
        const receipt = JSON.parse(fs.readFileSync(path.join(base, "pm-github-final-gate.json"), "utf8")) as { verdict: string; scanned_files: number };
        assert.deepEqual([receipt.verdict, receipt.scanned_files], ["pass", paths.filter(Boolean).length]);
        const toon = await executeWorkflow('pm github gate --diff "$RUNNER_TEMP/pm-github-sync.patch"', root, env);
        assert.equal(toon.code, 0, toon.stdout + toon.stderr);
        assert.match(toon.stdout, /^verdict: "?pass"?$/m);
        const published = git(["rev-parse", "HEAD"]).stdout;
        const repeat = await executeWorkflow(shell, root, { ...workflowEnv, POST_IMPORT_SCRIPT: "must-not-run" });
        assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
        assert.match(repeat.stdout, /already match the pm tracker/);
        assert.equal(git(["rev-parse", "HEAD"]).stdout, published);
        assert.equal(git(["status", "--porcelain"]).stdout, "");
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

for (const attributes of ["missing", "outdated"] as const) {
  for (const registry of ["tracked", "untracked"] as const) {
    workflowTest(`setup artifacts never enter tracker publication: ${attributes} attributes, ${registry} registry`, async () => {
      const { root, base, bare, git } = initSyncRepo();
      const registryPath = ".agents/pm/extensions/.managed-extensions.json";
      const originalAttributes = "# Caller-owned attributes\n*.txt text eol=lf\n";
      const originalRegistry = '{"version":1,"updated_at":"2026-10-01T00:00:00Z","entries":[]}\n';
      try {
        if (attributes === "missing") assert.equal(git(["rm", "--", ".gitattributes"]).status, 0);
        else {
          fs.writeFileSync(path.join(root, ".gitattributes"), originalAttributes);
          assert.equal(git(["add", "--", ".gitattributes"]).status, 0);
        }
        if (registry === "tracked") {
          fs.mkdirSync(path.dirname(path.join(root, registryPath)), { recursive: true });
          fs.writeFileSync(path.join(root, registryPath), originalRegistry);
          assert.equal(git(["add", "-f", "--", registryPath]).status, 0);
        }
        assert.equal(git(["commit", "-qm", "Caller setup baseline"]).status, 0);
        const env = await prepareWorkflowFixture(root, base, () => {
          assert.notEqual(fs.readFileSync(path.join(root, ".gitattributes"), "utf8"), originalAttributes,
            "the real attributes setup must produce a change");
          assert.notEqual(fs.readFileSync(path.join(root, registryPath), "utf8"), originalRegistry,
            "the real extension installation must write its registry");
        });
        assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
        const handle = githubHandler([issue(1, "Public setup regression", "Reviewed public body.")]);
        await withMockGithub((req, res, url, server) => {
          if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
          else handle(req, res, url, server);
        }, async () => {
          const runEnv = { ...env, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE };
          const split = WORKFLOW_IMPORT_SEQUENCE.indexOf("Verify repeat import is a no-op");
          const first = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE.slice(0, split)), root, runEnv);
          assert.equal(first.code, 0, first.stdout + first.stderr);
          const items = fs.readdirSync(path.join(root, ".agents/pm/issues")).filter(file => file.endsWith(".toon")).sort();
          assert.equal(items.length, 1, "the first import must be nonempty");
          const expected = [`.agents/pm/issues/${items[0]}`, `.agents/pm/history/${items[0]!.replace(/\.toon$/, ".jsonl")}`].sort();
          const before = expected.map(file => fs.readFileSync(path.join(root, file)));
          const rest = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE.slice(split)), root, runEnv);
          assert.equal(rest.code, 0, rest.stdout + rest.stderr);
          assert.deepEqual(expected.map(file => fs.readFileSync(path.join(root, file))), before,
            "the identical second import must preserve item and history bytes");
          assert.deepEqual(git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).stdout.trim().split("\n").sort(), expected,
            "publication contains exactly the imported item and its history");
          assert.ok(remoteRefs(bare).includes("refs/heads/" + SYNC_BRANCH));
          if (attributes === "missing") assert.equal(fs.existsSync(path.join(root, ".gitattributes")), false);
          else assert.equal(fs.readFileSync(path.join(root, ".gitattributes"), "utf8"), originalAttributes);
          if (registry === "untracked") assert.equal(fs.existsSync(path.join(root, registryPath)), false);
          else assert.equal(fs.readFileSync(path.join(root, registryPath), "utf8"), originalRegistry);
          assert.equal(git(["status", "--porcelain"]).stdout, "", "setup leaves no publication-tree residue");
        });
      } finally { fs.rmSync(base, { recursive: true, force: true }); }
    });
  }
}

for (const artifact of [".gitattributes", ".agents/pm/extensions/.managed-extensions.json"]) {
  workflowTest(`preexisting setup artifact edits are preserved and refused: ${artifact}`, async () => {
    const { root, base, bare, git } = initSyncRepo();
    const planted = "# Caller change must survive refusal\n";
    try {
      fs.mkdirSync(path.dirname(path.join(root, artifact)), { recursive: true });
      fs.writeFileSync(path.join(root, artifact), planted);
      const helper = workflowShell(["Resolve sync commit scope"]).split("<<'SCOPE'\n")[1]!.split("\nSCOPE")[0]!;
      fs.writeFileSync(path.join(base, "pm-github-sync-scope.sh"), helper);
      for (const staged of [false, true]) {
        if (staged) assert.equal(git(["add", "-f", "--", artifact]).status, 0);
        const result = await executeWorkflow(workflowShell(["Require clean setup artifacts"]), root,
          { ...process.env, ...scopeFixtureEnvironment(base), PM_SYNC_TRACKER: ".agents/pm", RUNNER_TEMP: base });
        assert.equal(result.code, 1, result.stdout + result.stderr);
        assert.match(result.stdout, /Changed path outside sync commit scope/);
        assert.ok(result.stdout.includes(artifact));
        assert.equal(fs.readFileSync(path.join(root, artifact), "utf8"), planted);
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
  workflowTest(`caller edits to setup artifacts still refuse publication: ${artifact}`, async () => {
    const { root, base, bare, git } = initSyncRepo();
    try {
      fs.writeFileSync(path.join(root, "post-import.cjs"), 'require("node:fs").appendFileSync(process.env.ARTIFACT, " ");\n');
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { "plant-artifact": "node post-import.cjs" } }));
      assert.equal(git(["add", "--", "post-import.cjs", "package.json"]).status, 0);
      assert.equal(git(["commit", "-qm", "Caller artifact editor"]).status, 0);
      const env = await prepareWorkflowFixture(root, base);
      const planted = (fs.existsSync(path.join(root, artifact)) ? fs.readFileSync(path.join(root, artifact), "utf8") : "") + " ";
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const handle = githubHandler([issue(1, "Public caller edit regression", "Reviewed public body.")]);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
          PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, POST_IMPORT_SCRIPT: "plant-artifact", ARTIFACT: artifact });
        assert.notEqual(result.code, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /Changed path outside sync commit scope/);
        assert.equal(fs.readFileSync(path.join(root, artifact), "utf8"), planted, "refusal must preserve caller bytes");
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
        assert.equal(fs.existsSync(env.REVIEW_RECEIPT!), false);
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

workflowTest("strict health restores isolated setup artifacts even on failure", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const before = fs.readFileSync(path.join(root, ".gitattributes"));
    const shell = workflowShell(["Verify strict pm health"]).replace("pm health --strict-exit", "pm health --strict-exit\nexit 29");
    const result = await executeWorkflow(shell, root, env);
    assert.equal(result.code, 29, result.stdout + result.stderr);
    assert.deepEqual(fs.readFileSync(path.join(root, ".gitattributes")), before);
    assert.equal(fs.existsSync(path.join(root, ".agents/pm/extensions/.managed-extensions.json")), false);
    assert.equal(git(["diff", "--name-only", "--", ".gitattributes"]).stdout, "");
    assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("workflow packing isolates prepare from the caller tracker in clones and linked worktrees", async () => {
  const { root, base } = initSyncRepo();
  try {
    const clone = path.join(base, "package-clone");
    const worktree = path.join(base, "package-worktree");
    assert.equal(spawnSync("git", ["clone", "--quiet", "--no-hardlinks", repoRoot, clone]).status, 0);
    assert.equal(spawnSync("git", ["-C", clone, "worktree", "add", "--quiet", "--detach", worktree]).status, 0);
    assert.ok(fs.statSync(path.join(clone, ".git")).isDirectory());
    assert.ok(fs.statSync(path.join(worktree, ".git")).isFile());
    const tools = path.join(base, "pack-tools");
    fs.mkdirSync(tools);
    const npm = await executeWorkflow("command -v npm", repoRoot, process.env);
    assert.equal(npm.code, 0, npm.stderr);
    // Exercise npm 10's lifecycle behavior on every npm version: invoke the real
    // package hook before packing. No stub replaces pm or its merge installer.
    fs.writeFileSync(path.join(tools, "npm"), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$PM_PATH" >> "$PACK_PREPARE_RECEIPT"
PATH="$PWD/node_modules/.bin:$PATH" node scripts/prepare-merge-driver.ts >&2
exec '${npm.stdout.trim().replace(/'/g, "'\\''")}' "$@"
`, { mode: 0o755 });
    const receipt = path.join(base, "prepare-receipt");
    const env = { ...process.env, PM_PATH: path.join(root, ".agents", "pm"), PACK_PREPARE_RECEIPT: receipt,
      npm_config_foreground_scripts: "true",
      PATH: tools + path.delimiter + process.env.PATH };
    const before = fs.readFileSync(path.join(root, ".agents", "pm", "settings.json"), "utf8");
    for (const packageRoot of [clone, worktree]) {
      for (const directory of ["node_modules", "dist"]) {
        fs.symlinkSync(path.join(repoRoot, directory), path.join(packageRoot, directory), "dir");
      }
      const packed = await packWorkflowCandidate(packageRoot, base, env);
      assert.equal(packed.code, 0, packed.stderr);
      const [{ filename }] = JSON.parse(packed.stdout) as [{ filename: string }];
      assert.ok(fs.statSync(path.join(base, filename)).size > 0);
      assert.equal(fs.readFileSync(path.join(root, ".agents", "pm", "settings.json"), "utf8"), before);
    }
    assert.deepEqual(fs.readFileSync(receipt, "utf8").trim().split("\n"),
      [clone, worktree].map(packageRoot => path.join(packageRoot, ".agents", "pm")));
    assert.equal(env.PM_PATH, path.join(root, ".agents", "pm"), "caller commands keep their own tracker");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("the executable reusable workflow never publishes each adversarial fixture", async () => {
  const cases = [
    { body: GH_TOKEN, comment: "", rule: "github-token-classic" },
    { body: "clean", comment: GH_TOKEN, rule: "github-token-classic" },
    { body: PERSONAL_EMAIL, comment: "", rule: "email-address" },
    { body: HOME_PATH, comment: "", rule: "absolute-host-path" },
    { body: `accessToken = "${HIGH_ENTROPY_SECRET}"`, comment: "", rule: "high-entropy-assignment" },
    { body: `api_key = "${HIGH_ENTROPY_SECRET}2026-10-05"`, comment: "", rule: "high-entropy-assignment" },
    { body: "xapp-" + "1-" + "A".repeat(36), comment: "", rule: "slack-token" },
    { body: "phone: " + "415" + "555" + "0123", comment: "", rule: "phone-number" },
    { body: "C:" + "/" + "Users/fixture/report.txt", comment: "", rule: "windows-host-path" },
  ];
  for (const fixture of cases) {
    const { root, base, bare, git } = initSyncRepo();
    try {
      const env = await prepareWorkflowFixture(root, base);
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const comments = new Map<number, GhComment[]>([[1, [{ id: 100, body: fixture.comment,
        user: { login: "fixture" }, created_at: "2026-10-01T00:00:00Z" }]]]);
      const issues = [issue(1, "Synthetic issue", fixture.body)];
      const handle = githubHandler(issues, comments);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
          PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
        assert.notEqual(result.code, 0, "the actual shell must stop at the gate");
        assert.ok(result.stdout.includes(fixture.rule), "the expected privacy rule appears in the single failure annotation");
        assert.equal(result.stdout.match(/::error::/g)?.length, 1);
        for (const sensitive of [GH_TOKEN, HIGH_ENTROPY_SECRET, PERSONAL_EMAIL, HOME_PATH]) {
          assert.ok(!result.stdout.includes(sensitive) && !result.stderr.includes(sensitive));
        }
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
        assert.deepEqual(fs.readdirSync(path.join(root, ".agents/pm/issues")).filter(file => file.endsWith(".toon")), [],
          "preflight never writes malicious issue data to an item file");
        assert.ok(!fs.existsSync(env.REVIEW_RECEIPT!), "no review is opened after a gate failure");
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

workflowTest("strict gated sync reports new deferred mirrors in the review and summary after the repeat import", async () => {
  const { root, base, git } = initSyncRepo("strict");
  try {
    const pmRoot = path.join(root, ".agents/pm");
    const local = (await create({ title: "Local delivery", type: "Chore", tags: "gh:acme/widgets#1", createMode: "progressive" }, { pmRoot })).item;
    assert.equal(git(["add", "--", `.agents/pm/chores/${local.id}.toon`, `.agents/pm/history/${local.id}.jsonl`]).status, 0);
    assert.equal(git(["commit", "-qm", "Add a local issue citation"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    const handle = githubHandler([issue(1, "First mirror", null), issue(2, "Second mirror", null)]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async server => {
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env, PM_GITHUB_API_BASE: server.baseUrl });
      assert.equal(result.code, 0, result.stderr + "\n" + result.stdout);
      const items = fs.readdirSync(path.join(root, ".agents/pm/issues")).filter(file => file.endsWith(".toon")).sort();
      assert.equal(items.length, 2);
      const section = "### Needs curation\n\n" + items.map((file, index) =>
        `- \`${file.slice(0, -5)}\` · GitHub issue #${index + 1} · deadline, acceptance_criteria, estimated_minutes, assignee\n`).join("");
      const review = fs.readFileSync(env.REVIEW_RECEIPT!, "utf8");
      assert.ok(review.includes(`### Local items referencing imported issues\n\n- GitHub issue #1 · \`${items[0]!.slice(0, -5)}\` is related to \`${local.id}\`\n`), review);
      assert.ok(review.endsWith(section), review);
      assert.equal(fs.readFileSync(env.GITHUB_STEP_SUMMARY!, "utf8"), section);
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("the executable reusable workflow pushes only a clean import and creates or updates linked reviews", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    for (const file of ["ci.yml", "codeql.yaml"]) fs.writeFileSync(path.join(root, ".github/workflows", file), "on: workflow_dispatch\n");
    fs.writeFileSync(path.join(root, "generate-changelog.cjs"), `const fs = require("node:fs");
const items = fs.readdirSync(".agents/pm/issues").filter(file => file.endsWith(".toon")).sort();
if (items.length !== 1) process.exit(1);
fs.writeFileSync("CHANGELOG.md", "# Changelog\\n- " + items[0] + "\\n");
`);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { "changelog:full": "node generate-changelog.cjs" } }));
    fs.writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n");
    assert.equal(git(["add", "--", ".github/workflows", "generate-changelog.cjs", "package.json", "CHANGELOG.md"]).status, 0);
    assert.equal(git(["commit", "-qm", "caller changelog and dispatchable CI"]).status, 0);
    assert.equal(git(["push", "-q", "origin", "main"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    env.CI_WORKFLOWS = "ci.yml missing.yml\ncodeql.yaml";
    env.PARKED_RUN_URL = "https://example.invalid/actions/runs/123";
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    const handle = githubHandler([{ ...issue(1, "Synthetic issue", "Reviewed public body."), state: "closed", state_reason: "completed", closed_at: "2026-10-02T00:00:00Z" }]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async () => {
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
        PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
      assert.equal(result.code, 0, result.stderr + "\n" + result.stdout);
      assert.deepEqual(remoteRefs(bare), ["refs/heads/" + SYNC_BRANCH, "refs/heads/main"].sort());
      const review = fs.readFileSync(env.REVIEW_RECEIPT!, "utf8");
      assert.doesNotMatch(review, /Needs curation/);
      assert.ok(!fs.existsSync(env.GITHUB_STEP_SUMMARY!));
      assert.match(review, /https:\/\/github\.com\/acme\/widgets\/blob\/main\/\.agents\/pm\/issues\/[^)]+\.toon/);
      // While the PR is open the main link may not resolve yet, so each item
      // also links its proposed version on the sync branch.
      assert.ok(review.includes(`([proposed](https://github.com/acme/widgets/blob/${SYNC_BRANCH}/.agents/pm/issues/`), review);
      assert.match(fs.readFileSync(env.GITHUB_ENV!, "utf8"), /^SYNC_PUBLISHED=true$/m, "subsequent Actions steps see publication success");
      const lease = git(["rev-parse", "HEAD"]).stdout.trim();
      const publishedChangelog = spawnSync("git", ["--git-dir", bare, "show", `${SYNC_BRANCH}:CHANGELOG.md`], { encoding: "utf8" });
      assert.equal(publishedChangelog.status, 0);
      assert.match(publishedChangelog.stdout, /- .*\.toon/);
      const publishedPaths = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).stdout.trim().split("\n");
      assert.ok(publishedPaths.includes("CHANGELOG.md"), "the sync commit includes regenerated changelog output");
      assert.ok(publishedPaths.some(file => /^\.agents\/pm\/issues\/.*\.toon$/.test(file)), "the same sync commit includes tracker items");
      assert.deepEqual(fs.readFileSync(env.REVIEW_ACTIONS! + ".dispatch", "utf8").trim().split("\n"),
        ["ci.yml", "codeql.yaml"].map(file => `workflow run ${file} -R acme/widgets --ref ${SYNC_BRANCH}`));
      assert.match(result.stdout, /::notice::Skipping missing caller workflow: missing.yml/);
      assert.ok(result.stdout.includes(`::notice::A pull-request workflow requires maintainer approval: ${env.PARKED_RUN_URL}`));
      assert.ok(fs.readFileSync(env.REVIEW_ACTIONS! + ".runs", "utf8").includes(`--commit ${lease} --status action_required`));
      // Each Actions job starts from a fresh checkout, without old local journals.
      const nextRoot = path.join(base, "next-work");
      assert.equal(spawnSync("git", ["clone", "--branch", "main", bare, nextRoot], { encoding: "utf8" }).status, 0);
      const nextEnv = await prepareWorkflowFixture(nextRoot, base);
      nextEnv.CI_WORKFLOWS = "ci.yml codeql.yaml";
      assert.equal(spawnSync("git", ["-C", nextRoot, "switch", "-c", SYNC_BRANCH]).status, 0);
      assert.equal(spawnSync("git", ["-C", nextRoot, "config", "user.name", "Fixture"]).status, 0);
      assert.equal(spawnSync("git", ["-C", nextRoot, "config", "user.email", "fixture@users.noreply.github.com"]).status, 0);
      const update = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), nextRoot, { ...nextEnv,
        PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, SYNC_LEASE: lease, OWN_OPEN_PR: "1" });
      assert.equal(update.code, 0, update.stderr + "\n" + update.stdout);
      assert.deepEqual(fs.readFileSync(env.REVIEW_ACTIONS!, "utf8").trim().split("\n"), ["create", "edit"]);
      assert.equal(fs.readFileSync(env.REVIEW_ACTIONS! + ".dispatch", "utf8").trim().split("\n").length, 4,
        "both PR creation and update dispatch caller CI");
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("the caller default branch trunk flows from schedule guard through real Git preparation and review", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    assert.equal(git(["branch", "-m", "trunk"]).status, 0);
    assert.equal(git(["push", "-u", "origin", "trunk"]).status, 0);
    assert.equal(spawnSync("git", ["--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/trunk"]).status, 0);
    assert.equal(git(["push", "origin", "--delete", "main"]).status, 0);
    const fixtureEnv = await prepareWorkflowFixture(root, base);
    assert.equal(git(["push", "origin", "trunk"]).status, 0, "publish the caller dependency setup on its default branch");
    const guardEnv = guardEnvironment(base, { schedule: "17 2 * * *" }, "refs/heads/trunk", "trunk");
    const guarded = await executeWorkflow(workflowShell(["Require caller default branch"]), root, guardEnv);
    assert.equal(guarded.code, 0, guarded.stdout + guarded.stderr);
    const output = fs.readFileSync(guardEnv.GITHUB_OUTPUT!, "utf8").trim().split("=")[1]!;
    assert.equal(output, "trunk", "checkout action receives the guard output");
    assert.match(workflow, /ref: \$\{\{ steps.caller_branch.outputs.branch \}\}/);
    assert.equal(git(["switch", "--detach", output]).status, 0, "checkout the resolved default branch");
    const exported = fs.readFileSync(guardEnv.GITHUB_ENV!, "utf8").trim().split("=")[1]!;
    const env: NodeJS.ProcessEnv = { ...fixtureEnv, DEFAULT_BRANCH: exported };
    const prepared = await executeWorkflow(workflowShell(["Prepare sync branch from default branch"]), root, env);
    assert.equal(prepared.code, 0, prepared.stdout + prepared.stderr);
    assert.equal(git(["branch", "--show-current"]).stdout.trim(), SYNC_BRANCH);
    assert.equal(git(["rev-parse", "HEAD"]).stdout, git(["rev-parse", "origin/trunk"]).stdout);
    const handle = githubHandler([issue(1, "Synthetic trunk issue", "Reviewed public body.")]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async () => {
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
        PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(remoteRefs(bare), ["refs/heads/" + SYNC_BRANCH, "refs/heads/trunk"].sort());
      const prArgs = fs.readFileSync(env.REVIEW_ACTIONS! + ".pr-args", "utf8").trim().split("\n");
      for (const args of prArgs) assert.match(args, /(?:--base trunk|-f base=trunk)(?: |$)/);
      assert.match(prArgs[0]!, /^api repos\/acme\/widgets\/pulls /);
      assert.equal(prArgs.filter(args => /^pr create /.test(args)).length, 1, "create only one proposal");
      assert.match(prArgs.at(-1)!, /^api repos\/acme\/widgets\/pulls /, "retain the verified owned PR number after publication");
      const body = fs.readFileSync(env.REVIEW_RECEIPT!, "utf8");
      assert.match(body, /https:\/\/github\.com\/acme\/widgets\/blob\/trunk\/\.agents\/pm\/issues\/[^)]+\.toon/);
      assert.ok(body.includes("`trunk` is never pushed directly."));
      assert.doesNotMatch(body, /\bmain\b/);
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("the workflow never edits a fork PR sharing the sync branch name", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    const handle = githubHandler([issue(1, "Synthetic issue", "Reviewed public body.")]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async () => {
      // Even if the provider returns a fork with the same branch name, it is not owned.
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
        PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, FORK_OPEN_PR: "7" });
      assert.equal(result.code, 0, result.stderr + "\n" + result.stdout);
      assert.deepEqual(fs.readFileSync(env.REVIEW_ACTIONS!, "utf8").trim().split("\n"), ["create"],
        "the fork PR is never edited; the workflow opens its own review PR instead");
      assert.ok(fs.readFileSync(env.REVIEW_RECEIPT!, "utf8").length > 0);
      assert.deepEqual(remoteRefs(bare), ["refs/heads/" + SYNC_BRANCH, "refs/heads/main"].sort());
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});


/**
 * Replay the full import sequence on a fixture whose tracker already matches
 * GitHub, so the run proposes no change ("no PR is needed").
 *
 * @param prListOverrides - Environment shaping which open PRs the inventory returns.
 * @param changelogState - Optional caller changelog drift to regenerate after a no-op import.
 * @returns The exit code, output, recorded review-PR actions and remote refs.
 */
async function replayNoChangeSequence(prListOverrides: NodeJS.ProcessEnv, changelogState?: "stale" | "absent"): Promise<{
  code: number | null; stdout: string; stderr: string;
  reviewActions: string[] | undefined; refs: string[];
  status: string; changelog: string | undefined; published: boolean;
}> {
  const { root, base, bare, git } = initSyncRepo();
  try {
    // The caller restricts extensions to an explicit list without pm-github, so
    // installing the pinned extension edits settings.json in the checkout.
    const settingsPath = path.join(root, ".agents", "pm", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { extensions: { enabled: string[] } };
    settings.extensions.enabled = ["pm-other"];
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    assert.equal(git(["commit", "-qam", "restrict enabled extensions"]).status, 0);
    if (changelogState) {
      fs.writeFileSync(path.join(root, "generate-changelog.cjs"), 'require("node:fs").writeFileSync("CHANGELOG.md", "# Fresh changelog\\n");\n');
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {
        "changelog:full": "node generate-changelog.cjs",
        ...(changelogState === "stale" ? { "changelog:check": "node -e 'process.exit(23)'" } : {}),
      } }));
      if (changelogState === "stale") fs.writeFileSync(path.join(root, "CHANGELOG.md"), "# Stale changelog\n");
      assert.equal(git(["add", "--", "generate-changelog.cjs", "package.json", ...(changelogState === "stale" ? ["CHANGELOG.md"] : [])]).status, 0);
      assert.equal(git(["commit", "-qm", "caller changelog regeneration fixture"]).status, 0);
    }
    assert.equal(git(["push", "-q", bare, "main"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    assert.notEqual(git(["diff", "--quiet", "--", ".agents/pm/settings.json"]).status, 0, "precondition: install edits settings.json");
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    let result: Awaited<ReturnType<typeof executeWorkflow>> | undefined;
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else githubHandler([])(req, res, url, server);
    }, async () => {
      result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
        PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, ...prListOverrides });
    });
    const actionsPath = env.REVIEW_ACTIONS!;
    return { code: result!.code, stdout: result!.stdout, stderr: result!.stderr,
      reviewActions: fs.existsSync(actionsPath) ? fs.readFileSync(actionsPath, "utf8").trim().split("\n") : undefined,
      refs: remoteRefs(bare), status: git(["status", "--porcelain"]).stdout.trim(),
      changelog: fs.existsSync(path.join(root, "CHANGELOG.md")) ? fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8") : undefined,
      published: fs.readFileSync(env.GITHUB_ENV!, "utf8").includes("SYNC_PUBLISHED=true") };
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

workflowTest("an install-only settings change never reaches the sync commit", async () => {
  const run = await replayNoChangeSequence({});
  assert.equal(run.code, 0, run.stderr + "\n" + run.stdout);
  assert.match(run.stdout, /no PR is needed/);
  assert.equal(run.reviewActions, undefined, "no review PR was created, edited or closed");
  assert.deepEqual(run.refs, ["refs/heads/main"]);
});

workflowTest("a no-change run closes an own open sync PR and exits successfully", async () => {
  const run = await replayNoChangeSequence({ OWN_OPEN_PR: "1" });
  assert.equal(run.code, 0, run.stderr + "\n" + run.stdout);
  assert.match(run.stdout, /no PR is needed/);
  assert.deepEqual(run.reviewActions, ["close"], "the stale own review PR is closed");
  assert.deepEqual(run.refs, ["refs/heads/main"], "a no-change run pushes nothing");
});

workflowTest("a no-change run with only a fork PR sharing the branch name closes nothing", async () => {
  const run = await replayNoChangeSequence({ FORK_OPEN_PR: "7" });
  assert.equal(run.code, 0, run.stderr + "\n" + run.stdout);
  assert.match(run.stdout, /no PR is needed/);
  assert.equal(run.reviewActions, undefined, "a foreign fork PR is never touched");
  assert.deepEqual(run.refs, ["refs/heads/main"]);
});

workflowTest("a no-op import skips a failing caller check, discards changelog drift and closes a stale review", async () => {
  for (const ownPr of [undefined, "1"]) {
    const run = await replayNoChangeSequence({ OWN_OPEN_PR: ownPr }, "stale");
    assert.equal(run.code, 0, run.stderr + "\n" + run.stdout);
    assert.doesNotMatch(run.stdout, /> changelog:check/);
    assert.match(run.stdout, /::notice::.*changelog differs from a fresh regeneration.*changelog:check owns that/);
    assert.equal(run.changelog, "# Stale changelog\n", "restore the committed caller changelog");
    assert.equal(run.status, "", "both index and working tree are clean");
    assert.deepEqual(run.reviewActions, ownPr ? ["close"] : undefined);
    assert.deepEqual(run.refs, ["refs/heads/main"], "the no-op run does not push");
    assert.equal(run.published, false, "the no-op run does not dispatch caller CI");
  }
});

workflowTest("a no-op import discards a newly generated changelog absent from HEAD", async () => {
  const run = await replayNoChangeSequence({}, "absent");
  assert.equal(run.code, 0, run.stderr + "\n" + run.stdout);
  assert.match(run.stdout, /::notice::.*changelog:check owns that/);
  assert.equal(run.changelog, undefined);
  assert.equal(run.status, "");
  assert.equal(run.reviewActions, undefined);
  assert.deepEqual(run.refs, ["refs/heads/main"]);
  assert.equal(run.published, false);
});

test("packed npm and Bun consumers refresh a stale mirror and report its real ID", async () => {
  const { root, base, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const tracker = path.join(root, ".agents/pm");
    const unsafe = "/" + "tmp/fixture-stale";
    const incoming = issue(44, "Updated mirror", "Public replacement");
    const comment = { id: 8, body: "Reviewed GitHub comment", user: { login: "octocat" }, created_at: incoming.created_at };
    const previousBody = composeBody({ ...incoming, body: unsafe }, [comment]);
    const { item } = await createImportMirror({ title: "Previous mirror", type: "Task", tags: "gh:acme/widgets#44", body: previousBody }, { pmRoot: tracker });
    assert.equal(git(["add", ".agents/pm"]).status, 0);
    assert.equal(git(["commit", "-m", "Earlier source body"]).status, 0);
    const reviewedBody = "Public replacement";
    const handle = githubHandler([incoming], new Map([[44, [comment]]]));
    await withMockGithub((req, res, body, baseUrl) => req.url === "/repos/acme/widgets/issues/44"
      ? jsonResponse(res, 200, incoming) : handle(req, res, body, baseUrl), async server => {
      const fixture = { ...env, PM_GITHUB_API_BASE: server.baseUrl };
      const selection = ["acme/widgets", "--issue", "44"];
      const npmArgs = ["--no-install", "pm", "gh-issues", "import", ...selection];
      const bunArgs = ["--bun", fs.realpathSync(PM_BIN), "github", "import", ...selection];
      const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
      const [previewArgs, applyArgs] = [...readme.matchAll(/`pm github import owner\/repo --issue N ([^`]+)`/g)]
        .map(match => match[1]!.split(" "));
      assert.ok(previewArgs && applyArgs, "README must provide both stale-mirror refresh commands");
      const preview = await boundedCli("npx", [...npmArgs, ...previewArgs], root, fixture);
      assert.equal(preview.code, 0, preview.stderr);
      const receipt = JSON.parse(preview.stdout) as { wouldUpdate: number; source_snapshot: string;
        plan: { type: string; previous_type: string; github_comments: { embedded_in_body: number; mirrored_as_annotations: number } }[] };
      assert.equal(receipt.wouldUpdate, 1);
      const [projection] = receipt.plan;
      assert.equal(projection!.type, "Task");
      assert.equal(projection!.previous_type, "Task");
      assert.deepEqual(projection!.github_comments, { embedded_in_body: 1, mirrored_as_annotations: 0 });
      assert.match(receipt.source_snapshot, /^[a-f0-9]{64}$/);
      const boundArgs = [...bunArgs, ...applyArgs.map(arg => arg === "SNAPSHOT" ? receipt.source_snapshot : arg)];
      incoming.body = "Changed after preview";
      const changed = await boundedCli("bun", boundArgs, root, fixture);
      assert.equal(changed.code, 2, changed.stderr);
      assert.match(changed.stderr, /source drift/i);
      assert.equal((await get(item.id, {}, { pmRoot: tracker })).item.body, previousBody);
      incoming.body = reviewedBody;
      const applied = await boundedCli("bun", boundArgs, root, fixture);
      assert.equal(applied.code, 0, applied.stderr);
      assert.match(applied.stdout, /^updated: 1$/m);
      const stored = (await get(item.id, {}, { pmRoot: tracker })).item;
      assert.equal(stored.type, projection!.type);
      assert.equal(stored.body, composeBody(incoming, [comment]));
      incoming.body = unsafe;
      for (const client of [{ cmd: "npx", argv: [...npmArgs, "--json"] }, { cmd: "bun", argv: bunArgs }]) {
        const refusal = await boundedCli(client.cmd, [...client.argv, "--atomic", "--gate", "--dry-run"], root, fixture);
        assert.equal(refusal.code, 1, refusal.stderr);
        assert.ok(refusal.stderr.includes(item.id));
        assert.ok(refusal.stderr.includes("absolute-host-path"));
        assert.ok(!refusal.stderr.includes("github-recovery-plan") && !refusal.stderr.includes(unsafe));
      }
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("packed installed CLI repeats a completed gated import under native Bun within 45 seconds", { timeout: testTime(180_000) }, async () => {
  const { root, base, bare } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const handle = githubHandler([issue(1, "Synthetic issue", "Reviewed public body.")]);
    await withMockGithub(handle, async () => {
      const runEnv = { ...env, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE };
      const first = await executeWorkflow(workflowShell(["Preview GitHub to pm plan", "Gated GitHub to pm import"]), root, runEnv);
      assert.equal(first.code, 0, first.stderr);
      const sourceSnapshot = fs.readFileSync(path.join(env.RUNNER_TEMP!, "pm-github-source-snapshot"), "utf8").trim();
      assert.match(sourceSnapshot, /^[a-f0-9]{64}$/);
      const snapshot = () => ["issues", "history"].flatMap(dir => {
        const folder = path.join(root, ".agents/pm", dir);
        return fs.readdirSync(folder).filter(file => !file.startsWith("_") && /\.(?:toon|jsonl)$/.test(file))
          .sort().map(file => fs.readFileSync(path.join(folder, file), "utf8"));
      });
      const before = snapshot();
      assert.equal(before.length, 2);
      const cli = fs.realpathSync(path.join(root, "node_modules/.bin/pm"));
      for (let repeat = 0; repeat < 3; repeat++) {
        const started = Date.now();
        const result = await boundedCli("bun", ["--bun", cli, "github", "import", "acme/widgets", "--state", "all", "--atomic", "--gate", "--with-comments",
          "--expect-source", sourceSnapshot, "--json"], root, runEnv);
        assert.equal(result.timedOut, false);
        assert.equal(result.signal, null, `native Bun repeat ${repeat + 1} exceeded its unchanged 45s budget: ${result.stderr}`);
        assert.equal(result.code, 0, result.stderr);
        assert.ok(Date.now() - started < 45_000);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
      }
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("gated comment imports reject malformed second HTTP pages before writing", async () => {
  const { root, base, git } = initSyncRepo();
  try {
    for (const badPage of ["not JSON", "{}"] ) {
      await withMockGithub((req, res, _body, baseUrl) => {
        if ((req.url ?? "").includes("page=2")) { res.end(badPage); return; }
        if ((req.url ?? "").includes("/comments")) {
          jsonResponse(res, 200, [{ id: 1, body: "public comment" }], { Link: `<${baseUrl}/repos/acme/widgets/issues/1/comments?page=2>; rel="next"` });
          return;
        }
        jsonResponse(res, 200, [{ ...issue(1, "Public issue", "Public body"), comments: 2 }]);
      }, async server => {
        for (const atomic of [true, false]) {
          await assert.rejects(runGatedImport(root, { gate: true, atomic, "with-comments": true }), /comments for issue #1 could not be read/);
          assert.equal(git(["status", "--porcelain", "--", ".agents/pm"]).stdout.trim(), "");
        }
        assert.equal(server.requests.filter(req => req.url.includes("page=2")).length, 2);
      });
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("gated pre-write input errors carry the command exit code", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-preview-error-"));
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
    const init = spawnSync(PM_BIN, ["--path", path.join(root, ".agents/pm"), "init", "fixture"], {
      ...PM_SPAWN_OPTS, cwd: root, env: { ...PM_SPAWN_OPTS.env, GIT_CEILING_DIRECTORIES: path.dirname(root) },
    });
    assert.equal(init.status, 0, init.stderr);
    await assert.rejects(runImport("acme/widgets", root, parseImportOptions({ gate: true, atomic: true }), {
      resolveToken: () => undefined, fetchIssues: async () => [issue(1, "Public", "Body")],
    }), error => error instanceof CommandError && error.exitCode === 1 && /not inside a Git work tree/.test(error.message));
    assert.deepEqual(fs.readdirSync(path.join(root, ".agents/pm/issues")), []);
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Run the real directory validator and consume its environment file as Actions does. */
async function resolveNpmProject(root: string, base: string, input: string): Promise<{ result: Awaited<ReturnType<typeof executeWorkflow>>; env: NodeJS.ProcessEnv }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_WORKSPACE: root, GITHUB_ENV: path.join(base, "npm-env"),
    GITHUB_PATH: path.join(base, "npm-path"), NPM_PROJECT_DIR: input, POST_IMPORT_SCRIPT: "changelog:full",
    NPM_RECEIPT: path.join(base, "npm-script-receipt") };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "npm_config_allow_scripts") delete env[key];
  const result = await executeWorkflow(workflowShell(["Validate npm project directory"]), root, env);
  if (result.code === 0) {
    const exported = fs.readFileSync(env.GITHUB_ENV!, "utf8");
    assert.match(exported, /^NPM_PROJECT_PATH=[^\r\n]+\n$/);
    env.NPM_PROJECT_PATH = exported.slice("NPM_PROJECT_PATH=".length).trimEnd();
  }
  return { result, env };
}

for (const directory of [".", "tests/oracle"]) {
  workflowTest(`npm-project-dir ${directory === "." ? "default" : "subdirectory"} installs, prepends PATH and runs the caller script in the selected project`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-npm-project-"));
    const root = path.join(base, "work");
    const project = path.join(root, directory);
    fs.mkdirSync(project, { recursive: true });
    const manifest = JSON.stringify({ name: "sync-project", version: "1.0.0", scripts: {
      preinstall: "node -e 'process.exit(88)'",
      "changelog:full": `node -e 'require("node:fs").writeFileSync(process.env.NPM_RECEIPT, process.cwd())' --`,
    } });
    const lock = JSON.stringify({ name: "sync-project", version: "1.0.0", lockfileVersion: 3, requires: true,
      packages: { "": { name: "sync-project", version: "1.0.0", hasInstallScript: true } } });
    fs.writeFileSync(path.join(project, "package.json"), manifest);
    fs.writeFileSync(path.join(project, "package-lock.json"), lock);
    try {
      const defaultInput = /npm-project-dir:\n\s+description:[^\n]+\n\s+type: string\n\s+required: false\n\s+default: "([^"\n]+)"/.exec(workflow);
      assert.ok(defaultInput, "the optional input declares its default");
      assert.match(workflow, /NPM_PROJECT_DIR: \$\{\{ inputs.npm-project-dir \}\}/);
      const { result, env } = await resolveNpmProject(root, base, directory === "." ? defaultInput[1]! : directory);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(env.NPM_PROJECT_PATH, project);
      assert.ok(stepOffset("Checkout caller default branch") < stepOffset("Validate npm project directory"));
      assert.ok(stepOffset("Validate npm project directory") < stepOffset("Setup Node.js"));
      assert.match(workflow, /cache-dependency-path: \|\n\s+\$\{\{ env.NPM_PROJECT_PATH \}\}\/package-lock.json\n\s+\$\{\{ env.NPM_PROJECT_PATH \}\}\/npm-shrinkwrap.json/);
      const install = await executeWorkflow(workflowShell(["Install dependencies"]), root, env);
      assert.equal(install.code, 0, install.stdout + install.stderr);
      assert.equal(fs.readFileSync(env.GITHUB_PATH!, "utf8"), `${project}/node_modules/.bin\n`);
      // npm must ignore the failing lifecycle script and preserve both manifests.
      assert.equal(fs.readFileSync(path.join(project, "package.json"), "utf8"), manifest);
      assert.equal(fs.readFileSync(path.join(project, "package-lock.json"), "utf8"), lock);
      assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
      const scope = path.join(project, "node_modules/@unbrained");
      fs.mkdirSync(scope, { recursive: true });
      fs.symlinkSync(path.join(repoRoot, "node_modules/@unbrained/pm-cli"), path.join(scope, "pm-cli"));
      const post = await executeWorkflow(workflowShell(["Resolve sync commit scope", "Run caller post-import script"]), root,
        { ...env, ...workflowChangelogProbe(path.join(base, "tools"), env.PATH),
          RUNNER_TEMP: base, GITHUB_OUTPUT: path.join(base, "scope-output"), PM_PATH: path.join(root, ".agents/pm") });
      assert.equal(post.code, 0, post.stdout + post.stderr);
      assert.equal(fs.readFileSync(env.NPM_RECEIPT!, "utf8"), project);
      if (directory === ".") {
        // Compare the legacy default's observable files byte for byte.
        const legacyEnv = { ...env, GITHUB_PATH: path.join(base, "legacy-path"), NPM_RECEIPT: path.join(base, "legacy-receipt") };
        const legacy = await executeWorkflow('npm ci --ignore-scripts\nprintf \'%s/node_modules/.bin\\n\' "$GITHUB_WORKSPACE" >> "$GITHUB_PATH"\nnpm run --if-present "$POST_IMPORT_SCRIPT"', root, legacyEnv);
        assert.equal(legacy.code, 0, legacy.stdout + legacy.stderr);
        for (const key of ["GITHUB_PATH", "NPM_RECEIPT"] as const) {
          assert.deepEqual(fs.readFileSync(env[key]!), fs.readFileSync(legacyEnv[key]!));
        }
      } else assert.equal(fs.existsSync(path.join(root, "package.json")), false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

for (const scenario of ["parent", "embedded-parent", "absolute", "missing-package", "missing-directory", "symlink-escape", "symlink-newline-target", "newline", "colon", "empty"] as const) {
  workflowTest(`npm-project-dir refuses ${scenario} before install or environment publication`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pm-github-npm-invalid-"));
    const root = path.join(base, "work");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(root, "empty"));
    fs.writeFileSync(path.join(base, "package.json"), "{}");
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.symlinkSync(base, path.join(root, "escape"), "dir");
    fs.mkdirSync(path.join(root, "canonical\n"));
    fs.mkdirSync(path.join(root, "canonical"));
    fs.writeFileSync(path.join(root, "canonical", "package.json"), "{}");
    fs.symlinkSync("canonical\n", path.join(root, "newline-link"), "dir");
    const inputs = { parent: "..", "embedded-parent": "empty/../", absolute: root,
      "missing-package": "empty", "missing-directory": "absent", "symlink-escape": "escape", "symlink-newline-target": "newline-link",
      newline: ".\nINJECTED=value", colon: "empty:other", empty: "" };
    try {
      const { result, env } = await resolveNpmProject(root, base, inputs[scenario]);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.equal(result.stdout, "::error::npm-project-dir must be a relative path without .. segments, resolve inside the workspace, and contain package.json.\n");
      assert.equal(result.stderr, "");
      assert.equal(fs.existsSync(env.GITHUB_ENV!), false);
      assert.equal(fs.existsSync(env.GITHUB_PATH!), false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

workflowTest("npm-project-dir subdirectory CLI and SDK keep the tracker and publication at the repository root", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const project = path.join(root, "tests", "oracle");
    fs.mkdirSync(project, { recursive: true });
    fs.renameSync(path.join(root, "package.json"), path.join(project, "package.json"));
    fs.renameSync(path.join(root, "node_modules"), path.join(project, "node_modules"));
    // The fixture uses the real pinned CLI/SDK and packed candidate extension.
    env.NPM_PROJECT_PATH = project;
    env.PATH = path.join(project, "node_modules", ".bin") + path.delimiter + env.PATH;
    assert.equal(git(["add", "--", "package.json", "tests/oracle/package.json"]).status, 0);
    assert.equal(git(["commit", "-qm", "nested caller npm project"]).status, 0);
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    const handle = githubHandler([issue(1, "Public nested caller issue", "Reviewed public body.")]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async () => {
      const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root,
        { ...env, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
      assert.equal(result.code, 0, result.stdout + result.stderr + git(["diff", "--", ".gitattributes"]).stdout);
      assert.equal(fs.existsSync(path.join(root, "package.json")), false);
      assert.match(fs.readFileSync(env.GITHUB_ENV!, "utf8"), /^PM_SYNC_TRACKER=\.agents\/pm$/m);
      assert.ok(remoteRefs(bare).includes("refs/heads/" + SYNC_BRANCH));
      const changed = git(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).stdout.trim().split("\n");
      assert.ok(changed.some(file => file.endsWith(".toon")), "a nonempty import was published");
      assert.ok(changed.every(file => file.startsWith(".agents/pm/") || file === "CHANGELOG.md"));
      assert.equal(fs.existsSync(path.join(project, ".agents")), false);
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("workflow input shell accepts numeric same-day pins and refuses floating versions", async () => {
  for (const [version, valid] of [["2026.10.6", true], ["2026.10.6-1", true], ["2026.10.6-12", true], ["latest", false], ["^2026.10.6", false], ["2026.10.6-beta", false], ["2026.10.6-1; true", false]] as const) {
    const result = await executeWorkflow(workflowShell(["Validate sync inputs"]), repoRoot, {
      ...process.env, REPOSITORY: "acme/widgets", CALLING_REPOSITORY: "acme/widgets", SYNC_BRANCH, PM_GITHUB_VERSION: version,
    });
    assert.equal(result.code === 0, valid, version);
    if (!valid) assert.match(result.stdout, /::error::pm-github-version must be an exact numeric version: N\.N\.N or N\.N\.N-N\./);
  }
});

workflowTest("workflow input shell diagnoses a foreign repository and branch outside automation/", async () => {
  for (const [input, value, diagnostic] of [
    ["REPOSITORY", "acme/other", "::error::repository must equal the calling repository (acme/widgets)."],
    ["SYNC_BRANCH", "feature/sync", "::error::sync-branch must start with automation/."],
    ["POST_IMPORT_SCRIPT", "npm run changelog:full", "::error::post-import-script must be an npm script name, not a shell command."],
    ["POST_IMPORT_SCRIPT", "--version", "::error::post-import-script must be an npm script name, not a shell command."],
  ] as const) {
    const result = await executeWorkflow(workflowShell(["Validate sync inputs"]), repoRoot, {
      ...process.env, REPOSITORY: "acme/widgets", CALLING_REPOSITORY: "acme/widgets", SYNC_BRANCH, PM_GITHUB_VERSION: "2026.10.6",
      [input]: value,
    });
    assert.equal(result.code, 1, input);
    assert.ok(result.stdout.includes(diagnostic), result.stdout);
  }
});

workflowTest("workflow credentials stay out of install steps and checkout persistence", () => {
  const steps = workflow.split(/\n      - name: /).slice(1);
  const tokenSteps = steps.filter(step => step.includes("GH_TOKEN:")).map(step => step.split("\n")[0]);
  assert.deepEqual(tokenSteps, ["Require caller default branch", "Validate GitHub access", "Revalidate GitHub blockers (report only)", "Preview GitHub to pm plan", "Gated GitHub to pm import", "Verify repeat import is a no-op", "Commit gated sync changes and open review PR", "Dispatch caller CI and report parked runs", "Confirm caller CI registration and summarize handoff", "Reconcile sync failure tracking issue"]);
  assert.doesNotMatch(workflow.slice(0, stepOffset("Require caller default branch")), /GH_TOKEN:/);
  assert.match(steps.find(step => step.startsWith("Checkout caller default branch"))!, /persist-credentials: false/);
  assert.match(workflowShell(["Install dependencies"]), /npm ci --ignore-scripts/);
  assert.doesNotMatch(workflowShell(["Prepare sync branch from default branch"]), /git fetch|git ls-remote/);
  assert.match(workflowShell(["Commit gated sync changes and open review PR"]), /gh auth setup-git\n\s*git push/);
});

workflowTest("scheduled blocker report warns on clearance, preserves items, and fails on query errors", async () => {
  const { root, base } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    const created = spawnSync(PM_BIN, ["--pm-path", path.join(root, ".agents", "pm"), "create", "task", "Closed upstream blocker", "--blocked-reason", "unbraind/pm-cli#854", "--json"], { ...PM_SPAWN_OPTS, cwd: root, env });
    assert.equal(created.status, 0, created.stderr);
    const id = (JSON.parse(created.stdout) as { id: string }).id;
    assert.ok(id);
    assert.equal(spawnSync(PM_BIN, ["--pm-path", path.join(root, ".agents", "pm"), "update", id, "--status", "blocked"], { ...PM_SPAWN_OPTS, cwd: root, env }).status, 0);
    const itemPath = path.join(root, ".agents", "pm", "tasks", `${id}.toon`);
    const before = fs.readFileSync(itemPath, "utf8");
    for (const [file,expected] of [["issue-854-closed.json", 0], ["graphql-error-data-null.json", 1]] as const) {
      await withMockGithub((_req, res) => jsonResponse(res, 200, fs.readFileSync(path.join(repoRoot, "test", "fixtures", "blockers", file), "utf8")), async server => {
        const result = await executeWorkflow(workflowShell(["Revalidate GitHub blockers (report only)"]), root, { ...env, PM_GITHUB_API_BASE: server.baseUrl });
        assert.equal(result.code, expected, result.stderr);
        if (expected === 0) assert.match(result.stdout, /::warning::GitHub blockers have cleared/);
        else assert.doesNotMatch(result.stdout, /::warning::/);
        assert.equal(fs.readFileSync(itemPath, "utf8"), before);
      });
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});


test("post-import changelog findings and script or caller policy failures block publication", async () => {
  for (const scenario of ["generate-secret", "fail-script", "fail-check", "post-check"]) {
    const { root, base, bare, git } = initSyncRepo();
    try {
      const runsCheck = scenario === "fail-check" || scenario === "post-check";
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {
        "generate-secret": "node generate-secret.cjs", "fail-script": "node -e 'process.exit(19)'",
        ...(runsCheck ? { "changelog:full": "node generate-secret.cjs" } : {}),
        "changelog:check": scenario === "fail-check" ? "node -e 'process.exit(23)'" : "node -e 'console.log(\"caller check ran\")'",
        ...(scenario === "post-check" ? {
          "postchangelog:check": "node -e 'require(\"node:fs\").appendFileSync(\"CHANGELOG.md\", \"Unchecked change\\n\")'",
        } : {}),
      } }));
      fs.writeFileSync(path.join(root, "generate-secret.cjs"),
        'require("node:fs").writeFileSync("CHANGELOG.md", process.env.SYNTHETIC_SECRET + "\\n");\n');
      assert.equal(git(["add", "--", "package.json", "generate-secret.cjs"]).status, 0);
      assert.equal(git(["commit", "-qm", "caller scripts"]).status, 0);
      const env = await prepareWorkflowFixture(root, base);
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const handle = githubHandler([issue(1, "Public issue", "Reviewed public body.")]);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
          PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE,
          POST_IMPORT_SCRIPT: runsCheck ? "changelog:full" : scenario,
          SYNTHETIC_SECRET: runsCheck ? "Public changelog" : GH_TOKEN,
        });
        assert.notEqual(result.code, 0);
        if (scenario === "generate-secret") {
          assert.match(result.stdout + result.stderr, /github-token-classic/);
          assert.ok(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8").includes(GH_TOKEN));
          assert.ok(!result.stdout.includes(GH_TOKEN) && !result.stderr.includes(GH_TOKEN));
          assert.doesNotMatch(result.stdout, /caller check ran/);
        } else if (scenario === "fail-check") {
          assert.equal(result.code, 1);
          assert.match(result.stdout, /::error::Caller changelog policy failed \(npm run changelog:check\)/);
          assert.equal(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), "Public changelog\n");
        } else if (scenario === "post-check") {
          assert.equal(result.code, 1);
          assert.match(result.stdout, /^> (?:\S+ )?postchangelog:check$/m);
          assert.match(result.stdout, /Caller changelog policy modified CHANGELOG.md or tracker files/);
          assert.equal(git(["show", ":CHANGELOG.md"]).stdout, "Public changelog\n");
          assert.equal(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), "Public changelog\nUnchecked change\n");
        } else assert.equal(result.code, 19);
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
        assert.ok(!fs.existsSync(env.REVIEW_RECEIPT!));
        assert.ok(!fs.existsSync(env.REVIEW_ACTIONS! + ".dispatch"));
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

workflowTest("caller post-import changes outside the commit scope fail closed for every Git status class", async () => {
  for (const mode of ["staged", "unstaged", "untracked", "credential", "rename", "multiple"] as const) {
    const { root, base, bare, git } = initSyncRepo();
    try {
      const offending = mode === "multiple" ? ["extra.txt", "second.txt"] : ["extra.txt"];
      fs.writeFileSync(path.join(root, "extra.txt"), "baseline\n");
      fs.writeFileSync(path.join(root, "post-import.ts"), `import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const mode = process.env.SCOPE_TEST_MODE;
if (mode !== "rename") writeFileSync("extra.txt", mode === "credential" ? process.env.SYNTHETIC_SECRET! : "changed\\n");
if (mode === "staged" || mode === "credential") execFileSync("git", ["add", "--", "extra.txt"]);
if (mode === "rename") execFileSync("git", ["mv", "extra.txt", ".agents/pm/extra.txt"]);
if (mode === "multiple") writeFileSync("second.txt", "changed\\n");
`);
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { "post-import-run": "node post-import.ts" } }));
      const baselinePaths = ["package.json", "post-import.ts", ...(mode === "untracked" ? [] : ["extra.txt"])];
      assert.equal(git(["add", "--", ...baselinePaths]).status, 0);
      assert.equal(git(["commit", "-qm", "caller fixture"]).status, 0);
      assert.equal(git(["push", "-q", "origin", "main"]).status, 0);
      if (mode === "untracked") fs.unlinkSync(path.join(root, "extra.txt"));
      const before = spawnSync("git", ["--git-dir", bare, "rev-parse", "main"], { encoding: "utf8" }).stdout;
      const env = await prepareWorkflowFixture(root, base);
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const handle = githubHandler([issue(1, "Public issue", "Reviewed public body.")]);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const result = await executeWorkflow(workflowShell(WORKFLOW_IMPORT_SEQUENCE), root, { ...env,
          PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, POST_IMPORT_SCRIPT: "post-import-run",
          SCOPE_TEST_MODE: mode, SYNTHETIC_SECRET: GH_TOKEN });
        assert.notEqual(result.code, 0, `must reject ${mode}: ${result.stdout}\n${result.stderr}`);
        assert.match(result.stdout, /Changed path outside sync commit scope/);
        for (const file of offending) assert.ok(result.stdout.includes(file), result.stdout);
        assert.ok(!result.stdout.includes(GH_TOKEN) && !result.stderr.includes(GH_TOKEN));
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
        assert.equal(spawnSync("git", ["--git-dir", bare, "rev-parse", "main"], { encoding: "utf8" }).stdout, before);
        assert.ok(!fs.existsSync(env.REVIEW_RECEIPT!));
        assert.ok(!fs.existsSync(env.REVIEW_ACTIONS! + ".dispatch"));
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

workflowTest("publication refuses late changes outside scope or to policy-checked content", async () => {
  for (const mode of ["staged", "unstaged", "untracked", "credential", "tracker-secret", "attributes", "registry"] as const) {
    const { root, base, bare, git } = initSyncRepo();
    try {
      const env = await prepareWorkflowFixture(root, base);
      assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
      const handle = githubHandler([issue(1, "Public issue", "Reviewed public body.")]);
      await withMockGithub((req, res, url, server) => {
        if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
        else handle(req, res, url, server);
      }, async () => {
        const filename = mode === "tracker-secret" ? "CHANGELOG.md" : mode === "unstaged" ? "package.json"
          : mode === "attributes" ? ".gitattributes" : mode === "registry" ? ".agents/pm/extensions/.managed-extensions.json" : "late.txt";
        const mutate = `node -e 'require("node:fs").writeFileSync(process.env.LATE_PATH, process.env.LATE_CONTENT)'\n`
          + (mode === "staged" || mode === "credential" ? 'git add -- "$LATE_PATH"\n' : "");
        // Insert immediately BEFORE the final status check and scan, after link
        // generation, so both the early gate and the commit-step entry pass.
        const lateShell = workflowShell(WORKFLOW_IMPORT_SEQUENCE).replace(
          'verify_changelog_policy\ngate_sync_change\nrestore_sync_setup',
          mutate + 'verify_changelog_policy\ngate_sync_change\nrestore_sync_setup');
        assert.ok(lateShell.includes(mutate), "late injection must execute before the commit gate");
        const result = await executeWorkflow(lateShell, root, { ...env,
          PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE, LATE_PATH: filename,
          LATE_CONTENT: mode === "credential" || mode === "tracker-secret" ? GH_TOKEN : "changed\n" });
        assert.notEqual(result.code, 0, `${mode}: ${result.stdout}\n${result.stderr}`);
        if (mode === "tracker-secret") {
          assert.match(result.stdout + result.stderr, /CHANGELOG.md or tracker files changed after the caller changelog policy check/);
          assert.ok(!result.stdout.includes(GH_TOKEN) && !result.stderr.includes(GH_TOKEN));
          assert.equal(git(["diff", "--cached", "--name-only", "--", "CHANGELOG.md"]).stdout, "");
        }
        else assert.ok(result.stdout.includes(filename), result.stdout);
        assert.deepEqual(remoteRefs(bare), ["refs/heads/main"]);
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
});

workflowTest("restricted commit excludes unrelated staged content even when scope checks are bypassed", async () => {
  const { root, base, bare, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    const handle = githubHandler([issue(1, "Public issue", "Reviewed public body.")]);
    await withMockGithub((req, res, url, server) => {
      if (req.url === "/repos/acme/widgets") jsonResponse(res, 200, { private: false });
      else handle(req, res, url, server);
    }, async () => {
      const shell = workflowShell(WORKFLOW_IMPORT_SEQUENCE).replace(/^\s*check_sync_scope$/gm, "")
        .replace('source /dev/stdin <<< "${verified_scope}"\ngate_sync_change',
          'node -e \'require("node:fs").writeFileSync("extra.txt", "unscanned")\'\ngit add -- extra.txt\nsource /dev/stdin <<< "${verified_scope}"\ngate_sync_change');
      const result = await executeWorkflow(shell, root, { ...env, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
      assert.equal(result.code, 0, result.stderr + "\n" + result.stdout);
      assert.ok(remoteRefs(bare).includes("refs/heads/" + SYNC_BRANCH), "scope-only revert allows publication");
      assert.equal(spawnSync("git", ["--git-dir", bare, "cat-file", "-e", `${SYNC_BRANCH}:extra.txt`]).status, 128,
        "explicit commit pathspec still prevents publication of the unrelated file");
      assert.equal(git(["diff", "--cached", "--name-only", "--", "extra.txt"]).stdout.trim(), "extra.txt");
    });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("post-import script can be overridden or disabled and defaults tolerate an absent script", async () => {
  const { root, base } = initSyncRepo();
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { custom: "node custom.cjs" } }));
    fs.writeFileSync(path.join(root, "custom.cjs"), 'require("node:fs").writeFileSync("CHANGELOG.md", "custom");\n');
    const env = await prepareWorkflowFixture(root, base);
    const shell = workflowShell(["Resolve sync commit scope", "Run caller post-import script"]);
    for (const script of ["changelog:full", "", "custom"]) {
      const result = await executeWorkflow(shell, root, { ...env, POST_IMPORT_SCRIPT: script });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(fs.existsSync(path.join(root, "CHANGELOG.md")), script === "custom");
    }
    assert.equal(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), "custom");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

workflowTest("dispatch handles disabled, invalid, failed, and unpublished caller workflows", async () => {
  const { root, base, git } = initSyncRepo();
  try {
    const env = await prepareWorkflowFixture(root, base);
    fs.mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, ".github/workflows/ci.yml"), "on: workflow_dispatch\n");
    assert.equal(git(["switch", "-c", SYNC_BRANCH]).status, 0);
    assert.equal(git(["push", "-q", "origin", SYNC_BRANCH]).status, 0);
    fs.writeFileSync(env.REVIEW_RECEIPT!, "Existing review");
    const shell = workflowShell(["Dispatch caller CI and report parked runs"]);
    for (const [overrides, expected] of [
      [{ SYNC_PUBLISHED: "false", CI_WORKFLOWS: "ci.yml" }, 0],
      [{ SYNC_PUBLISHED: "true", CI_WORKFLOWS: "" }, 0],
      [{ SYNC_PUBLISHED: "true", CI_WORKFLOWS: "../ci.yml" }, 1],
      [{ SYNC_PUBLISHED: "true", CI_WORKFLOWS: "ci.yml", DISPATCH_STATUS: "23" }, 23],
    ] as const) {
      const result = await executeWorkflow(shell, root, { ...env, ...overrides });
      assert.equal(result.code, expected, result.stderr);
      if (expected !== 23) assert.ok(!fs.existsSync(env.REVIEW_ACTIONS! + ".dispatch"));
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});


for (const adoptCited of [undefined, "false", "true"]) {
  workflowTest(`reusable workflow explicit opt-in ${adoptCited ?? "unset"} governs preview import and repeat`, async () => {
    const { root, base, git } = initSyncRepo();
    try {
      const env = await prepareWorkflowFixture(root, base);
      const pmRoot = path.join(root, ".agents/pm");
      const local = (await create({ type: "Issue", title: "Local completed fix", body: "Issue: https://github.com/acme/widgets/issues/1",
        status: "closed", closeReason: "Completed locally" }, { pmRoot })).item;
      const before = (await get(local.id, {}, { pmRoot })).item;
      assert.equal(git(["add", ".agents/pm"]).status, 0);
      assert.equal(git(["commit", "-qm", "local issue context"]).status, 0);
      const handle = githubHandler([issue(1, "Upstream issue", "Public issue context")]);
      await withMockGithub(handle, async () => {
        const result = await executeWorkflow(workflowShell(["Resolve sync commit scope", "Preview GitHub to pm plan",
          "Gated GitHub to pm import", "Verify repeat import is a no-op"]), root,
        { ...env, ADOPT_CITED: adoptCited, PM_GITHUB_API_BASE: process.env.PM_GITHUB_API_BASE });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const receipt = JSON.parse(fs.readFileSync(path.join(base, "pm-github-import.json"), "utf8")) as { plan: { action: string }[] };
        assert.equal(receipt.plan[0]!.action, "unchanged");
        const actual = (await get(local.id, {}, { pmRoot })).item;
        if (adoptCited === "true") assert.equal(actual.github_url, "https://github.com/acme/widgets/issues/1");
        else assert.deepEqual(actual, before);
        const files = fs.readdirSync(path.join(pmRoot, "issues")).filter(file => file.endsWith(".toon"));
        assert.equal(files.length, adoptCited === "true" ? 1 : 2);
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}

workflowTest("reusable workflow adoption input defaults false and the example retains that default", () => {
  assert.match(workflow, /adopt-cited:\n        description: [^\n]+\n        type: boolean\n        required: false\n        default: false/);
  assert.match(workflow, /ADOPT_CITED: \$\{\{ inputs.adopt-cited \}\}/);
  assert.match(callerExample, /adopt-cited: false/);
});


workflowTest("failed extension installation restores tracked bookkeeping before returning", async () => {
  const { root, base, git } = initSyncRepo();
  const registry = ".agents/pm/extensions/.managed-extensions.json";
  try {
    fs.mkdirSync(path.dirname(path.join(root, registry)), { recursive: true });
    const original = "{\"version\":1,\"entries\":[]}\n";
    fs.writeFileSync(path.join(root, registry), original);
    assert.equal(git(["add", "-f", "--", registry]).status, 0);
    assert.equal(git(["commit", "-qm", "Bookkeeping baseline"]).status, 0);
    const env = await prepareWorkflowFixture(root, base);
    const tools = path.join(base, "failed-install-tools");
    fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tools, "pm"), '#!/usr/bin/env bash\nprintf "changed" > "$PM_SYNC_TRACKER/extensions/.managed-extensions.json"\nexit 29\n', { mode: 0o755 });
    const result = await executeWorkflow(workflowShell(["Install pinned pm-github extension"]), root,
      { ...env, PATH: tools + path.delimiter + env.PATH });
    assert.equal(result.code, 29, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(path.join(root, registry), "utf8"), original);
    assert.equal(git(["status", "--porcelain", "--", registry]).stdout, "");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

importWorkflowCorpus.register();
