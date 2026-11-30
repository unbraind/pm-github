/** Exercise the board-to-tracker race through the packed Projects command and native write hooks. */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { decode } from "@toon-format/toon";
import { create, get, getHistoryPath, init, runWithActiveExtensions, schemaAddStatus, setActiveExtensionHooks, update } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyPullEntry } from "../index.ts";
import { readGithubWorkspace } from "../workspace.ts";
import { buildProjectPullPlan, projectItemTag } from "../projects.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { editPullPeers } from "./fixtures/project-pull-peer.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";

const repository = join(import.meta.dirname, "..");
const ref = { owner: "acme", number: 5 };
const cards = [
  ["first", "Done"], ["update", "In Progress"], ["close", "Done"],
  ["cycle", "In Progress"], ["arrived", "In Progress"], ["unrelated", "In Progress"],
] as const;

/** Make real peer writes once the first row has committed and before pull processes any later row. */
function installPeerHook(root: string) {
  const dir = join(root, "extensions", "fixture-peer");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "fixture-peer", version: "1.0.0",
    description: "Interleave native Status edits", entry: "./index.ts", capabilities: ["hooks"] }));
  copyFileSync(join(import.meta.dirname, "fixtures/project-pull-peer.ts"), join(dir, "index.ts"));
}

/** Apply the registered source command with the same native peer as the packed hosts. */
async function sourcePull(pmRoot: string) {
  const harness = await createExtensionTestHarness(extension, { capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"] });
  return withEnv({ GITHUB_TOKEN: "fixture", GH_TOKEN: undefined, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    PATH: join(repository, "node_modules/.bin") + delimiter + process.env.PATH }, () => runWithActiveExtensions({ path: pmRoot, noExtensions: true }, async () => {
    setActiveExtensionHooks({ beforeCommand: [], afterCommand: [], beforeMutation: [], onRead: [], onIndex: [],
      onWrite: [{ layer: "project", name: "fixture-peer", run: ctx => editPullPeers(pmRoot, ctx) }] });
    const { result, stderr } = await captureStderr(() => harness.runCommand({ command: "github project sync",
      args: ["acme/5"], options: { apply: true, pull: true }, pmRoot, global: { json: true } }));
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
  const offset = statSync(file).size;
  unlinkSync(file);
  const lost = await applyPullEntry(entry!, root, statuses, offset);
  assert.equal(lost.changed, false);
  assert.match(lost.error!, /Status changed after planning/);
  assert.equal((await get(item.id, {}, context)).item.status, "waiting");
});

test("standalone pull preserves intervening Status edits and reports mixed outcomes in packed npm and Bun hosts", { timeout: 240_000 }, async () => {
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

    for (const [launcher, format] of [["source", "json"], ["npx", "json"], ["npx", "toon"], ["bunx", "json"], ["bunx", "toon"]]) {
      const prefix = `fixture-${launcher}-${format}-`;
      for (const [card] of cards) await create({ type: "Task", id: prefix + card, title: card,
        status: "queued", tags: projectItemTag(ref, prefix + card) }, context);
      // A legacy row without history can still make its first guarded transition.
      unlinkSync(getHistoryPath(pmRoot, prefix + "first"));
      await withMockGithub((_req, res, body) => {
        if (body.includes("projectV2(number:")) jsonResponse(res, 200, { data: { organization: { projectV2: { id: "board", title: "Fixture" } } } });
        else {
          assert.match(body, /items\(first:/);
          const nodes = cards.map(([id, name]) => ({ id: prefix + id, fieldValueByName: { name, optionId: name },
            content: { __typename: "DraftIssue", title: id } }));
          jsonResponse(res, 200, { data: { node: { items: { nodes, pageInfo: { hasNextPage: false } } } } });
        }
      }, async server => {
        /** Decode the actual host's output without relying on human progress text. */
        async function packedPull() {
          const flags = launcher === "bunx" ? ["--bun", "--no-install"] : ["--no-install"];
          const result = await boundedCli(launcher, [...flags, "pm", "--path", pmRoot, "--output-format", format,
            "github", "project", "sync", "acme/5", "--apply", "--pull"], root, { ...env,
            PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", PM_GITHUB_API_BASE: server.baseUrl });
          assert.equal(result.code, 0, result.stderr);
          return { receipt: format === "json" ? JSON.parse(result.stdout) as unknown : decode(result.stdout), stderr: result.stderr };
        }
        const { receipt, stderr } = launcher === "source" ? await sourcePull(pmRoot) : await packedPull();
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
  });
});
