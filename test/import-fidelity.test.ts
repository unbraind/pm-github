/** Recorded consumer regressions exercised through real temporary PM trackers. */
import { createImportMirror, seedExistingItem } from "./helpers/import-mirror.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { get, create, update, WorkspaceTransactionInterruptedError, deleteItem, readHistorySnapshot, getHistoryPath, listAllComplete, certifyCompleteListResult, commitImportedItem, getItemPath, readSettings, type ItemMetadata } from "@unbrained/pm-cli/sdk";
import { importGithubAtomic, parseImportOptions, runImport, type GhIssue, type PreparedGithubImport, type AtomicImportOptions } from "../index.ts";
import { buildImportFidelity, fetchImportTimeline, importCloseReason, matchImportedIssue, readImportReleases, readImportReleaseChangelog, parseReleaseChangelogBatch, persistImportFidelity, selectImportContextIndex, validateImportLifetime, transactionStepOf } from "../import-fidelity.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";

const root = join(import.meta.dirname, "..");
const fixtures = join(import.meta.dirname, "fixtures/import-fidelity");
const cli = join(root, "node_modules/.bin/pm");
// Re-enable outside the exact pins verified in docs/atomic-finalization-197-recheck.md.
const needsOwnedFinalization = ["2026.11.4", "2026.11.5", "2026.11.6"].includes(JSON.parse(readFileSync(join(root, "node_modules/@unbrained/pm-cli/package.json"), "utf8")).version);
/** Read projected public API fixtures, retaining source lifecycle values verbatim. */
function recorded(name: string): GhIssue { return JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8")) as GhIssue; }
/** Run a bounded command without inheriting the developer's Git identity. */
function command(cwd: string, bin: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
/** Give every scenario an actual Git repository and a real initialized tracker. */
async function tracker(run: (directory: string, pmRoot: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "pm-import-fidelity-"));
  const pmRoot = join(directory, ".agents/pm");
  try {
    command(directory, "git", ["init", "-q", "-b", "main"]);
    command(directory, cli, ["--path", pmRoot, "init", "fixture"]);
    await withEnv({ PM_PATH: pmRoot, PM_AUTHOR: "fixture", GITHUB_TOKEN: "fixture",
      PATH: join(root, "node_modules/.bin") + delimiter + process.env.PATH }, () => run(directory, pmRoot));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
/** Certify complete SDK reads without spawning another CLI for assertions. */
async function listItems(pmRoot: string) {
  const result = await listAllComplete({}, { pmRoot, noExtensions: true });
  certifyCompleteListResult(result);
  return result.items;
}
/** Seed identity metadata through the real SDK without adding import provenance tags. */
async function identityItem(pmRoot: string, fields: Record<string, unknown>) {
  const item = (await create({ title: "Existing local item", type: "Task", status: "in_progress" }, { pmRoot })).item;
  await seedExistingItem(pmRoot, item.id, { metadata: { ...item, ...fields }, body: "Local context" }, "Seed identity fixture");
  return (await get(item.id, {}, { pmRoot })).item;
}
/** Replay recorded REST responses through the normal HTTP importer without SDK mocks. */
async function importing(pmRoot: string, issue: GhIssue, atomic: boolean, dryRun = false, timeline?: unknown[], onTransition?: AtomicImportOptions["onTransition"]) {
  const name = issue.html_url.split("/").slice(3, 5).join("/");
  return withMockGithub((request, response) => {
    if (request.url === "/graphql") jsonResponse(response, 200, timeline ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } : JSON.parse(readFileSync(join(fixtures, `${name.split("/")[1]}-${issue.number}-graphql.json`), "utf8")));
    else if (request.url?.includes("/timeline")) jsonResponse(response, 200, timeline ?? JSON.parse(readFileSync(join(fixtures, `${name.split("/")[1]}-${issue.number}-timeline.json`), "utf8")));
    else jsonResponse(response, 200, [issue]);
  }, async () => {
    const captured = await captureStderr(() => runImport(name, pmRoot,
      parseImportOptions({ state: "all", gate: true, atomic, "dry-run": dryRun }),
      { fetchIssueTimeline: fetchImportTimeline,
        ...(onTransition ? { commitAtomic: (root, repo, entries) => importGithubAtomic(root, repo, entries, { onTransition }) } : {}) }));
    return captured.result as Record<string, unknown>;
  });
}

const lifetime = { number: 7, created_at: "2026-11-24T18:00:00Z", updated_at: "2026-11-24T20:10:57Z", closed_at: "2026-11-24T21:11:02+01:00" };

test("source lifetime skew accepts the inclusive bound across a minute and UTC offset", () => {
  assert.equal(validateImportLifetime(lifetime), Date.parse(lifetime.closed_at));
});

test("source lifetime skew reports invalid instants with a remedy", () => {
  for (const override of [
    { closed_at: "2026-11-24T20:11:02.001Z" }, { closed_at: "2026-11-24T17:59:59Z" },
    { updated_at: "2026-11-24T17:59:59Z", closed_at: null }, { created_at: "2026-11-31T00:00:00Z" },
    { closed_at: "" }, { updated_at: "arbitrary provider text" }, { created_at: 7 as unknown as string, closed_at: undefined },
  ]) {
    const source = { ...lifetime, ...override };
    assert.throws(() => validateImportLifetime(source), (error: Error) => {
      assert.match(error.message, /GitHub issue #7 has an invalid source lifetime/);
      for (const [key, value] of Object.entries(source).filter(([key]) => key.endsWith("_at"))) {
        const expected = value === null || value === undefined ? "absent" : (typeof value !== "string" || !value || value === "arbitrary provider text") ? "<invalid timestamp>" : value;
        assert.ok(error.message.includes(`${key}=${expected}`), error.message);
      }
      assert.doesNotMatch(error.message, /arbitrary provider text/);
      assert.match(error.message, /Check the GitHub issue and retry/);
      return true;
    });
  }
});

test("source lifetime skew preserves both recorded pairs across gated preview, apply and repeat", async () => tracker(async (_directory, pmRoot) => {
  const repo = "fixture/project";
  const sources = ([
    [140, "2026-11-04T00:56:49Z", "2026-11-24T20:10:57Z", "2026-11-24T20:10:59Z"],
    [44, "2026-11-04T00:56:57Z", "2026-11-24T20:10:49Z", "2026-11-24T20:10:51Z"],
  ] as const).map(([number, created_at, updated_at, closed_at]) => ({
    ...recorded("pm-beads-85"), number, title: `Issue ${number}`, body: null,
    html_url: `https://github.com/${repo}/issues/${number}`, created_at, updated_at, closed_at,
  }));
  const sync = async (issues: GhIssue[], dryRun: boolean) => (await captureStderr(() => runImport(repo, pmRoot,
    parseImportOptions({ state: "all", atomic: true, gate: true, "dry-run": dryRun }),
    { fetchIssues: async () => issues, resolveToken: () => undefined }))).result;
  // Preview and apply see the same sampled instants on opposite sides of the bound.
  const withinBound = randomInt(1, 5_001);
  const mixed = sources.map((source, index) => ({
    ...source, closed_at: new Date(Date.parse(source.updated_at) + withinBound + index * 5_000).toISOString(),
  }));
  for (const dryRun of [true, false]) {
    await assert.rejects(sync(mixed, dryRun), /#44 has an invalid source lifetime/);
    assert.deepEqual(await listItems(pmRoot), []);
  }
  const preview = await sync(sources, true);
  assert.deepEqual(await listItems(pmRoot), []);
  const applied = await sync(sources, false);
  assert.equal("imported" in applied && applied.imported, 2);
  assert.ok("plan" in preview && "plan" in applied);
  assert.deepEqual(preview.plan, applied.plan);
  assert.deepEqual(preview.plan?.map(entry => "github_created_at" in entry
    ? [entry.issue, entry.github_created_at, entry.github_updated_at, entry.github_closed_at] : entry),
  sources.map(source => [source.number, source.created_at, source.updated_at, source.closed_at]));
  const items = await listItems(pmRoot);
  assert.equal(items.length, 2);
  for (const source of sources) {
    const item = items.find(item => item.github_number === source.number)!;
    for (const field of ["created_at", "updated_at", "closed_at"] as const) {
      assert.equal(item[`github_${field}`], source[field]);
    }
    assert.equal(item.closed_at, source.closed_at);
  }
  const history = () => items.map(item => readFileSync(getHistoryPath(pmRoot, item.id), "utf8"));
  const before = history();
  const repeated = await sync(sources, false);
  assert.equal("unchanged" in repeated && repeated.unchanged, true);
  assert.deepEqual(await listItems(pmRoot), items);
  assert.deepEqual(history(), before);
}));

for (const atomic of [false, true]) {
  for (const [fixtureIndex, name] of ["pm-beads-85", "pm-brief-135", "pm-brief-84", "pm-context-81", "pm-csv-86", "pm-csv-134", "pm-slack-standup-45"].entries()) {
    if (atomic !== (fixtureIndex % 2 === 1)) continue;
    test(`${name}: ${atomic ? "atomic" : "plain"} import preserves real lifetimes and honest closure wording`, async () => tracker(async (_directory, pmRoot) => {
      const issue = recorded(name);
      const checkRetry = fixtureIndex < 2;
      if (checkRetry) {
        await createImportMirror({ title: "Legacy source snapshot", type: "Issue", status: "closed", closeReason: "Legacy generic closure",
          tags: `gh:${issue.html_url.split("/").slice(3, 5).join("/")}#${issue.number}` }, { pmRoot });
        const beforePreview = (await listItems(pmRoot));
        const preview = await importing(pmRoot, issue, atomic, true);
        const plan = (preview.plan as Array<Record<string, unknown>>)[0]!;
        assert.equal(plan.github_created_at, issue.created_at);
        assert.equal(plan.github_closed_at, issue.closed_at);
        assert.deepEqual((await listItems(pmRoot)), beforePreview);
      }
      await importing(pmRoot, issue, atomic);
      const local = (await listItems(pmRoot))[0]!;
      const item = (await get(local.id!, {}, { pmRoot })).item;
      assert.equal(item.created_at, issue.created_at);
      assert.ok(Date.parse(item.updated_at!) >= Date.parse(issue.updated_at));
      assert.equal(item.closed_at, issue.closed_at);
      assert.equal(item.completed_at, issue.closed_at);
      assert.ok(Date.parse(item.closed_at!) >= Date.parse(item.created_at));
      assert.match(item.close_reason!, /^Closed on GitHub as completed on /);
      if (name === "pm-brief-135") assert.match(item.close_reason!, /closing PR https:\/\/github.com\/unbraind\/pm-brief\/pull\/137/);
      assert.doesNotMatch(item.close_reason!, /fixed|remediated/i);
      assert.equal(item.github_state, "closed");
      assert.equal(item.github_updated_at, issue.updated_at);
      const history = await readHistorySnapshot(getHistoryPath(pmRoot, local.id!), local.id!);
      assert.equal(history.entries.at(-1)!.op, "import");
      if (checkRetry) {
        assert.ok(history.entries.length >= 3, "the older mirror retains its prior history");
      } else {
        assert.deepEqual(history.entries.map(entry => entry.op), ["create", "import"]);
        const closedAtWrites = history.entries.flatMap(entry => entry.patch.filter(patch => patch.path === "/metadata/closed_at" && patch.value !== undefined).map(patch => patch.value));
        assert.deepEqual(closedAtWrites, [issue.closed_at], "a fresh mirror records only the source closure instant");
      }
      if (checkRetry) {
        await importing(pmRoot, issue, atomic);
        assert.equal((await listItems(pmRoot)).length, 1);
        assert.equal((await get(local.id!, {}, { pmRoot })).item.created_at, issue.created_at);
      }
    }));
  }

  test(`pm-csv-72: ${atomic ? "atomic" : "plain"} conflicting GitHub-owned record refreshes state and lifecycle together`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-csv-72");
    const item = (await createImportMirror({ title: issue.title, type: "Issue", status: "open", tags: "gh:unbraind/pm-csv#72" }, { pmRoot })).item;
    const preview = await importing(pmRoot, issue, atomic, true);
    assert.deepEqual(((preview.plan as Array<{ identity: { conflict: unknown } }>)[0]!).identity.conflict,
      { local: "open", github: "closed", rule: "github-source-wins" });
    await importing(pmRoot, issue, atomic);
    const actual = (await get(item.id, {}, { pmRoot })).item;
    assert.equal(actual.status, "closed");
    assert.equal(actual.github_state, "closed");
    assert.equal(actual.github_updated_at, issue.updated_at);
    assert.equal(actual.created_at, issue.created_at);
    const reopened = { ...issue, state: "open" as const, state_reason: "reopened" as const, closed_at: null };
    await importing(pmRoot, reopened, atomic);
    const open = (await get(item.id, {}, { pmRoot })).item;
    assert.equal(open.status, "open");
    assert.equal(open.closed_at, undefined);
    assert.equal(open.completed_at, undefined);
    assert.equal(open.close_reason, undefined);
    assert.equal(open.github_state, "open");
  }));

  test(`pm-linear-134: ${atomic ? "atomic" : "plain"} links an existing provider owner and preserves export identity`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-linear-134");
    const owner = { id: "fixture-owner", description: "[linear] linear_id=fixture-provider-id linear_url=https://linear.app/fixture/issue/ENG-134", title: "Provider owner", type: "Task", status: "in_progress", priority: 2 as const,
      created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-02T00:00:00Z", tags: ["linear"] };
    const seed = { pmRoot, id: owner.id, itemPath: getItemPath(pmRoot, "Task", owner.id),
      document: { metadata: owner, body: "Keep provider context" }, settings: await readSettings(pmRoot),
      author: "fixture", message: "Recorded provider owner", conflictWarningPrefix: "fixture" };
    const committed = await commitImportedItem(seed);
    assert.equal(committed.committed, true);
    const before = (await get(owner.id, {}, { pmRoot })).item;
    assert.deepEqual(await commitImportedItem({ ...seed, document: { ...seed.document, body: "Replacement refused" } }),
      { committed: false, conflictWarning: `fixture:${owner.id}` });
    assert.deepEqual((await get(owner.id, {}, { pmRoot })).item, before);
    await importing(pmRoot, issue, atomic);
    const items = (await listItems(pmRoot));
    assert.equal(items.length, 1);
    const actual = (await get(owner.id, {}, { pmRoot })).item;
    assert.equal(actual.title, "Provider owner");
    assert.equal(actual.status, "in_progress");
    assert.equal(actual.created_at, before.created_at);
    assert.ok(Date.parse(actual.updated_at!) >= Date.parse(before.updated_at!));
    assert.equal(actual.closed_at, undefined);
    assert.ok(actual.tags?.includes("linear"));
    assert.ok(before.tags?.every(tag => actual.tags?.includes(tag)));
    assert.equal(actual.description, before.description);
    const plan = (await importing(pmRoot, issue, atomic, true)).plan as Array<Record<string, unknown>>;
    assert.equal(plan[0]!.action, "unchanged");
    assert.equal((plan[0]!.identity as { via: string }).via, "provider-link");
  }));

  test(`description mentions never adopt or block another issue (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-linear-134");
    const owners = await Promise.all(["Blocked by", "See also"].map(text => identityItem(pmRoot, {
      description: `${text} ${issue.html_url}#issuecomment-1`, body_url: issue.html_url,
      source_description: issue.html_url, unrelated_url: issue.html_url,
    })));
    await importing(pmRoot, issue, atomic);
    const items = await listItems(pmRoot);
    assert.equal(items.length, 3);
    for (const owner of owners) assert.deepEqual((await get(owner.id, {}, { pmRoot })).item, owner);
    const imported = items.find(item => item.github_url === issue.html_url)!;
    assert.equal(imported.status, "closed");
    assert.ok(imported.tags?.includes("gh:unbraind/pm-linear#134"));
  }));

  test(`URL-only GitHub owner refreshes native lifecycle and preserves an unrelated release (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-csv-72");
    const owner = await identityItem(pmRoot, { github_url: issue.html_url, release: "stale-release" });
    const preview = await importing(pmRoot, issue, atomic, true);
    const plan = (preview.plan as Array<{ identity: { via: string; linkOnly: boolean } }>)[0]!;
    assert.equal(plan.identity.via, "github-url");
    await importing(pmRoot, issue, atomic);
    assert.equal((await listItems(pmRoot)).length, 1);
    const actual = (await get(owner.id, {}, { pmRoot })).item;
    assert.equal(actual.status, "closed");
    assert.equal(actual.created_at, owner.created_at);
    assert.equal(actual.closed_at, owner.closed_at);
    assert.equal(actual.completed_at, owner.completed_at);
    assert.equal(actual.title, owner.title);
    assert.equal(actual.release, "stale-release", "a closure without a matching calendar tag preserves the existing release");
    assert.equal(actual.github_link_only, false);
    assert.equal(actual.close_reason, owner.close_reason);
  }));

  test(`explicit native GitHub issue declaration reuses its owner without changing local delivery (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-linear-134");
    const owner = await identityItem(pmRoot, { github_link_only: true, description: `GitHub issue${atomic ? ":" : ""} ${issue.html_url}`, release: "2026.10.8" });
    const preview = await importing(pmRoot, issue, atomic, true);
    const plan = (preview.plan as Array<{ action: string; identity: { via: string } }>)[0]!;
    assert.equal(plan.identity.via, "github-declaration");
    assert.equal(plan.action, "link");
    await importing(pmRoot, issue, atomic);
    const actual = (await get(owner.id!, {}, { pmRoot })).item;
    assert.equal((await listItems(pmRoot)).length, 1);
    for (const key of ["title", "description", "status", "created_at", "closed_at", "completed_at", "release", "body"] as const) assert.deepEqual(actual[key], owner[key]);
    assert.equal(actual.github_state, "closed");
    assert.equal(actual.github_link_only, true);
    await importing(pmRoot, issue, atomic);
    assert.equal((await listItems(pmRoot)).length, 1);
  }));
}

for (const mode of ["plain", "gate", "atomic"] as const) {
  test(`ambiguous later issue refuses the batch before writes (${mode})`, async () => tracker(async (_directory, pmRoot) => {
    const second = { ...recorded("pm-csv-72"), state: "open" as const, closed_at: null };
    const first = { ...second, number: 1, html_url: "https://github.com/unbraind/pm-csv/issues/1", title: "Earlier issue" };
    await identityItem(pmRoot, { github_url: second.html_url });
    await identityItem(pmRoot, { github_url: second.html_url });
    const before = await listItems(pmRoot);
    await assert.rejects(captureStderr(() => runImport("unbraind/pm-csv", pmRoot,
      parseImportOptions({ state: "all", gate: mode === "gate", atomic: mode === "atomic" }),
      { fetchIssues: async () => [first, second], resolveToken: () => undefined })), /multiple existing owners/);
    const after = await listItems(pmRoot);
    assert.deepEqual(after, before);
  }));
}

test("empty filtered gated selections omit plan for preview and apply", async () => tracker(async (_directory, pmRoot) => {
  for (const dryRun of [false, true]) {
    const result = await captureStderr(() => runImport("unbraind/pm-csv", pmRoot,
      parseImportOptions({ gate: true, "dry-run": dryRun, "skip-drafts": true, "include-prs": true }),
      { fetchIssues: async () => [{ ...recorded("pm-csv-72"), draft: true, pull_request: {} }], resolveToken: () => undefined }));
    assert.equal(Object.hasOwn(result.result, "plan"), false);
    assert.equal((await listItems(pmRoot)).length, 0);
  }
}));

test("release changelog batch parsing reads blobs, skips missing entries and stops at truncation", () => {
  const sha = "a".repeat(40);
  const blob = (content: string) => `${sha} blob ${Buffer.byteLength(content)}\n${content}\n`;
  const section = (version: string, entries: string) => `## ${version} - 2026-09-15\n\n### Fixed\n\n${entries}`;
  const output = Buffer.concat([
    Buffer.from("v2026.9.1:CHANGELOG.md missing\n"),
    Buffer.from(blob(`# Changelog\n\n${section("2026.9.15", "- Entry ([pm-context-1](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-1.toon))")}`)),
    Buffer.from(blob(`# Changelog\n\n${section("2026.9.16", "- Fix (pm-context-2) and (https://github.com/unbraind/pm-context/issues/5)")}\n\n${section("2026.9.15", "- Other ([pm-context-3](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-3.toon))")}`)),
    Buffer.from(blob(`# Changelog\n\n${section("2026.9.17", "- Fixed a crash (https://github.com/unbraind/pm-context/issues/7)")}`)),
    Buffer.from(`${sha} blob 4096\npartial`),
  ]);
  // v2026.9.17 is a hand-written changelog (no tracker item link): not pm-managed, so it gets no entry.
  const changelogs = parseReleaseChangelogBatch(output, ["v2026.9.1", "v2026.9.15", "v2026.9.16", "v2026.9.17", "v2026.9.20"]);
  assert.deepEqual([...changelogs.keys()], ["v2026.9.15", "v2026.9.16"]);
  assert.equal(changelogs.get("v2026.9.15")!.has("pm-context-1"), true);
  assert.equal(changelogs.get("v2026.9.16")!.has("pm-context-2"), true);
  assert.equal(changelogs.get("v2026.9.16")!.has("https://github.com/unbraind/pm-context/issues/5"), true);
  assert.equal(changelogs.get("v2026.9.16")!.has("https://github.com/unbraind/pm-context/issues/6"), false);
  // pm-context-3 appears only in v2026.9.16's changelog under an older release's heading, so the 2026.9.16 release does not list it.
  assert.equal(changelogs.get("v2026.9.16")!.has("pm-context-3"), false);
  assert.equal(parseReleaseChangelogBatch(Buffer.alloc(0), ["v2026.9.1"]).size, 0);
  // Zero-padded tags name unpadded pm-changelog headings (pm-ops v2026.12.07 → "## 2026.12.7 - ..."), and the reverse;
  // a padded month must not match a different month (2026.1 vs 2026.10).
  const padded = parseReleaseChangelogBatch(Buffer.concat([
    Buffer.from(blob(`# Changelog\n\n${section("2026.12.7", "- Padded ([pm-context-4](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-4.toon))")}`)),
    Buffer.from(blob(`# Changelog\n\n${section("2026.01.05", "- Unpadded ([pm-context-5](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-5.toon))")}`)),
    Buffer.from(blob(`# Changelog\n\n${section("2026.10.5", "- Other month ([pm-context-6](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-6.toon))")}`)),
  ]), ["v2026.12.07", "v2026.1.5", "v2026.1.05"]);
  assert.equal(padded.get("v2026.12.07")!.has("pm-context-4"), true);
  assert.equal(padded.get("v2026.1.5")!.has("pm-context-5"), true);
  assert.equal(padded.get("v2026.1.05")!.has("pm-context-6"), false);
});

test("the release changelog reader fails closed outside a readable repository", () => {
  const outside = mkdtempSync(join(tmpdir(), "pm-import-fidelity-"));
  try {
    assert.equal(readImportReleaseChangelog(outside, "v2026.9.1"), undefined);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test("release fixture: two actual tags place closures before, between and after their actual dates", async () => tracker(async (directory, pmRoot) => {
  // Import the windows open first so the fixture tags can publish changelogs that list their item ids.
  for (const number of [1, 2, 3]) {
    const open = { ...recorded("pm-context-81"), number, title: `Window ${number}`, state: "open" as const, state_reason: null, closed_at: null,
      html_url: `https://github.com/unbraind/pm-context/issues/${number}` };
    await importing(pmRoot, open, true, false, []);
  }
  const ids = new Map((await listItems(pmRoot)).map(item => [item.title!, item.id!]));
  assert.equal(ids.size, 3);
  const entry = (title: string) => `- ${title} ([${ids.get(title)}](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/${ids.get(title)}.toon))`;
  const changelog = (sections: string[]) => `# Changelog\n\n${sections.join("\n\n")}\n`;
  const section = (version: string, date: string) => `## ${version} - ${date}\n\n### Fixed\n\n${[1, 2, 3].map(number => entry(`Window ${number}`)).join("\n")}`;
  // Both tags' changelogs list every window, so the date windows keep deciding placement.
  writeFileSync(join(directory, "CHANGELOG.md"), changelog([section("2026.9.1", "2026-09-01")]));
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"],
    { GIT_AUTHOR_DATE: "2026-09-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-01T12:00:00Z" });
  command(directory, "git", ["tag", "v2026.9.1"]);
  writeFileSync(join(directory, "CHANGELOG.md"), changelog([section("2026.9.15", "2026-09-15"), section("2026.9.1", "2026-09-01")]));
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"],
    { GIT_AUTHOR_DATE: "2026-09-15T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-15T12:00:00Z" });
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "tag", "-a", "v2026.9.15", "-m", "fixture"], { GIT_COMMITTER_DATE: "2026-09-15T12:00:00Z" });
  const releases = readImportReleases(pmRoot);
  assert.equal(releases.length, 2);
  assert.ok(releases.every(release => release.changelog?.size === 3));
  for (const [number, date, release] of [[1, "2026-08-31T12:00:00Z", "v2026.9.1"], [2, "2026-09-10T12:00:00Z", "v2026.9.15"], [3, "2026-09-16T12:00:00Z", ""]] as const) {
    const issue = { ...recorded("pm-context-81"), number, title: `Window ${number}`, closed_at: date, updated_at: date, html_url: `https://github.com/unbraind/pm-context/issues/${number}` };
    await importing(pmRoot, issue, true, false, []);
    const item = (await get((await listItems(pmRoot)).find(item => item.title === issue.title)!.id!, {}, { pmRoot })).item;
    assert.equal(item.release ?? "", release);
  }
  const payload = JSON.stringify({ items: (await listItems(pmRoot)) });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "2026.9.16" }));
  const result = spawnSync(process.execPath, [join(root, "node_modules/pm-changelog/dist/cli.js"), "--stdin", "--all-release-tags", "--respect-item-release", "--stdout"], { cwd: directory, input: payload, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## (?:v)?2026\.9\.1[\s\S]*Window 1/);
  assert.match(result.stdout, /## (?:v)?2026\.9\.15[\s\S]*Window 2/);
  const unreleased = result.stdout.split(/^## /m)[1]!;
  assert.match(unreleased, /Window 3/);
  assert.doesNotMatch(unreleased, /Window [12]/);
}));

test("a closure after a tag's changelog was cut but before the tag was created lands in the next listing tag", async () => tracker(async (directory, pmRoot) => {
  const issue = { ...recorded("pm-context-81"), number: 9, title: "Cut window", state: "open" as const, state_reason: null, closed_at: null,
    html_url: "https://github.com/unbraind/pm-context/issues/9" };
  await importing(pmRoot, issue, true, false, []);
  const id = (await listItems(pmRoot)).find(item => item.title === issue.title)!.id!;
  const reference = `- ${issue.title} ([${id}](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/${id}.toon))`;
  // Tag A publishes a changelog cut at 02:00Z without the item; the closure follows at 02:59Z, the tag at 03:14Z.
  writeFileSync(join(directory, "CHANGELOG.md"), `# Changelog\n\n## 2026.10.1 - 2026-10-01\n\n### Fixed\n\n- Earlier work ([pm-context-0](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-0.toon))\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "changelog cut"],
    { GIT_AUTHOR_DATE: "2026-10-01T02:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T03:14:00Z" });
  command(directory, "git", ["tag", "v2026.10.1"]);
  writeFileSync(join(directory, "CHANGELOG.md"), `# Changelog\n\n## 2026.10.2 - 2026-10-02\n\n### Fixed\n\n${reference}\n\n## 2026.10.1 - 2026-10-01\n\n### Fixed\n\n- Earlier work ([pm-context-0](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-0.toon))\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "next cut"],
    { GIT_AUTHOR_DATE: "2026-10-02T03:00:00Z", GIT_COMMITTER_DATE: "2026-10-02T03:14:00Z" });
  command(directory, "git", ["tag", "v2026.10.2"]);
  const closed = { ...issue, state: "closed" as const, state_reason: "completed" as const, closed_at: "2026-10-01T02:59:00Z", updated_at: "2026-10-01T02:59:00Z" };
  await importing(pmRoot, closed, true, false, []);
  const item = (await get(id, {}, { pmRoot })).item;
  assert.equal(item.release, "v2026.10.2");
}));

test("an item listed only in an older release section does not claim a later tag", async () => tracker(async (directory, pmRoot) => {
  const open = async (number: number, title: string) => {
    const issue = { ...recorded("pm-context-81"), number, title, state: "open" as const, state_reason: null, closed_at: null,
      html_url: `https://github.com/unbraind/pm-context/issues/${number}` };
    await importing(pmRoot, issue, true, false, []);
    return { issue, id: (await listItems(pmRoot)).find(item => item.title === title)!.id! };
  };
  // The first item ships in tag A's own section, is reopened and closed again after tag A.
  const relisted = await open(16, "Old section window");
  const fresh = await open(17, "New section window");
  const reference = (window: { issue: GhIssue; id: string }) =>
    `- ${window.issue.title} ([${window.id}](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/${window.id}.toon))`;
  writeFileSync(join(directory, "CHANGELOG.md"), `# Changelog\n\n## 2026.10.1 - 2026-10-01\n\n### Fixed\n\n${reference(relisted)}\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "changelog cut"],
    { GIT_AUTHOR_DATE: "2026-10-01T11:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T12:00:00Z" });
  command(directory, "git", ["tag", "v2026.10.1"]);
  // Tag B's cumulative changelog keeps the item in tag A's old section, but its own section lists only the second item.
  writeFileSync(join(directory, "CHANGELOG.md"),
    `# Changelog\n\n## 2026.10.2 - 2026-10-02\n\n### Fixed\n\n${reference(fresh)}\n\n## 2026.10.1 - 2026-10-01\n\n### Fixed\n\n${reference(relisted)}\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "next cut"],
    { GIT_AUTHOR_DATE: "2026-10-02T11:00:00Z", GIT_COMMITTER_DATE: "2026-10-02T12:00:00Z" });
  command(directory, "git", ["tag", "v2026.10.2"]);
  const closedAgain = { ...relisted.issue, state: "closed" as const, state_reason: "completed" as const,
    closed_at: "2026-10-01T13:00:00Z", updated_at: "2026-10-01T13:00:00Z" };
  const closedFresh = { ...fresh.issue, state: "closed" as const, state_reason: "completed" as const,
    closed_at: "2026-10-01T13:00:00Z", updated_at: "2026-10-01T13:00:00Z" };
  await importing(pmRoot, closedAgain, true, false, []);
  await importing(pmRoot, closedFresh, true, false, []);
  const items = new Map((await listItems(pmRoot)).map(item => [item.title!, item]));
  // Only tag B is a candidate (both closures follow tag A); the old section must not claim it for the relisted item.
  assert.equal(items.get("Old section window")!.release ?? "", "");
  assert.equal(items.get("New section window")!.release, "v2026.10.2");
}));

test("a hand-cleared release is not restored by a re-import whose tags never listed the item", async () => tracker(async (directory, pmRoot) => {
  const issue = { ...recorded("pm-context-81"), number: 10, title: "Unlisted window", state: "open" as const, state_reason: null, closed_at: null,
    html_url: "https://github.com/unbraind/pm-context/issues/10" };
  await importing(pmRoot, issue, true, false, []);
  const id = (await listItems(pmRoot)).find(item => item.title === issue.title)!.id!;
  // A tag whose changelog never lists the item used to claim it by date alone.
  writeFileSync(join(directory, "CHANGELOG.md"), `# Changelog\n\n## 2026.10.1 - 2026-10-01\n\n### Fixed\n\n- Earlier work ([pm-context-0](https://github.com/unbraind/pm-context/blob/main/.agents/pm/issues/pm-context-0.toon))\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "changelog cut"],
    { GIT_AUTHOR_DATE: "2026-10-01T02:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T03:14:00Z" });
  command(directory, "git", ["tag", "v2026.10.1"]);
  const closed = { ...issue, state: "closed" as const, state_reason: "completed" as const, closed_at: "2026-10-01T02:59:00Z", updated_at: "2026-10-01T02:59:00Z" };
  await importing(pmRoot, closed, true, false, []);
  let item = (await get(id, {}, { pmRoot })).item as ItemMetadata & { body: string };
  assert.equal(item.release ?? "", "");
  // Simulate the pre-fix import pinning the wrong tag, then a workaround PR clearing it by hand.
  await seedExistingItem(pmRoot, id, { metadata: { ...item, release: "v2026.10.1" }, body: item.body ?? "" }, "Seed wrong release");
  item = (await get(id, {}, { pmRoot })).item as ItemMetadata & { body: string };
  await seedExistingItem(pmRoot, id, { metadata: { ...item, release: undefined }, body: item.body ?? "" }, "Clear release by hand");
  const historyPath = getHistoryPath(pmRoot, id);
  const before = readFileSync(historyPath, "utf8");
  await importing(pmRoot, closed, true, false, []);
  item = (await get(id, {}, { pmRoot })).item as ItemMetadata & { body: string };
  assert.equal(item.release ?? "", "");
  assert.equal(readFileSync(historyPath, "utf8"), before);
}));

test("tags without a pm-managed CHANGELOG.md keep the date rule", async () => tracker(async (directory, pmRoot) => {
  assert.deepEqual(readImportReleases(pmRoot), []);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"],
    { GIT_AUTHOR_DATE: "2026-09-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-01T12:00:00Z" });
  command(directory, "git", ["tag", "v2026.9.1"]);
  const releases = readImportReleases(pmRoot);
  assert.equal(releases.length, 1);
  assert.equal(releases[0]!.changelog, undefined);
  const issue = { ...recorded("pm-context-81"), number: 11, title: "No changelog window", closed_at: "2026-08-31T12:00:00Z", updated_at: "2026-08-31T12:00:00Z",
    html_url: "https://github.com/unbraind/pm-context/issues/11" };
  await importing(pmRoot, issue, true, false, []);
  const item = (await get((await listItems(pmRoot)).find(item => item.title === issue.title)!.id!, {}, { pmRoot })).item;
  assert.equal(item.release, "v2026.9.1");
}));

test("a hand-written CHANGELOG.md without tracker item links keeps the date rule", async () => tracker(async (directory, pmRoot) => {
  writeFileSync(join(directory, "CHANGELOG.md"), `# Changelog\n\n## 2026.9.1\n\n- Fixed a crash (#3)\n`);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "CHANGELOG.md"]);
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"],
    { GIT_AUTHOR_DATE: "2026-09-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-01T12:00:00Z" });
  command(directory, "git", ["tag", "v2026.9.1"]);
  const releases = readImportReleases(pmRoot);
  assert.equal(releases.length, 1);
  assert.equal(releases[0]!.changelog, undefined);
  const issue = { ...recorded("pm-context-81"), number: 15, title: "Hand-written changelog window", closed_at: "2026-08-31T12:00:00Z", updated_at: "2026-08-31T12:00:00Z",
    html_url: "https://github.com/unbraind/pm-context/issues/15" };
  await importing(pmRoot, issue, true, false, []);
  const item = (await get((await listItems(pmRoot)).find(item => item.title === issue.title)!.id!, {}, { pmRoot })).item;
  assert.equal(item.release, "v2026.9.1");
}));

test("candidate tags' changelogs are read lazily, at most once per batch", async () => tracker(async (directory, pmRoot) => {
  for (const [date, tag] of [["2026-08-01T12:00:00Z", "v2026.8.1"], ["2026-09-01T12:00:00Z", "v2026.9.1"], ["2026-09-15T12:00:00Z", "v2026.9.15"]] as const) {
    command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    command(directory, "git", ["tag", tag]);
  }
  const changelogs = new Map([["v2026.8.1", new Set(["pm-context-8"])], ["v2026.9.1", new Set(["pm-context-9", "https://github.com/unbraind/pm-context/issues/12"])], ["v2026.9.15", new Set(["pm-context-13"])]]) as Map<string, ReadonlySet<string>>;
  const readTags: string[] = [];
  const releases = readImportReleases(pmRoot, (_root, tag) => {
    readTags.push(tag);
    return changelogs.get(tag);
  });
  assert.deepEqual(readTags, []);
  // Several issues share one batch: each candidate tag is read when first evaluated as a candidate, then memoized.
  for (const [number, itemId, release] of [[9, "pm-context-9", "v2026.9.1"], [12, undefined, "v2026.9.1"], [13, "pm-context-13", "v2026.9.15"], [14, "pm-context-14", ""]] as const) {
    const issue = { ...recorded("pm-context-81"), number, title: `Cache ${number}`, closed_at: "2026-08-31T12:00:00Z", updated_at: "2026-08-31T12:00:00Z",
      html_url: `https://github.com/unbraind/pm-context/issues/${number}` };
    assert.equal(buildImportFidelity(issue, releases, [], itemId).github_release, release);
  }
  // A closure after the first candidate evaluates only the later tag; both are already memoized.
  const late = { ...recorded("pm-context-81"), number: 16, title: "Cache late", closed_at: "2026-09-10T12:00:00Z", updated_at: "2026-09-10T12:00:00Z",
    html_url: "https://github.com/unbraind/pm-context/issues/16" };
  assert.equal(buildImportFidelity(late, releases, [], "pm-context-16").github_release, "");
  // Only candidate tags were read — v2026.8.1 predates every closure — and each at most once across the batch.
  assert.deepEqual(readTags, ["v2026.9.1", "v2026.9.15"]);
}));

test("identity keeps nested GitHub links as references, accepts provider back-links and refuses competing owners", () => {
  const issue = recorded("pm-linear-134");
  for (const provider of ["linear", "jira", "ado"]) {
    const value = matchImportedIssue([{ id: "owner", [`${provider}_url`]: "https://linear.app/fixture/issue/ENG-134" }], issue);
    assert.equal(value.item?.id, "owner");
    assert.equal(value.linkOnly, true);
    assert.equal(matchImportedIssue([{ id: "owner", tags: [`${provider}:fixture`], external_links: [{ url: "https://linear.app/fixture/issue/ENG-134" }] }], issue).item?.id, "owner");
    assert.equal(matchImportedIssue([{ id: "owner", [`${provider}_id`]: "fixture", url: "https://linear.app/fixture/issue/ENG-134" }], issue).item?.id, "owner");
  }
  assert.equal(matchImportedIssue([{ id: "owner", description: "[linear] linear_id=fixture linear_url=https://linear.app/fixture/issue/ENG-134" }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", description: "Jira EX-134: https://linear.app/fixture/issue/ENG-134" }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", body: "ado_id=134 ado_url=https://linear.app/fixture/issue/ENG-134" }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", ado_id: 134, provenance: { url: issue.html_url } }], issue).item, undefined);
  assert.equal(matchImportedIssue([{ id: "owner", github_url: `${issue.html_url}?view=all#issuecomment-1` }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", external_links: [{ url: issue.html_url }] }], issue).item, undefined);
  assert.equal(matchImportedIssue([{ id: "owner", GitHubURL: issue.html_url }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", provenance: { provider: "pm-linear", url: "https://linear.app/fixture/issue/ENG-134" } }], issue).item?.id, "owner");
  assert.equal(matchImportedIssue([{ id: "owner", provider: "pm-jira", external_url: "https://bugs.example.test/EX-1" }], { ...issue, body: "Mirrored from https://bugs.example.test/EX-1" }).item?.id, "owner");
  const githubOwner = { id: "github-owner", tags: ["gh:unbraind/pm-linear#134", "linear:documentation"], github_url: issue.html_url,
    github_link_only: false, body: "Example: [linear] linear_id=sample linear_url=https://linear.app/fixture/issue/ENG-134",
    linear_id: null, jira_url: "", ado_key: "   ", linear_status: "open", source: undefined };
  assert.equal(matchImportedIssue([githubOwner], issue, githubOwner).linkOnly, false);
  const documentation = { ...githubOwner, source: "https://docs.example.test/?provider=linear" };
  assert.equal(matchImportedIssue([documentation], issue, documentation).linkOnly, false);

  const adopted = { ...githubOwner, description: "[linear] linear_id=fixture linear_url=https://linear.app/fixture/issue/ENG-134" };
  assert.equal(matchImportedIssue([adopted], issue, adopted).linkOnly, true);


  assert.equal(matchImportedIssue([{ id: "unrelated", links: `${issue.html_url}0` }], issue).item, undefined);
  assert.equal(matchImportedIssue([{ id: "one", links: issue.html_url }, { id: "two", links: issue.html_url }], issue).item, undefined);
});

test("citation opt-out excludes prose while retaining structured identity matching", () => {
  const issue = recorded("pm-linear-134");
  const references = ["one", "two"].map(id => ({ id, description: `Blocked by ${issue.html_url}#issuecomment-1`,
    body: issue.html_url, source_description: issue.html_url, unrelated_url: issue.html_url }));
  assert.doesNotThrow(() => matchImportedIssue(references, issue, undefined, false));
  assert.deepEqual(matchImportedIssue(references, issue, undefined, false), { item: undefined, linkOnly: false, via: "new", citation_candidates: [{ id: "one", reason: "missing_intent" }, { id: "two", reason: "missing_intent" }] });
  const owner = { id: "owner", github_url: issue.html_url };
  assert.equal(matchImportedIssue([...references, owner], issue).item, owner);
  assert.throws(() => matchImportedIssue([owner, { ...owner, id: "competitor" }], issue), /multiple existing owners/);
});

test("identity classifies URL-only GitHub owners for lifecycle refresh", () => {
  const issue = recorded("pm-csv-72");
  const owner = { id: "owner", github_url: issue.html_url };
  assert.deepEqual(matchImportedIssue([owner], issue), { item: owner, linkOnly: false, via: "github-url" });
  assert.equal(matchImportedIssue([{ ...owner, github_link_only: true }], issue).linkOnly, true);
});

test("closure evidence ignores unrelated links, honors latest closure commits and preserves every state reason", () => {
  const issue = recorded("pm-beads-85");
  const commit = "a".repeat(40);
  const foreign = { event: "closed", created_at: issue.closed_at, commit_id: "a".repeat(40), commit_url: `https://api.github.com/repos/example/fix/commits/${"a".repeat(40)}` };
  assert.match(importCloseReason(issue, [foreign]), /closing commit https:\/\/github.com\/example\/fix\/commit\//);
  assert.match(importCloseReason(issue, [{ ...foreign, commit_url: "https://example.invalid/commit" }]), /unbraind\/pm-beads\/commit\//);
  assert.match(importCloseReason(issue, [{ ...foreign, commit_id: "b".repeat(40) }]), /unbraind\/pm-beads\/commit\//);

  assert.match(importCloseReason(issue, [{ event: "closed", created_at: issue.closed_at, commit_id: commit }]), /closing commit .*\/commit\/a{40}/);
  assert.match(importCloseReason(issue, [{ event: "connected", created_at: issue.closed_at, url: "https://github.com/unbraind/pm-beads/pull/1" }]), /linked PR/);
  assert.doesNotMatch(importCloseReason(issue, [{ event: "closed", created_at: issue.created_at, commit_id: commit }, null]), /closing commit/);
  for (const state_reason of ["not_planned", "duplicate", "completed", "reopened", null] as const) {
    assert.ok(buildImportFidelity({ ...issue, state_reason }, [], []).github_close_reason.includes(state_reason ?? "unspecified"));
  }
  assert.throws(() => buildImportFidelity({ ...issue, closed_at: "2000-01-01T00:00:00Z" }, [], []), /invalid source lifetime/);
});

test("closure evidence accepts forward skew and never borrows an older closure generation", async () => {
  const issue = recorded("pm-beads-85");
  const timestamp = (delta: number) => new Date(Date.parse(issue.closed_at!) + delta).toISOString();
  const commit = "d".repeat(40);
  const rest = { event: "closed", created_at: timestamp(1000), commit_id: commit };
  const graph = { __typename: "ClosedEvent", createdAt: timestamp(1000),
    closer: { url: "https://github.com/example/project/pull/42", title: "Current fix" } };
  assert.match(importCloseReason(issue, [rest]), /closing commit/);
  assert.match(importCloseReason(issue, [graph]), /closing PR .*42/);
  assert.match(importCloseReason(issue, [{ ...rest, created_at: timestamp(5000) }]), /closing commit/);
  for (const delta of [-1000, 5001]) {
    assert.doesNotMatch(importCloseReason(issue, [{ ...rest, created_at: timestamp(delta) }, { ...graph, createdAt: timestamp(delta) }]), /closing (commit|PR)/);
  }
  // Reverse chronological input still selects the newest candidate; null closers
  // on that candidate cannot borrow a commit or PR from an earlier generation.
  const latestRest = { ...rest, created_at: timestamp(2000), commit_id: null };
  const latestGraph = { ...graph, createdAt: timestamp(2000), closer: null };
  assert.doesNotMatch(importCloseReason(issue, [latestRest, rest, latestGraph, graph]), /closing (commit|PR)/);
  assert.match(importCloseReason(issue, [latestRest, rest, graph]), /closing PR .*42/);
  assert.doesNotMatch(importCloseReason(issue, [{ event: "closed" }, { ...rest, created_at: "invalid" },
    { ...graph, createdAt: "invalid" }]), /closing (commit|PR)/);
  assert.doesNotMatch(importCloseReason({ ...issue, closed_at: null }, [rest, graph]), /closing (commit|PR)/);
  for (const events of [[rest], [latestRest, rest], [{ ...rest, created_at: timestamp(-1000) }], [{ ...rest, commit_id: "bad" }],
    [null, [], 1, { ...rest, event: "referenced" }]]) {
    let graphRequests = 0;
    await withMockGithub((request, response) => {
      if (request.url === "/graphql") {
        graphRequests++;
        jsonResponse(response, 200, { data: { repository: { issue: { timelineItems: {
          nodes: [graph], pageInfo: { hasNextPage: false, endCursor: null },
        } } } } });
      } else jsonResponse(response, 200, events);
    }, async () => {
      const timeline = await fetchImportTimeline(issue, "example/project", "fixture");
      assert.equal(graphRequests, events[0] === rest ? 0 : 1);
      assert.match(importCloseReason(issue, timeline), events[0] === rest ? /closing commit/ : /closing PR .*42/);
    });
  }
});

test("timeline transport paginates REST and GraphQL, rejects unavailable or malformed evidence", async () => {
  const issue = recorded("pm-beads-85");
  assert.deepEqual(await fetchImportTimeline({ ...issue, state: "open" }, "example/project"), []);
  await withMockGithub((request, response, body, base) => {
    if (request.url === "/graphql") {
      const parsed = JSON.parse(body) as { variables: { cursor: string | null } };
      jsonResponse(response, 200, { data: { repository: { issue: { timelineItems: {
        nodes: parsed.variables.cursor ? [{ __typename: "ClosedEvent", createdAt: issue.closed_at, closer: null }] : [],
        pageInfo: { hasNextPage: !parsed.variables.cursor, endCursor: "next" },
      } } } } });
    } else jsonResponse(response, 200, [], request.url?.includes("page=2") ? {} : { Link: `<${base}/timeline?page=2>; rel="next"` });
  }, async server => {
    assert.equal((await fetchImportTimeline(issue, "example/project", "fixture")).length, 1);
    assert.equal(server.requests.length, 4);
  });
  await withMockGithub((_request, response) => jsonResponse(response, 200, [{ event: "closed", created_at: issue.closed_at, commit_id: "b".repeat(40) }]), async server => {
    assert.equal((await fetchImportTimeline(issue, "example/project", "fixture")).length, 1);
    assert.equal(server.requests.length, 1);
  });
  for (const [status, payload, expected] of [[201, [], /Could not read/], [404, [], /HTTP 404/], [200, {}, /Invalid closure/]] as const) {
    await withMockGithub((_request, response) => jsonResponse(response, status, payload), async () => {
      await assert.rejects(fetchImportTimeline(issue, "example/project"), expected);
    });
  }
  await withMockGithub((_request, response) => { response.writeHead(200); response.end("invalid"); }, async () => {
    await assert.rejects(fetchImportTimeline(issue, "example/project"), /not valid JSON/);
  });
  await withMockGithub((_request, response) => jsonResponse(response, 200, []), async () => {
    assert.deepEqual(await fetchImportTimeline(issue, "example/project"), []);
  });
  for (const data of [{}, { repository: {} }, { repository: { issue: { timelineItems: { nodes: null } } } },
    { repository: { issue: { timelineItems: { nodes: [], pageInfo: {} } } } }]) {
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url === "/graphql" ? { data } : []), async () => {
      await assert.rejects(fetchImportTimeline({ ...issue, pull_request: {} }, "example/project", "fixture"), /Invalid GraphQL/);
    });
  }
});

test("closure and identity edge cases retain exact evidence rather than inventing fixes", () => {
  const issue = recorded("pm-beads-85");
  const commit = "c".repeat(40);
  for (const closer of [{ url: `https://github.com/example/project/commit/${commit}`, messageHeadline: "Repair parser" },
    { url: "https://github.com/example/project/pull/5" }]) {
    assert.match(importCloseReason(issue, [{ __typename: "ClosedEvent", createdAt: issue.closed_at, closer }]), /closing (PR|commit)/);
    assert.match(importCloseReason(issue, [{ __typename: "ConnectedEvent", createdAt: issue.created_at, subject: closer }]), /linked (PR|commit)/);
  }
  assert.doesNotMatch(importCloseReason(issue, [{ createdAt: issue.closed_at, __typename: "UnknownEvent", closer: {} },
    { createdAt: issue.closed_at, __typename: "ClosedEvent", closer: { url: "https://example.invalid/unrelated" } },
    ...[{}, "value", { url: 1 }].map(closer => ({ createdAt: issue.closed_at, __typename: "ClosedEvent", closer })),
    { event: "closed", created_at: issue.closed_at, commit_id: "bad" },
    ...[{}, { url: 1 }, { url: "https://example.invalid/unrelated" }].map(fields => ({ event: "connected", created_at: issue.closed_at, ...fields })),
    [], 1, null]), /closing/);
  assert.match(importCloseReason({ ...issue, closed_at: null, state_reason: null }, []), /unspecified on an unknown date/);
  for (const override of [{ created_at: "bad" }, { updated_at: "bad" }, { updated_at: "2000-01-01" }, { closed_at: "bad" }, { closed_at: "2099-01-01" },
    // Date parsing would roll impossible or free-form dates forward; the
    // source-lifetime gate must refuse them instead of importing a moment
    // that never existed.
    { created_at: "2026-02-30T00:00:00Z" }, { updated_at: "2027-02-29T12:00:00Z" }, { closed_at: "February 31, 2026" }, { created_at: "2/31/2026" }]) {
    assert.throws(() => buildImportFidelity({ ...issue, ...override }, [], []), /invalid source lifetime/);
  }
  // A real leap day stays importable: the gate rejects impossible dates, not
  // rare ones.
  assert.match(buildImportFidelity({ ...issue, created_at: "2028-02-29T00:00:00Z", updated_at: "2028-03-01T00:00:00Z", closed_at: null }, [], []).github_created_at, /^2028-02-29/);
  assert.equal(buildImportFidelity({ ...issue, closed_at: null }, [], []).github_closed_at, "");
  assert.equal(buildImportFidelity({ ...issue, state: "open", state_reason: null }, [], []).github_state_reason, "unspecified");
  const tagged = { id: "tagged", tags: ["gh:unbraind/pm-beads#85"] };
  assert.equal(matchImportedIssue([tagged], issue, tagged).linkOnly, false);
  assert.equal(matchImportedIssue([{ id: "tagged", github_link_only: true, github_url: issue.html_url }], issue, tagged).linkOnly, true);
  assert.equal(matchImportedIssue([{ id: "provider", github_url: issue.html_url, tags: ["jira:EX-1"] }], issue).via, "github-url");
  assert.equal(matchImportedIssue([{ links: [issue.html_url] }, { id: "other", github_url: undefined, ado_url: undefined }], { ...issue, body: null }).item, undefined);
  assert.deepEqual(readImportReleases(tmpdir()), []);
});

test("finalization appends history, is a true no-op on retry, restores files on append failure and releases locks", async () => tracker(async (_directory, pmRoot) => {
  const item = (await createImportMirror({ title: "Finalize fixture", type: "Task", tags: "gh:unbraind/pm-beads#85" }, { pmRoot })).item;
  const fidelity = buildImportFidelity({ ...recorded("pm-beads-85"), state: "open", closed_at: null }, [], []);
  const shortId = item.id.slice((await readSettings(pmRoot)).id_prefix.length);
  await persistImportFidelity(pmRoot, shortId, fidelity, false);
  const historyPath = getHistoryPath(pmRoot, item.id);
  assert.equal((await readHistorySnapshot(historyPath, item.id)).entries.at(-1)!.op, "import");
  const before = readFileSync(historyPath, "utf8");
  await persistImportFidelity(pmRoot, item.id, fidelity, false);
  assert.equal(readFileSync(historyPath, "utf8"), before);
  await assert.rejects(persistImportFidelity(pmRoot, "fixture-missing", fidelity, false), /Item fixture-missing not found/);
  const backup = `${historyPath}.fixture-backup`;
  renameSync(historyPath, backup);
  mkdirSync(historyPath);
  try {
    await assert.rejects(persistImportFidelity(pmRoot, item.id, { ...fidelity, github_updated_at: "2026-10-01T00:00:00Z" }, false));
  } finally {
    rmSync(historyPath, { recursive: true });
    renameSync(backup, historyPath);
  }
  assert.equal(readFileSync(historyPath, "utf8"), before);
  assert.equal((await get(item.id, {}, { pmRoot })).item.github_updated_at, fidelity.github_updated_at);
  await persistImportFidelity(pmRoot, item.id, fidelity, true);
}));

/** Build a direct import plan from the same recorded lifecycle used by HTTP replays. */
function atomicEntry(issue: GhIssue): PreparedGithubImport {
  return { issueNumber: issue.number, title: issue.title, itemType: "Issue", status: "closed",
    description: `GH issue #${issue.number}: ${issue.html_url}`, body: issue.body ?? "", tags: [`gh:unbraind/pm-beads#${issue.number}`],
    comments: [], syncAnnotations: false, closedAt: issue.closed_at ?? undefined, fidelity: buildImportFidelity(issue, [], []) };
}

test("real SDK atomic compensation restores an imported source lifecycle and removes new items after finalization", {
  skip: needsOwnedFinalization && "pm-cli#1656: SDK 2026.11.4-2026.11.6 cannot own and compensate the lifecycle finalizer",
}, async () => tracker(async (_directory, pmRoot) => {
  const source = recorded("pm-beads-85");
  const initial = atomicEntry(source);
  const result = await importGithubAtomic(pmRoot, "unbraind/pm-beads", [initial]);
  const id = result.itemIds.get(source.number)!;
  const before = (await get(id, {}, { pmRoot })).item;
  const changed = { ...atomicEntry({ ...source, updated_at: "2026-10-01T00:00:00Z" }), title: "Changed title", match: before };
  const added = atomicEntry({ ...source, number: 86, html_url: "https://github.com/unbraind/pm-beads/issues/86" });
  await assert.rejects(importGithubAtomic(pmRoot, "unbraind/pm-beads", [changed, added], {
    onTransition: context => { if (context.transition === "committing") throw new Error("Fixture finalization failure"); },
  }), /no new partial committed state is expected/);
  const after = (await get(id, {}, { pmRoot })).item;
  for (const key of ["title", "created_at", "closed_at", "completed_at", "close_reason", "github_updated_at"]) {
    assert.equal(after[key], before[key], key);
  }
  assert.equal((await listItems(pmRoot)).length, 1);
}));

test("a committed journal with a missing item reports an unsafe recovered finalization rather than claiming compensation", async () => tracker(async (_directory, pmRoot) => {
  const source = recorded("pm-beads-85");
  const entry = atomicEntry(source);
  const result = await importGithubAtomic(pmRoot, "unbraind/pm-beads", [entry]);
  await deleteItem(result.itemIds.get(source.number)!, { force: true }, { pmRoot });
  await assert.rejects(importGithubAtomic(pmRoot, "unbraind/pm-beads", [entry]), /committed journal.*nothing may be pushed/);
}));

for (const atomic of [false, true]) {
  test(`not-planned and duplicate closures retain canceled status and honest reasons (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const original = recorded("pm-beads-85");
    await importing(pmRoot, { ...original, state_reason: "not_planned" }, atomic);
    const first = (await listItems(pmRoot))[0]!;
    assert.equal(first.status, "canceled");
    assert.equal(first.created_at, original.created_at);
    assert.equal(first.closed_at, original.closed_at);
    assert.equal(first.close_reason, `Closed on GitHub as not_planned on ${original.closed_at}`);
    await importing(pmRoot, { ...original, state: "open", state_reason: null, closed_at: null, updated_at: original.created_at }, atomic);
    for (const state_reason of ["not_planned", "duplicate"] as const) {
      const issue = { ...recorded("pm-beads-85"), state_reason };
      await importing(pmRoot, issue, atomic);
      const item = (await listItems(pmRoot))[0]!;
      assert.equal(item.status, "canceled");
      assert.equal(item.closed_at, issue.closed_at);
      assert.equal(item.close_reason, `Closed on GitHub as ${state_reason} on ${issue.closed_at}`);
    }
    await importing(pmRoot, original, atomic);
    const completed = (await listItems(pmRoot))[0]!;
    assert.equal(completed.status, "closed");
    assert.equal(completed.closed_at, original.closed_at);
    assert.match(completed.close_reason!, /^Closed on GitHub as completed/);
    await importing(pmRoot, { ...original, state: "open", state_reason: "reopened", closed_at: null, updated_at: "2026-10-01T00:00:00Z" }, atomic);
    const reopened = (await listItems(pmRoot))[0]!;
    assert.equal(reopened.status, "open");
    assert.equal(reopened.closed_at, undefined);
    assert.equal(reopened.close_reason, undefined);
  }));
}

for (const atomic of [false, true]) {
  test(`gated closure previews and applies refuse an unsafe closing PR title (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const issue = recorded("pm-beads-85");
    const token = "ghp_" + "A".repeat(36);
    await withMockGithub((request, response) => {
      if (request.url === "/graphql") jsonResponse(response, 200, { data: { repository: { issue: { timelineItems: {
        nodes: [{ __typename: "ClosedEvent", createdAt: issue.closed_at, closer: { url: "https://github.com/example/project/pull/1", title: "Context" + String.fromCharCode(0x2028) + token } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } });
      else jsonResponse(response, 200, request.url?.includes("/timeline") ? [] : [issue]);
    }, async () => {
      const options = { state: "all", atomic, gate: true };
      const captured = await captureStderr(async () => {
        for (const dryRun of [true, false]) await assert.rejects(
          runImport("unbraind/pm-beads", pmRoot, parseImportOptions({ ...options, "dry-run": dryRun })), (error: unknown) => {
            assert.match((error as Error).message, /FAIL before write/);
            assert.ok(!(error as Error).message.includes(token));
            return true;
          });
      });
      assert.ok(!JSON.stringify(captured).includes(token));
      assert.equal((await listItems(pmRoot)).length, 0);
    });
  }));
}

test("tag-date ordering ignores non-release and undated blob tags and is stable for equal dates", async () => tracker(async (directory, pmRoot) => {
  command(directory, "git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"],
    { GIT_AUTHOR_DATE: "2026-09-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-09-01T12:00:00Z" });
  for (const tag of ["v2026.9.2", "v2026.9.1", "other-tag"]) command(directory, "git", ["tag", tag]);
  writeFileSync(join(directory, "blob.txt"), "fixture");
  const blob = command(directory, "git", ["hash-object", "-w", "blob.txt"]).trim();
  command(directory, "git", ["tag", "v2026.1.1", blob]);
  assert.deepEqual(readImportReleases(pmRoot).map(release => release.tag), ["v2026.9.1", "v2026.9.2"]);
}));

test("legacy records without a source closure date retain honest evidence without inventing a closure date", async () => tracker(async (_directory, pmRoot) => {
  const item = (await createImportMirror({ title: "Legacy fixture", type: "Task", status: "closed", closeReason: "Fixture closure", tags: "gh:unbraind/pm-beads#85" }, { pmRoot })).item;
  const fidelity = buildImportFidelity({ ...recorded("pm-beads-85"), closed_at: null }, [], []);
  await persistImportFidelity(pmRoot, item.id, fidelity, false);
  const actual = (await get(item.id, {}, { pmRoot })).item;
  assert.equal(actual.closed_at, item.closed_at);
  assert.equal(actual.close_reason, fidelity.github_close_reason);
  assert.equal(actual.github_closed_at, "");
}));


test("a legacy unknown closure cannot put native closure before source creation", async () => tracker(async (_directory, pmRoot) => {
  const item = (await createImportMirror({ title: "Legacy chronology fixture", type: "Task", status: "closed", closeReason: "Fixture closure", tags: "gh:unbraind/pm-beads#85" }, { pmRoot })).item;
  const future = new Date(Date.now() + 86400000).toISOString();
  const fidelity = buildImportFidelity({ ...recorded("pm-beads-85"), created_at: future, updated_at: future, closed_at: null }, [], []);
  await assert.rejects(persistImportFidelity(pmRoot, item.id, fidelity, false), /needs a source closure date/);
  assert.equal((await get(item.id, {}, { pmRoot })).item.created_at, item.created_at);
}));

/** Keep the supported legacy atomic plan usable when no source metadata was supplied. */
test("legacy atomic cancellation creates a terminal item with an explicit closure reason", async () => tracker(async (_directory, pmRoot) => {
  const source = recorded("pm-beads-85");
  const entry = { ...atomicEntry(source), status: "canceled", fidelity: undefined };
  const result = await importGithubAtomic(pmRoot, "unbraind/pm-beads", [entry]);
  const item = (await get(result.itemIds.get(source.number)!, {}, { pmRoot })).item;
  assert.equal(item.status, "canceled");
  assert.equal(item.close_reason, `GitHub issue #${source.number} closed`);
  assert.equal((await listItems(pmRoot)).length, 1);
}));

test("local edits invalidate a completed journal while interrupted reconciliation resumes its original plan", async () => tracker(async (_directory, pmRoot) => {
  const issue = recorded("pm-beads-85");
  const first = await importing(pmRoot, issue, true);
  const id = (await listItems(pmRoot))[0]!.id!;
  await update(id, { status: "open", author: "fixture", message: "Local reopen after completed import" }, { pmRoot });
  const preview = await importing(pmRoot, issue, true, true);
  assert.match(JSON.stringify(preview.plan), /github-source-wins/);
  let interruptedId = "";
  await assert.rejects(importing(pmRoot, issue, true, false, undefined, context => {
    if (context.transition === "step_recorded" && context.stepId?.includes("update")) {
      interruptedId = context.transactionId;
      throw new WorkspaceTransactionInterruptedError("Fixture interrupted after governed update");
    }
  }), /journal is resumable/);
  assert.ok(interruptedId);
  assert.notEqual(interruptedId, first.transactionId);
  const resumed = await importing(pmRoot, issue, true);
  assert.equal(resumed.recovered, true);
  assert.equal(resumed.transactionId, interruptedId);
  const item = (await get(id, {}, { pmRoot })).item;
  assert.equal(item.status, "closed");
  assert.equal(item.closed_at, issue.closed_at);
  const before = readFileSync(getHistoryPath(pmRoot, id), "utf8");
  const retry = await importing(pmRoot, issue, true);
  assert.equal(retry.unchanged, true);
  assert.equal(retry.transactionId, undefined);
  assert.equal(readFileSync(getHistoryPath(pmRoot, id), "utf8"), before);
  assert.equal((await listItems(pmRoot)).length, 1);
}));

test("history context ignores staging and rollback while recognizing external edits and state cycles", () => {
  const created = { message: "pm-github import create fixture#1", patch: [{ path: "/metadata/status", value: "open" }] };
  const closed = { message: "bulk-item-transaction github-import-first 1-update apply", patch: [{ path: "/metadata/status", value: "closed" }] };
  const finalized = { message: "Preserve GitHub source lifecycle for issue #1", patch: [{ path: "/metadata/github_state", value: "closed" }] };
  const reopened = { message: "bulk-item-transaction github-import-second 1-update apply", patch: [{ path: "/metadata/status", value: "open" }] };
  const restored = { message: "bulk-item-transaction github-import-second 1-update compensate", patch: [{ path: "/metadata/status", value: "open" }] };
  assert.equal(selectImportContextIndex([], "closed"), -1);
  assert.equal(selectImportContextIndex([finalized], "closed"), -1);
  assert.equal(selectImportContextIndex([created, closed, finalized], "closed"), -1);
  assert.equal(selectImportContextIndex([created, closed, finalized, reopened, restored], "closed"), 3);
  assert.equal(selectImportContextIndex([created, closed, finalized, reopened, closed, finalized], "closed"), 3);
  assert.equal(selectImportContextIndex([{ patch: [] }], "closed"), 0);
  assert.equal(selectImportContextIndex([created, { message: "Compensate interrupted bulk transaction github-import-first", patch: [{ path: "/metadata/status" }] }], "closed"), -1);
});

for (const atomic of [false, true]) {
  for (const copied of ["body", "label"]) {
    test(`legacy GitHub ownership survives copied provider ${copied} (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
      const issue = { ...recorded("pm-csv-72"), title: "Upstream revised title" };
      const created = (await createImportMirror({ title: "Old imported title", type: "Issue", status: "open",
        tags: "gh:unbraind/pm-csv#72", description: `GH issue #72: ${issue.html_url}` }, { pmRoot })).item;
      await seedExistingItem(pmRoot, created.id, { metadata: { ...created, ...(copied === "label" ? { tags: [...created.tags!, "linear:documentation"] } : {}) },
          body: copied === "body" ? "Documentation example: [jira]" : "Ordinary copied body" }, "Seed legacy GitHub import");
      assert.equal((await get(created.id, {}, { pmRoot })).item.github_link_only, undefined);
      for (let attempt = 0; attempt < 2; attempt++) {
        await importing(pmRoot, issue, atomic);
        const actual = (await get(created.id, {}, { pmRoot })).item;
        assert.equal(actual.title, issue.title);
        assert.equal(actual.status, "closed");
        assert.equal(actual.created_at, issue.created_at);
        assert.equal(actual.closed_at, issue.closed_at);
        assert.equal(actual.completed_at, issue.closed_at);
        assert.equal(actual.github_link_only, false);
        assert.equal((await listItems(pmRoot)).length, 1);
      }
    }));
  }
  test(`provider-only descriptor preserves external ownership without a locator (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
    const issue = { ...recorded("pm-csv-72"), labels: [{ name: "fresh" }] };
    const owner = await identityItem(pmRoot, { provider: "pm-jira", github_url: issue.html_url, tags: ["gh:unbraind/pm-csv#72", "jira:EX-1", " ONE,TWO "], release: "external-release" });
    assert.equal(owner.external_url, undefined);
    assert.equal(owner.github_link_only, undefined);
    for (let attempt = 0; attempt < 2; attempt++) {
      await importing(pmRoot, issue, atomic);
      const actual = (await get(owner.id, {}, { pmRoot })).item;
      for (const key of ["title", "status", "created_at", "closed_at", "completed_at", "release", "body"] as const) assert.equal(actual[key], owner[key]);
      assert.deepEqual(new Set(actual.tags), new Set(owner.tags));
      assert.equal(actual.github_link_only, true);
      assert.equal((await listItems(pmRoot)).length, 1);
    }
  }));
  for (const evidence of [
    { jira_id: "EX-1" },
    { provider: "pm-jira", external_url: "https://bugs.example.test/EX-1" },
    { description: "[jira] jira_id=EX-1 jira_url=https://bugs.example.test/EX-1" },
  ]) {
    test(`legacy GitHub tag preserves authoritative external owner ${JSON.stringify(evidence)} (${atomic})`, async () => tracker(async (_directory, pmRoot) => {
      const issue = recorded("pm-csv-72");
      const owner = await identityItem(pmRoot, { ...evidence, tags: ["gh:unbraind/pm-csv#72"], github_link_only: false, release: "external-release" });
      await importing(pmRoot, issue, atomic);
      const actual = (await get(owner.id, {}, { pmRoot })).item;
      for (const key of ["title", "status", "created_at", "release"] as const) assert.equal(actual[key], owner[key]);
      assert.equal(actual.github_link_only, false);
      assert.equal((await listItems(pmRoot)).length, 2, "A reference tag never links its external owner");
    }));
  }
}

test("the step of a transaction is found in the message or in the context", () => {
  const step = "bulk-item-transaction tx-1 2-update apply";
  assert.equal(transactionStepOf({ message: `${step} | Own words` }, "tx-1"), step);
  assert.equal(transactionStepOf({ message: "Own words", context: { item_transaction_step: step } }, "tx-1"), step);
  for (const entry of [undefined, {}, { message: step.replace("tx-1", "tx-10") }, { context: { item_transaction_step: 1 } }]) assert.equal(transactionStepOf(entry, "tx-1"), undefined);
});
