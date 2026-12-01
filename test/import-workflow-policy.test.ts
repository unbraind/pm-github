import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@toon-format/toon";
import { close, get, update, getHistoryPath, init, listAllComplete } from "@unbrained/pm-cli/sdk";
import { parseImportOptions, runImport, type GhIssue } from "../index.ts";
import { withIsolatedGithubTracker } from "../refresh.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { packedFixtureEnvironment } from "./helpers/packed-fixture.ts";
import { withMockGithub, jsonResponse } from "./helpers/mock-github-server.ts";

const repo = "fixture/project";
const packageRoot = join(import.meta.dirname, "..");

/** A real tracker with a closed-state evidence policy, optionally scoped to native close. */
async function tracker(t: TestContext, operations?: string[], git = false) {
  const directory = mkdtempSync(join(tmpdir(), "pm-import-policy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (git) execFileSync("git", ["init", "-q", directory]);
  const pmRoot = join(directory, ".agents/pm");
  await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot, cwd: directory, noExtensions: true });
  const policy = { id: "closed-evidence", subject: { statuses: ["closed"], operations }, effect: "refuse",
    rule: { kind: "require_fields", fields: ["resolution"] } };
  writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
  return { directory, pmRoot };
}

/** Return a synthetic source lifetime with no structured resolution. */
function issue(number: number, state: "open" | "closed"): GhIssue {
  return { number, title: `Issue ${number}`, body: "Ordinary report", state, state_reason: state === "closed" ? "completed" : null,
    labels: [], assignee: null, milestone: null, html_url: `https://github.com/${repo}/issues/${number}`,
    created_at: "2026-01-01T10:00:00Z", updated_at: "2026-02-02T10:00:00Z", closed_at: state === "closed" ? "2026-02-02T10:00:00Z" : null };
}

/** Capture documents, audit history, configuration and transaction journals. */
function snapshot(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).filter(file => relative(root, file).split(/[\\/]/)[0] !== "extensions")
    .sort().map(file => [relative(root, file), readFileSync(file, "utf8")]);
}

for (const atomic of [true, false]) {
  test(`${atomic ? "atomic" : "plain"} import preserves source lifecycle under a native close policy`, async t => {
    const { pmRoot } = await tracker(t, ["close"]);
    const issues = [issue(1, "open"), issue(2, "closed")];
    const deps = { resolveToken: () => undefined, fetchIssues: async () => issues };
    const before = snapshot(pmRoot);
    const preview = await runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic, dryRun: true }), deps);
    assert.ok("wouldImport" in preview && preview.wouldImport === 2);
    assert.deepEqual(snapshot(pmRoot), before);
    const first = await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    assert.ok("imported" in first && first.imported === 2 && first.skipped === 0);
    const items = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    for (const source of issues) {
      const row = items.find(row => row.title === source.title)!;
      const { item } = await get(row.id, {}, { pmRoot });
      assert.equal(item.status, source.state);
      assert.equal(Date.parse(item.created_at!), Date.parse(source.created_at));
      assert.equal(item.github_updated_at, source.updated_at);
      assert.equal(item.closed_at, source.closed_at ?? undefined);
      assert.equal(item.completed_at, source.closed_at ?? undefined);
      assert.equal(item.resolution, undefined);
      const operations = readFileSync(getHistoryPath(pmRoot, row.id), "utf8").trim().split("\n").map(line => JSON.parse(line).op);
      assert.ok(operations.includes("import") && !operations.includes("close"));
    }
    const imported = snapshot(pmRoot);
    const repeat = await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    assert.ok("updated" in repeat && repeat.updated === 0 && repeat.imported === 0);
    assert.deepEqual(snapshot(pmRoot), imported);
    await assert.rejects(close(items.find(item => item.title === issues[0]!.title)!.id, "Local close", {}, { pmRoot }), /policy refused close.*resolution/i);
  });
}

test("plain import preflights the entire selection before creating a partial mirror", async t => {
  const { pmRoot } = await tracker(t);
  const before = snapshot(pmRoot);
  await assert.rejects(runImport(repo, pmRoot, parseImportOptions({}), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open"), issue(2, "closed")],
  }), { code: "workflow_policy_refused" });
  assert.deepEqual((await listAllComplete({}, { pmRoot, noExtensions: true })).items, []);
  // Native reads can populate caches on an apply; authors see no new item, audit or journal.
  const authoritative = (files: string[][]) => files.filter(([file]) => !file!.startsWith("runtime/") && !file!.startsWith("search/"));
  assert.deepEqual(authoritative(snapshot(pmRoot)), authoritative(before));
});

test("gated atomic apply refuses a policy-invalid finalization before opening a source transaction", async t => {
  const { pmRoot } = await tracker(t, undefined, true);
  const mutations = (root: string) => snapshot(root).filter(([file]) => !file!.startsWith("runtime/") && !file!.startsWith("search/"));
  const before = mutations(pmRoot);
  await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ gate: true, atomic: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open"), issue(2, "closed")],
  }), { code: "workflow_policy_refused" });
  assert.deepEqual(mutations(pmRoot), before);
});

test("isolated schema reads handle missing settings, shared external inputs and unreadable paths", async t => {
  const directory = mkdtempSync(join(tmpdir(), "pm-schema-inputs-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "tracker");
  mkdirSync(root);
  const file = join(root, "settings.json");
  const read = () => withIsolatedGithubTracker(root, async copy => {
    const path = join(copy, "settings.json");
    return readdirSync(copy).includes("settings.json") ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  });
  assert.equal(await read(), undefined);
  writeFileSync(file, "{}");
  assert.deepEqual(await read(), {});
  const external = join(directory, "external.json");
  writeFileSync(external, "{}");
  const files = { fields: external, types: external, absent: null, blank: "  " };
  writeFileSync(file, JSON.stringify({ schema: { files } }));
  const copied = (await read()).schema.files;
  assert.equal(copied.fields, copied.types);
  assert.notEqual(copied.fields, external);
  assert.equal(copied.absent, null);
  assert.equal(copied.blank, "  ");
  writeFileSync(file, JSON.stringify({ schema: { files: { fields: join(external, "child") } } }));
  await assert.rejects(read(), { code: "ENOTDIR" });
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(withIsolatedGithubTracker(root, async () => undefined), { code: "EISDIR" });
});

test("ordinary preflight preserves a recoverable per-issue skip and still applies the valid update", async t => {
  const { pmRoot } = await tracker(t, ["close"]);
  const existing = issue(1, "open");
  const fetch = (sources: GhIssue[]) => ({ resolveToken: () => undefined, fetchIssues: async () => sources });
  await runImport(repo, pmRoot, parseImportOptions({}), fetch([existing]));
  const options = { type: "UnsupportedFixtureType" };
  const batch = fetch([issue(2, "open"), { ...existing, title: "Accepted update" }]);
  const before = snapshot(pmRoot);
  await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ ...options, gate: true, dryRun: true }), batch), /create failed|planned write/);
  assert.deepEqual(snapshot(pmRoot), before);
  const result = await runImport(repo, pmRoot, parseImportOptions(options), batch);
  assert.ok("updated" in result && result.updated === 1 && result.skipped === 1 && result.imported === 0);
  const rows = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  assert.deepEqual(rows.map(row => row.title), ["Accepted update"]);
});

test("gated preview and independent SDK apply agree for generated source states and policy selectors", async t => {
  let seed = 291;
  const stateCounts: number[] = [];
  const sample = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const operations of [undefined, ["close"], ["import"]]) {
    const { pmRoot } = await tracker(t, operations);
    const sources = Array.from({ length: 3 }, (_, i) => issue(i + 1, (sample() >>> 31) ? "closed" : "open"));
    stateCounts.push(new Set(sources.map(source => source.state)).size);
    const deps = { resolveToken: () => undefined, fetchIssues: async () => sources };
    const allows = async (options: Record<string, boolean>) => {
      try { await runImport(repo, pmRoot, parseImportOptions(options), deps); return true; }
      catch (error) {
        assert.equal((error as { code?: string }).code, "workflow_policy_refused");
        return false;
      }
    };
    const before = snapshot(pmRoot);
    const atomic = await allows({ atomic: true, gate: true, dryRun: true });
    const plain = await allows({ gate: true, dryRun: true });
    assert.deepEqual(snapshot(pmRoot), before);
    assert.equal(plain, atomic);
    assert.equal(await allows({ atomic: true }), atomic);
    assert.equal(atomic, !sources.some(source => source.state === "closed") || operations?.[0] === "close");
  }
  assert.ok(stateCounts.includes(1) && stateCounts.includes(2), "exercise both single-state and mixed-state batches");
});

test("plain and atomic reopen existing mirrors under import policy", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    let source = issue(1, "closed");
    const deps = { resolveToken: () => undefined, fetchIssues: async () => [source] };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const [owner] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
    const policy = { id: "native-reopen", subject: { operations: ["update"], statuses: ["open"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] } };
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
    source = issue(1, "open");
    const before = snapshot(pmRoot);
    const preview = await runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true }), deps);
    assert.ok("wouldUpdate" in preview && preview.wouldUpdate === 1);
    assert.deepEqual(snapshot(pmRoot), before);
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const { item } = await get(owner!.id, {}, { pmRoot });
    assert.equal(item.status, "open");
    assert.equal(item.closed_at, undefined);
    assert.equal(item.completed_at, undefined);
    const events = readFileSync(getHistoryPath(pmRoot, item.id), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.at(-1).op, "import");
  }
});

test("an existing documented resolution admits source closure and survives a no-op repeat", async t => {
  const { pmRoot } = await tracker(t);
  let source = issue(1, "open");
  const deps = { resolveToken: () => undefined, fetchIssues: async () => [source] };
  await runImport(repo, pmRoot, parseImportOptions({}), deps);
  const [owner] = (await listAllComplete({}, { pmRoot, noExtensions: true })).items;
  await update(owner!.id, { resolution: "Verified by the maintainer." }, { pmRoot });
  source = issue(1, "closed");
  const preview = await runImport(repo, pmRoot, parseImportOptions({ dryRun: true, gate: true }), deps);
  assert.ok("wouldUpdate" in preview && preview.wouldUpdate === 1);
  const applied = await runImport(repo, pmRoot, parseImportOptions({}), deps);
  assert.ok("updated" in applied && applied.updated === 1 && applied.imported === 0);
  const beforeRepeat = snapshot(pmRoot);
  const repeat = await runImport(repo, pmRoot, parseImportOptions({}), deps);
  assert.ok("updated" in repeat && repeat.updated === 0 && repeat.imported === 0);
  assert.deepEqual(snapshot(pmRoot), beforeRepeat);
  const { item } = await get(owner!.id, {}, { pmRoot });
  assert.equal(item.resolution, "Verified by the maintainer.");
  assert.equal(item.closed_at, source.closed_at);
});

test("gated previews isolate absolute schema inputs and SDK scaffolding", async t => {
  const { directory, pmRoot } = await tracker(t, ["close"]);
  const file = join(pmRoot, "settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const preview = () => runImport(repo, pmRoot, parseImportOptions({ gate: true, dryRun: true }), {
    resolveToken: () => undefined, fetchIssues: async () => [issue(1, "open")],
  });
  settings.schema.files.fields = join(pmRoot, "schema", "fields.json");
  writeFileSync(file, JSON.stringify(settings));
  const before = snapshot(pmRoot);
  const allow = await preview();
  assert.ok("wouldImport" in allow && allow.wouldImport === 1);
  assert.deepEqual(snapshot(pmRoot), before);
  settings.schema.files.fields = join(directory, "external-fields.json");
  writeFileSync(file, JSON.stringify(settings));
  const missing = await preview();
  assert.ok("wouldImport" in missing && missing.wouldImport === 1);
  assert.ok(!readdirSync(directory).includes("external-fields.json"));
  const external = settings.schema.files.fields;
  const schema = JSON.stringify({ fields: [] });
  writeFileSync(external, schema);
  await withIsolatedGithubTracker(pmRoot, async root => {
    const copy = JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).schema.files.fields;
    assert.notEqual(copy, external);
    assert.equal(readFileSync(copy, "utf8"), schema);
    writeFileSync(copy, "{}");
  });
  assert.equal(readFileSync(external, "utf8"), schema);
  settings.schema.files.fields = directory;
  writeFileSync(file, JSON.stringify(settings));
  await assert.rejects(preview(), /tracker reads require ordinary schema files/i);
});

test("comment-only repeats validate each pending annotation before reporting an unchanged mirror", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const source = issue(1, "open");
    let timestamp = source.updated_at;
    const deps = { resolveToken: () => undefined, fetchIssues: async () => [source],
      fetchIssueComments: async () => [{ id: 17, body: "Source comment", user: { login: "fixture" }, created_at: timestamp }] };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const before = snapshot(pmRoot);
    const preview = () => runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true, "comments-mode": "annotations" }), deps);
    const allowed = await preview();
    assert.ok("wouldUpdate" in allowed && allowed.wouldUpdate === 0);
    assert.deepEqual(snapshot(pmRoot), before);
    timestamp = "invalid";
    await assert.rejects(preview(), /1 planned write\(s\) failed/);
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

test("dependency-only repeats validate the guarded native edge update", async t => {
  for (const atomic of [true, false]) {
    const { pmRoot } = await tracker(t, ["close"]);
    const issues = [{ ...issue(1, "open"), body: "Blocked by #2" }, issue(2, "open")];
    const deps = { resolveToken: () => undefined, fetchIssues: async () => issues };
    await runImport(repo, pmRoot, parseImportOptions({ atomic }), deps);
    const policy = { id: "edge-evidence", subject: { operations: ["update"] }, effect: "refuse",
      rule: { kind: "require_fields", fields: ["resolution"] } };
    writeFileSync(join(pmRoot, "schema/policies.json"), JSON.stringify({ version: 1, enforcement: "refuse", policies: [policy] }));
    const before = snapshot(pmRoot);
    await assert.rejects(runImport(repo, pmRoot, parseImportOptions({ atomic, gate: true, dryRun: true, "link-deps": true }), deps),
      { code: "workflow_policy_refused" });
    assert.deepEqual(snapshot(pmRoot), before);
  }
});

for (const format of ["json", "toon"]) {
  test(`unscoped policy refusal is reported in ${format} before the source tracker changes`, async t => {
    const { directory, pmRoot } = await tracker(t, undefined, true);
    const installed = join(pmRoot, "extensions/pm-github");
    mkdirSync(installed, { recursive: true });
    for (const name of ["dist", "manifest.json", "package.json"]) cpSync(join(packageRoot, name), join(installed, name), { recursive: true });
    symlinkSync(join(packageRoot, "node_modules"), join(installed, "node_modules"), "dir");
    const source = issue(2, "closed");
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url?.includes("/timeline") ? [] :
      request.url === "/graphql" ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } } } } } : [issue(1, "open"), source]), async server => {
      const env = { ...packedFixtureEnvironment(directory, directory), PM_GITHUB_API_BASE: server.baseUrl, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
      const invoke = (atomic: boolean) => boundedCli(process.execPath, [join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js"),
        "--path", pmRoot, ...(format === "json" ? ["--json"] : []), format === "toon" ? "gh-issues" : "github", "import", repo, "--state", "all", "--gate", "--dry-run", ...(atomic ? ["--atomic"] : [])], directory, env);
      const before = snapshot(pmRoot);
      for (const atomic of [true, false]) {
        const result = await invoke(atomic);
        assert.ok(result.code !== null && result.code > 0, result.stdout + result.stderr);
        if (format === "json") {
          const refusal = JSON.parse(result.stderr.slice(result.stderr.indexOf("{")));
          assert.equal(refusal.code, "workflow_policy_refused");
        }
        assert.match(result.stderr, /workflow_policy_refused/);
        assert.match(result.stderr, /closed-evidence.*require_fields.*resolution/);
        assert.deepEqual(snapshot(pmRoot), before);
      }
      const file = join(pmRoot, "schema/policies.json");
      const registry = JSON.parse(readFileSync(file, "utf8"));
      registry.policies[0].subject.operations = ["close"];
      writeFileSync(file, JSON.stringify(registry));
      const scoped = snapshot(pmRoot);
      for (const atomic of [true, false]) {
        const result = await invoke(atomic);
        assert.equal(result.code, 0, result.stderr);
        const plan = (format === "json" ? JSON.parse(result.stdout) : decode(result.stdout)) as { wouldImport: number; source_snapshot: string };
        assert.equal(plan.wouldImport, 2);
        assert.match(plan.source_snapshot, /^[a-f0-9]{64}$/);
        assert.deepEqual(snapshot(pmRoot), scoped);
      }
    });
  });
}
