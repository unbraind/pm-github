/** Canonical comparisons must agree with real SDK writers and packed CLI consumers. */
import { createImportMirror, seedExistingItem } from "./helpers/import-mirror.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { decode } from "@toon-format/toon";
import { normalizeItemId, certifyCompleteListResult, create, get, getHistoryPath, listAllComplete, mutateItem, parseTags, toImportTags, decodePmTableRows, readHistoryEntries, verifyHistoryEntries, type PmTableCellEncoding, type PmEncodedTableRows, readSettings, schemaAddStatus, schemaAddType } from "@unbrained/pm-cli/sdk";
import { deriveAtomicItemId, decodeCompletePmItems, parseImportOptions, runImport, githubLabelsToTags, planGithubLabelMigration, type GhIssue } from "../index.ts";
import { normalizeImportValue, readImportTypeNames, serializeImportTags } from "../import-fidelity.ts";
import { projectItemTag } from "../projects.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";
import { jsonResponse, withMockGithub } from "./helpers/mock-github-server.ts";

const packageRoot = join(import.meta.dirname, "..");
const cli = join(packageRoot, "node_modules/.bin/pm");
const labelSets = [["plain", "second"], ["area,api"], ['["json"]', 'quote"tag', "space label"], [" É,ß ", "constructor", "__proto__", "DUP", "dup"]];

/** Restore only explicitly encoded host tables; JSON-looking native tag atoms stay opaque. */
function consumerItems(output: string, json: boolean): { items: Array<{ type: string; tags: string[] }> } {
  const value = (json ? JSON.parse(output) : decode(output)) as { items: PmEncodedTableRows["rows"]; items_encoding?: PmTableCellEncoding };
  const items = value.items_encoding ? decodePmTableRows({ rows: value.items, encoding: value.items_encoding }) : value.items;
  return { items: items as unknown as Array<{ type: string; tags: string[] }> };
}

/** Read durable item/history bytes while excluding lock, cache and journal receipts. */
function durable(root: string): string {
  return JSON.stringify(readdirSync(root, { recursive: true }).map(String).filter(file => file.endsWith(".toon") || /^history\/.*\.jsonl$/.test(file))
    .sort().map(file => [file, readFileSync(join(root, file), "utf8")]));
}

/** Initialize a non-git tracker using the actual pinned host. */
function initialize(root: string, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(root, { recursive: true });
  const result = spawnSync(cli, ["--path", root, "init", "fixture"], { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, env, encoding: "utf8" }).status, 0, "The projection fixture must remain outside git.");
}

/** Stable closed issues expose the mixed create/update lifecycle and history path. */
function issue(number: number, labels: string[]): GhIssue {
  return { number, title: `Issue ${number}`, body: "\n\nPublic body \n", state: "closed", state_reason: "completed", labels: labels.map(name => ({ name })),
    assignee: null, milestone: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-02T00:00:00Z", closed_at: "2026-10-02T00:00:00Z",
    html_url: `https://github.com/fixture/project/issues/${number}` };
}

test("tag transport property preserves every token and legacy lossless wire representation", () => {
  const atoms = ["a", "a,b", '"a"', '["a"]', "[]", " é,ß ", "constructor", "__proto__"];
  for (const first of atoms) for (const second of atoms) {
    const tags = [first, second, "gh:fixture/project#1"];
    assert.deepEqual(parseTags(serializeImportTags(tags)), parseTags(JSON.stringify(tags)), JSON.stringify(tags));
    assert.deepEqual(tags.flatMap(tag => parseTags(serializeImportTags([tag]))).sort(),
      tags.flatMap(tag => parseTags(JSON.stringify([tag]))).sort());
  }
  for (const [tags, legacy] of [[[], ""], [["plain", "second"], "plain,second"], [[" X "], " X "]] as const) assert.equal(serializeImportTags(tags), legacy);
});

test("JSON-looking provider labels have identical single-label plans and batch import values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pm-label-context-"));
  try {
    initialize(root);
    for (const [index, name] of ['["array"]', '["comma,atom"]', "[]", '["json"]', "ordinary,CSV"].entries()) {
      const provenance = `gh:fixture/project#${index + 1}`;
      const reference = (await create({ title: "SDK CSV oracle", type: "Task", tags: [name, provenance].join(",") }, { pmRoot: root, noExtensions: true })).item;
      const expected = reference.tags!.filter(tag => tag !== provenance);
      assert.deepEqual(githubLabelsToTags([name]), expected, "A single-label preview must match a real import batch with provenance.");
      assert.deepEqual(githubLabelsToTags([name, provenance]), reference.tags);
      const sources = [{ id: `LABEL_${index}`, name }];
      const report = await planGithubLabelMigration(root, { repo: "fixture/project", sources,
        change: { kind: "rename", name: "replaced" }, filters: [], mappings: [],
        choices: { tags: "review", filters: "keep", mappings: "keep" } },
        { readCatalog: async () => ({ complete: true, labels: sources }) });
      assert.deepEqual(report.rows.filter(row => row.kind === "tags" && row.id === reference.id).map(row => row.before).sort(), expected.slice().sort());
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mixed closed imports are byte-stable for nested workspace SDK aliases and adversarial label tokens", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "pm-projection-"));
  const root = join(workspace, ".agents/pm");
  try {
    initialize(root);
    await schemaAddType("Investigation", { folder: "investigations", alias: ["probe"] }, { pmRoot: root, noExtensions: true });
    await schemaAddStatus("working", { alias: ["busy-now"], role: ["active"] }, { pmRoot: workspace, noExtensions: true });
    await schemaAddStatus("verified", { alias: ["settled"], role: ["terminal", "terminal_done"] }, { pmRoot: workspace, noExtensions: true });
    const types = await readImportTypeNames(root);
    for (const unknown of ["constructor", "__proto__", "missing"]) assert.equal(normalizeImportValue("type", unknown, types), unknown);
    assert.equal(normalizeImportValue("type", null, types), null);
    let current: GhIssue[] = [];
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url === "/graphql"
      ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }
      : request.url!.includes("/issues?") ? current : []), async () => {
      let number = 1;
      for (const type of ["issue", " ISSUE ", "task", " PROBE "]) for (const labels of labelSets) {
        const native = (await createImportMirror({ title: "Native linked item", type, status: "busy-now", tags: `gh:fixture/project#${number + 1}` }, { pmRoot: root, noExtensions: true })).item;
        current = [issue(number, labels), issue(number + 1, labels)];
        const options = parseImportOptions({ atomic: true, type });
        const first = await runImport("fixture/project", workspace, options);
        assert.equal("imported" in first && first.imported, 1);
        assert.equal("updated" in first && first.updated, 1);
        const items = decodeCompletePmItems(certifyCompleteListResult(await listAllComplete({ includeBody: true }, { pmRoot: root, noExtensions: true })));
        for (const source of current) {
          const actual = items.find(item => item.tags?.includes(`gh:fixture/project#${source.number}`))!;
          assert.equal(actual.type, native.type, `SDK type ${type}`);
          // Main owns provider CSV conversion; the byte-stability assertion below remains exact.
          assert.deepEqual(actual.tags, toImportTags([...labels, `gh:fixture/project#${source.number}`].join(",")));
        }
        const before = durable(root);
        const repeat = await runImport("fixture/project", workspace, options);
        assert.ok(durable(root) === before, "Equivalent source input must preserve all items and histories.");
        assert.equal("unchanged" in repeat && repeat.unchanged, true, `${type}: ${JSON.stringify(labels)}`);
        current = current.map(source => ({ ...source, labels: [...source.labels].reverse().concat(source.labels.slice(0, 1)) }));
        const equivalent = await runImport("fixture/project", relative(process.cwd(), root), parseImportOptions({ atomic: true, type: native.type }));
        assert.equal("unchanged" in equivalent && equivalent.unchanged, true, "Canonical type names and reordered labels are equivalent inputs.");
        assert.ok(durable(root) === before, "Canonical spellings and reordered labels must preserve durable bytes.");
        assert.equal((await get(native.id, {}, { pmRoot: root, noExtensions: true })).item.status, "closed");
        number += 2;
      }
      for (const [alias, canonical] of types) for (const spelling of [alias, alias.toUpperCase(), ` ${alias} `]) assert.equal(normalizeImportValue("type", spelling, types), canonical);
    });
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

for (const atomic of [false, true]) test(`additive provider links preserve literal tags (${atomic})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "pm-projection-owner-"));
  try {
    initialize(root);
    const original = ["gh:fixture/project#1", "area,api", '["json"]'];
    const local = (await create({ title: "Provider owner", type: "Task", tags: JSON.stringify(original), body: "Provider context" }, { pmRoot: root, noExtensions: true })).item;
    await seedExistingItem(root, local.id, { metadata: { ...local, github_url: "https://github.com/fixture/project/issues/1", github_link_only: true }, body: "Provider context" }, "Seed existing provider link");
    const labels = ["source,extra", '["array"]'];
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url === "/graphql"
      ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }
      : request.url!.includes("/issues?") ? [issue(1, labels)] : []), async () => {
      const options = parseImportOptions({ atomic, type: "issue" });
      await runImport("fixture/project", root, options);
      assert.deepEqual((await listAllComplete({}, { pmRoot: root, noExtensions: true })).items.map(item => item.id), [local.id], "The curated-owner update must not create another item");
      const written = (await get(local.id, {}, { pmRoot: root, noExtensions: true })).item;
      assert.deepEqual(written.tags, toImportTags(original), "curated owners retain tags without importing source labels");
      for (const atom of local.tags!) assert.ok(written.tags!.includes(atom), "Native tag atoms must survive provider CSV conversion unchanged.");
      assert.equal(written.type, "Task");
      assert.equal(written.body, "Provider context");
      const before = durable(root);
      const repeated = await runImport("fixture/project", root, options);
      if (atomic) {
        assert.equal("unchanged" in repeated && repeated.unchanged, true);
        assert.ok(durable(root) === before, "An identical atomic provider link must preserve durable bytes.");
      }
      assert.deepEqual((await get(local.id, {}, { pmRoot: root, noExtensions: true })).item.tags, written.tags);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("packed npm and native Bun consumers preserve mixed-import bytes in JSON and TOON", { timeout: 600_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "pm-packed-projection-"));
  await withPackedFixture(base, async ({ root, env }) => {
    const pmRoot = join(root, ".agents/pm");
    /** Keep the HTTP fixture responsive while a real package manager or CLI child runs. */
    const run = async (bin: string, args: string[], cwd = root, extra = env): Promise<string> => {
      const result = await boundedCli(bin, args, cwd, extra);
      assert.equal(result.timedOut, false, result.stderr);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      return result.stdout;
    };
    initialize(pmRoot, env);
    writeFileSync(join(root, "package.json"), "{}\n");
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(root, "node_modules/@unbrained"), { recursive: true });
    symlinkSync(cli, join(root, "node_modules/.bin/pm"));
    symlinkSync(join(packageRoot, "node_modules/@unbrained/pm-cli"), join(root, "node_modules/@unbrained/pm-cli"));
    const packed = JSON.parse(await run("npm", ["pack", "--ignore-scripts", "--foreground-scripts=false", "--json", "--pack-destination", base], packageRoot,
      { ...env, PM_PATH: join(packageRoot, ".agents/pm") })) as [{ filename: string }];
    await run(cli, ["--path", pmRoot, "package", "install", join(base, packed[0].filename), "--project"]);
    await run(cli, ["--path", pmRoot, "create", "--title", "Native", "--id", deriveAtomicItemId("fixture/project", 2, "fixture-", normalizeItemId), "--type", "issue", "--tags", "gh:fixture/project#2",
      "--author", "pm-github", "--description", "GH issue #2: https://github.com/fixture/project/issues/2"]);
    let payload = [issue(1, labelSets.flat()), { ...issue(2, labelSets.flat()), closed_at: "2026-10-02T00:00:02Z" }];
    /** Switch source snapshots after the preceding real CLI calls have completed. */
    const selectPayload = (next: GhIssue[]) => { payload = next; };
    await withMockGithub((request, response) => jsonResponse(response, 200, request.url === "/graphql"
      ? { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }
      : request.url!.includes("/issues?") ? payload : request.url === "/repos/fixture/project/issues/7" ? { state: "open" } : []), async server => {
      const args = ["--path", pmRoot, "github", "import", "fixture/project", "--atomic", "--type", "issue"];
      const environment = { ...env, PM_GITHUB_API_BASE: server.baseUrl };
      const first = JSON.parse(await run("npm", ["exec", "--offline", "--", "pm", ...args, "--json"], root, environment)) as { imported: number };
      assert.equal(first.imported, 1);
      const before = durable(pmRoot);
      for (const bin of ["npm", "bun"]) for (const json of [true, false]) {
        const format = json ? ["--json"] : [];
        const output = await run(bin, bin === "npm" ? ["exec", "--offline", "--", "pm", ...args, ...format]
          : ["--bun", cli, ...args, ...format], root, environment);
        const receipt = (json ? JSON.parse(output) : decode(output)) as { unchanged: boolean; imported: number; updated: number };
        assert.equal(receipt.unchanged, true, `${bin}/${json ? "JSON" : "TOON"}`);
        assert.equal(receipt.imported, 0);
        assert.equal(receipt.updated, 0);
        assert.ok(durable(pmRoot) === before, "Packed repeat must preserve item and history bytes.");
        const listArgs = ["--path", pmRoot, "list", "--all", "--full", ...format];
        const view = await run(bin, bin === "npm" ? ["exec", "--offline", "--", "pm", ...listArgs] : ["--bun", cli, ...listArgs], root, environment);
        const listed = consumerItems(view, json);
        for (const item of listed.items) {
          assert.equal(item.type, "Issue");
          assert.deepEqual(item.tags.filter(tag => !tag.startsWith("gh:fixture/project#")), toImportTags(labelSets.flat().join(",")));
          assert.equal(item.tags.filter(tag => tag.startsWith("gh:fixture/project#")).length, 1);
        }
      }
      const invalid = { ...issue(9, []), closed_at: "2026-10-02T00:00:05.001Z" };
      selectPayload([issue(8, []), invalid]);
      for (const [bin, argv] of [["npm", ["exec", "--offline", "--", "pm", ...args, "--json"]], ["bun", ["--bun", cli, ...args]]] as const) {
        const failure = await boundedCli(bin, [...argv], root, environment);
        assert.equal(failure.code, 1, failure.stderr);
        const diagnostic = bin === "npm" ? JSON.parse(failure.stderr.slice(failure.stderr.search(/^\{$/m))).detail : failure.stderr;
        for (const detail of ["GitHub issue #9", invalid.created_at, invalid.updated_at, invalid.closed_at, "retry"]) {
          assert.ok(diagnostic.includes(detail), diagnostic);
        }
        assert.equal(durable(pmRoot), before);
      }
      await run(cli, ["--path", pmRoot, "create", "--title", "Plain native", "--id", deriveAtomicItemId("fixture/project", 4, "fixture-", normalizeItemId), "--type", "issue", "--tags", "gh:fixture/project#4",
        "--author", "pm-github", "--description", "GH issue #4: https://github.com/fixture/project/issues/4"], root, environment);
      payload = [issue(3, labelSets.flat()), issue(4, labelSets.flat())];
      const plainArgs = ["--path", pmRoot, "github", "import", "fixture/project", "--type", "issue"];
      const plain = JSON.parse(await run("npm", ["exec", "--offline", "--", "pm", ...plainArgs, "--json"], root, environment)) as { imported: number; updated: number };
      assert.equal(plain.imported, 1);
      assert.equal(plain.updated, 1);
      const plainBefore = durable(pmRoot);
      const plainRepeat = decode(await run("bun", ["--bun", cli, ...plainArgs], root, environment)) as { imported: number; updated: number };
      assert.equal(plainRepeat.imported, 0);
      assert.equal(plainRepeat.updated, 0, "An unchanged plain import reports no writes.");
      assert.equal(durable(pmRoot), plainBefore, "Native Bun plain repeats preserve all item/history bytes.");
      const actual = JSON.parse(await run(cli, ["--path", pmRoot, "list", "--all", "--full", "--json"], root, environment)) as { items: Array<{ tags: string[]; type: string }> };
      for (const item of actual.items) {
        assert.equal(item.type, "Issue");
        assert.deepEqual(item.tags.filter(tag => !tag.startsWith("gh:fixture/project#")), toImportTags(labelSets.flat().join(",")));
        assert.equal(item.tags.filter(tag => tag.startsWith("gh:fixture/project#")).length, 1);
      }
      await schemaAddType("Investigation", { folder: "investigations", alias: ["probe"] }, { pmRoot: root, noExtensions: true });
      await schemaAddStatus("working", { alias: ["busy-now"], role: ["active"] }, { pmRoot: root, noExtensions: true });
      await schemaAddStatus("verified", { alias: ["settled"], role: ["terminal", "terminal_done"] }, { pmRoot: root, noExtensions: true });
      await run(cli, ["--path", root, "create", "--title", "Nested native", "--id", deriveAtomicItemId("fixture/project", 6, "fixture-", normalizeItemId), "--type", "probe", "--status", "busy-now", "--tags", "gh:fixture/project#6",
        "--author", "pm-github", "--description", "GH issue #6: https://github.com/fixture/project/issues/6"], root, environment);
      payload = [issue(5, labelSets.flat()), issue(6, labelSets.flat())];
      const nestedArgs = ["--path", root, "github", "import", "fixture/project", "--atomic", "--type", "probe"];
      const nestedFirst = JSON.parse(await run("npm", ["exec", "--offline", "--", "pm", ...nestedArgs, "--json"], root, environment)) as { imported: number; updated: number };
      assert.equal(nestedFirst.imported, 1);
      assert.equal(nestedFirst.updated, 1);
      const nestedBefore = durable(pmRoot);
      for (const bin of ["npm", "bun"]) for (const json of [true, false]) {
        const output = await run(bin, bin === "npm" ? ["exec", "--offline", "--", "pm", ...nestedArgs, ...(json ? ["--json"] : [])]
          : ["--bun", cli, ...nestedArgs, ...(json ? ["--json"] : [])], root, environment);
        const receipt = (json ? JSON.parse(output) : decode(output)) as { unchanged: boolean; imported: number; updated: number };
        assert.equal(receipt.unchanged, true);
        assert.equal(receipt.imported, 0);
        assert.equal(receipt.updated, 0);
        assert.ok(durable(pmRoot) === nestedBefore, "Nested workspace repeats must preserve every item and history byte.");
      }
      const custom = await create({ title: "Terminal custom", type: "probe", status: "busy-now", tags: "gh:fixture/project#7" }, { pmRoot: root, noExtensions: true });
      await run(cli, ["--path", root, "update", custom.item.id, "--status", "settled", "--close-reason", "Fixture verification"], root, environment);
      await mutateItem({ pmRoot, id: custom.item.id, settings: await readSettings(pmRoot), author: "fixture", op: "update", mutate: document => {
        document.metadata.github_url = "https://github.com/fixture/project/issues/7";
        return { changedFields: ["github_url"] };
      } });
      const providerBefore = durable(pmRoot);
      for (const bin of ["npm", "bun"]) for (const json of [true, false]) for (const command of ["sync", "export"]) {
        const args = ["--path", root, "github", command, "--repo", "fixture/project", "--ids", custom.item.id, "--allow-reference-tags", "--dry-run", ...(json ? ["--json"] : [])];
        const output = await run(bin, bin === "npm" ? ["exec", "--offline", "--", "pm", ...args] : ["--bun", cli, ...args], root, environment);
        const receipt = (json ? JSON.parse(output) : decode(output)) as { wouldSync: number; plan: Array<{ payload: { state: string } }> };
        if (command === "sync") assert.equal(receipt.wouldSync, 1);
        else { assert.equal(receipt.plan.length, 1); assert.equal(receipt.plan[0]!.payload.state, "closed"); }
        assert.ok(durable(pmRoot) === providerBefore, "Workspace provider previews must preserve native items/history.");
      }
      const id = deriveAtomicItemId("fixture/project", 2, "fixture-", normalizeItemId);
      await mutateItem({ pmRoot, id, settings: await readSettings(pmRoot), author: "fixture", op: "update", message: "Relink packed consumer target",
        mutate: document => {
          document.metadata.github_url = "https://github.com/other/project/issues/8";
          document.metadata.github_repo = "other/project"; document.metadata.github_number = 8;
          return { changedFields: ["github_url", "github_repo", "github_number"] };
        } });
      const history = verifyHistoryEntries(await readHistoryEntries(getHistoryPath(pmRoot, id), id));
      assert.equal(history.ok, true, history.errors.join("; "));
      assert.equal(history.latest_after_hash, (await get(id, {}, { pmRoot })).item_hash);
      selectPayload([{ ...issue(2, []), title: "Changed source after explicit relink" }]);
      const relinked = durable(pmRoot);
      const refused = await boundedCli(cli, [...args, "--gate", "--json"], root, environment);
      assert.equal(refused.code, 2);
      const errorJson = refused.stdout.trim() || refused.stderr.slice(refused.stderr.indexOf("{"));
      const problem = JSON.parse(errorJson) as { code: string; detail: string };
      assert.equal(problem.code, "github_import_owner_conflict");
      assert.match(problem.detail, /fixture\/project#2.*other\/project#8/);
      assert.equal(durable(pmRoot), relinked, "The actual packed CLI must preserve the relinked item and its history");
      selectPayload([issue(1, labelSets.flat())]);
      const mirror = deriveAtomicItemId("fixture/project", 1, "fixture-", normalizeItemId);
      for (const atomic of [true, false]) for (const bin of ["npm", "bun"]) for (const json of [true, false]) {
        const format = json ? ["--json"] : [];
        const local = `fixture-reference-${atomic ? "atomic-" : ""}${bin}-${json ? "json" : "toon"}`;
        const importArgs = atomic ? args : plainArgs;
        /** Run this consumer's normal pm entry point in its selected format. */
        const pm = (argv: string[]) => run(bin, bin === "npm" ? ["exec", "--offline", "--", "pm", ...argv, ...format]
          : ["--bun", cli, ...argv, ...format], root, environment);
        await pm(["--path", pmRoot, "create", "--title", local, "--id", local, "--type", "chore", "--tags", "gh:fixture/project#1"]);
        const snapshot = durable(pmRoot);
        const preview = await pm([...importArgs, "--dry-run"]);
        const edges = [{ issue: 1, item: mirror, local_item: local, kind: "related" }];
        const parse = (output: string) => (json ? JSON.parse(output) : decode(output)) as { local_issue_references?: object[]; transactionId?: string };
        assert.deepEqual(parse(preview).local_issue_references, edges);
        assert.equal(durable(pmRoot), snapshot);
        const receipt = parse(await pm(importArgs));
        assert.deepEqual(receipt.local_issue_references, edges);
        const get = await pm(["--path", pmRoot, "get", mirror, "--full"]);
        assert.match(get, new RegExp(local));
        const deps = await pm(["--path", pmRoot, "deps", local, "--format", "context", "--kind", "related"]);
        assert.match(deps, new RegExp(mirror));
        const context = await pm(["--path", pmRoot, "context", "--section", "activity"]);
        if (atomic) {
          assert.ok(receipt.transactionId);
          const marker = `bulk-item-transaction ${receipt.transactionId} `;
          const events = await readHistoryEntries(getHistoryPath(pmRoot, mirror), mirror);
          const updateEvent = events.find(event => event.op === "update" && event.message?.startsWith(marker));
          assert.ok(updateEvent?.message);
          assert.ok(context.includes(updateEvent.message), context);
          assert.match(JSON.stringify(updateEvent.patch), new RegExp(local));
          assert.match(JSON.stringify(updateEvent.patch), /"kind":"related"/);
        } else {
          assert.match(context, new RegExp(`Related to local items ${local}`));
        }
        const linked = durable(pmRoot);
        assert.equal(parse(await pm(importArgs)).local_issue_references, undefined);
        assert.equal(durable(pmRoot), linked);
      }
    });
    const tags = ["first", "second"].map(card => projectItemTag({ owner: "fixture", number: 5 }, card));
    await create({ title: "Two board links", type: "Task", tags: tags.join(",") }, { pmRoot, noExtensions: true });
    const beforeProjects = durable(pmRoot);
    await withMockGithub((_request, response, body) => {
      const { query } = JSON.parse(body);
      if (query.includes("projectV2(number:")) {
        jsonResponse(response, 200, { data: { organization: { projectV2: { id: "board", title: "Packed fixture board" } } } });
      } else {
        assert.match(query, /items\(first:/);
        const nodes = ["first", "second"].map(card => ({ id: card, content: { __typename: "DraftIssue", title: card } }));
        jsonResponse(response, 200, { data: { node: { items: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } });
      }
    }, async server => {
      const args = ["--path", pmRoot, "github", "project", "import", "fixture/5"];
      const environment = { ...env, PM_GITHUB_API_BASE: server.baseUrl };
      const npm = await boundedCli("npm", ["exec", "--offline", "--", "pm", ...args, "--json"], root, environment);
      const bun = await boundedCli("bun", ["--bun", cli, ...args, "--output-format", "toon"], root, environment);
      assert.equal(npm.code, 2, npm.stderr);
      assert.equal(bun.code, 2, bun.stderr);
      assert.match(npm.stdout + npm.stderr, /github_project_link_conflict/);
      assert.match(bun.stdout + bun.stderr, /Multiple project cards claim the same tracker item/);
      assert.equal(durable(pmRoot), beforeProjects);
    });
  });
});
