/** What GitHub shows after finished pm items are exported or synced. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create, get, init, update } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { applyExportPlan, buildExportPlan, parseImportOptions, runImport, type ExportApplyResult, type GhIssue } from "../index.ts";
import { captureStderr, jsonResponse, withEnv, withMockGithub } from "./helpers/mock-github-server.ts";

const REPO = "fixture/repo";
const harness = createExtensionTestHarness(extension, { capabilities: ["commands", "importers", "schema", "hooks", "preflight", "search"] });

/** A tracker with one item of the given status and a GitHub that keeps its single issue 7. */
async function exporting(status: string, run: (at: { root: string; id: string; issue: Partial<GhIssue>; sent: string[]; refuse: { close: boolean }; command: (...args: [string, Record<string, unknown>]) => Promise<unknown> }) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "github-finished-")), root = join(directory, "tracker");
  const issue: Partial<GhIssue> = {}, sent: string[] = [], refuse = { close: false };
  try {
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { pmRoot: root, cwd: directory, noExtensions: true });
    const { item } = await create({ title: "An item", type: "Task" }, { pmRoot: root, noExtensions: true });
    await update(item.id, { status, ...(status === "open" ? {} : { closeReason: "Finished in pm" }) }, { pmRoot: root, noExtensions: true });
    await withEnv({ GITHUB_TOKEN: "fixture", PM_PATH: root, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" }, () => withMockGithub(async (request, response, body) => {
      if (request.method === "GET") return jsonResponse(response, 200, issue);
      const fields = JSON.parse(body) as Partial<GhIssue>;
      sent.push(`${request.method} ${fields.state ?? ""} ${fields.state_reason ?? ""}`.trim());
      if (refuse.close && fields.state === "closed") return jsonResponse(response, 422, { message: "Not now" });
      // GitHub ignores a state on create and calls a closed issue completed unless told otherwise.
      Object.assign(issue, { number: 7, title: fields.title ?? issue.title, state: request.method === "POST" ? "open" : fields.state });
      issue.state_reason = issue.state === "closed" ? fields.state_reason ?? "completed" : null;
      return jsonResponse(response, request.method === "POST" ? 201 : 200, issue);
    }, async () => {
      const h = await harness;
      await run({ root, id: item.id, issue, sent, refuse, command: async (name, options) => (await captureStderr(async () => name === "export"
        ? (await h.runExporter({ exporter: "github", pmRoot: root, global: { json: true }, options: { repo: REPO, ...options } })).result
        : (await h.runCommand({ command: `github ${name}`, pmRoot: root, global: { json: true }, options: { repo: REPO, ...options } })).result)).result });
    }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Import the issue as GitHub shows it now. */
async function importing(root: string, issue: Partial<GhIssue>) {
  const at = "2026-01-01T00:00:00Z";
  const remote = { body: "", labels: [], user: null, assignee: null, milestone: null, created_at: at, updated_at: at, closed_at: issue.state === "open" ? null : at, html_url: `https://github.com/${REPO}/issues/7`, ...issue } as GhIssue;
  await captureStderr(() => runImport(REPO, root, parseImportOptions({ state: "all", atomic: true }), { resolveToken: () => undefined, fetchIssues: async () => [remote], fetchIssueComments: async () => [] }));
}

for (const [status, requests, state] of [
  ["open", ["POST"], ["open", null]],
  ["closed", ["POST", "PATCH closed"], ["closed", "completed"]],
  ["canceled", ["POST", "PATCH closed not_planned"], ["closed", "not_planned"]],
] as const) {
  test(`a new issue shows that its item is ${status}, and an import reads that back`, () => exporting(status, async ({ root, id, issue, sent, command }) => {
    const { created, failures } = await command("export", { apply: true }) as ExportApplyResult;
    assert.deepEqual([created, failures, sent, [issue.state, issue.state_reason]], [1, [], requests, state]);
    await importing(root, issue);
    assert.equal((await get(id, {}, { pmRoot: root })).item.status, status);
  }));
}

test("an issue that could not be closed is reported, and the next export closes it", () => exporting("closed", async ({ issue, sent, refuse, command }) => {
  refuse.close = true;
  const first = await command("export", { apply: true }) as ExportApplyResult;
  assert.deepEqual([first.created, first.creates?.map(({ outcome, closeError }) => [outcome, typeof closeError]), issue.state], [1, [["created", "string"]], "open"]);
  assert.match(first.failures[0]!.error, /^Created https:\/\/github\.com\/fixture\/repo\/issues\/7, but closing it failed: .*Export again to close it, before the next import opens the item\.$/s);
  refuse.close = false;
  const { created, updated } = await command("export", { apply: true }) as ExportApplyResult;
  assert.deepEqual([created, updated, issue.state, sent], [0, 1, "closed", ["POST", "PATCH closed", "PATCH closed"]]);
}));

test("a status sync closes the issue of a canceled item as not planned", () => exporting("open", async ({ root, id, issue, command }) => {
  await command("export", { apply: true });
  await importing(root, issue);
  await update(id, { status: "canceled", closeReason: "Not needed" }, { pmRoot: root, noExtensions: true });
  await command("sync", {});
  assert.deepEqual([issue.state, issue.state_reason], ["closed", "not_planned"]);
}));

test("an item that was reopened after the plan keeps its new issue open", () => exporting("closed", async ({ root, id, issue, sent }) => {
  const plan = buildExportPlan([(await get(id, {}, { pmRoot: root })).item as never], REPO, undefined, undefined, { pmRoot: root });
  await update(id, { status: "open" }, { pmRoot: root, noExtensions: true });
  const { result } = await captureStderr(() => applyExportPlan(plan, REPO, "token", async (method, _url, _token, payload) => {
    sent.push(`${method} ${JSON.parse(payload!).state ?? ""}`.trim());
    return Object.assign(issue, { number: 7 });
  }, undefined, root));
  assert.deepEqual([(result as ExportApplyResult).created, sent], [1, ["POST"]]);
}));

test("a plan without a tracker closes the issue too and tells what is left to do", async () => {
  const sent: unknown[] = [];
  const answers: Record<string, unknown> = { "POST Lost": {}, "POST Refused": new Response("", { status: 422 }), "PATCH Stuck": new Response("", { status: 422 }) };
  const items = ["Done", "Dropped", "Lost", "Refused", "Stuck"].map((title) => ({ title, status: title === "Dropped" ? "canceled" : "closed" }));
  let title = "";
  const { result } = await captureStderr(() => applyExportPlan(buildExportPlan(items as never, REPO).map(({ payload }) => ({ action: "create" as const, payload })), REPO, "token", async (method, url, _token, payload) => {
    const fields = JSON.parse(payload!);
    title = fields.title ?? title;
    sent.push([method, title, url.slice(url.indexOf("/issues")), fields.state, fields.state_reason]);
    return answers[`${method} ${title}`] ?? { number: 7 };
  }));
  const { created, failures } = result as ExportApplyResult;
  assert.equal(created, 4, "a refused request creates nothing");
  assert.deepEqual(failures.map((failure) => failure.title), ["Lost", "Refused", "Stuck"]);
  assert.match(failures[2]!.error, /^Created fixture\/repo#7, but closing it failed: .*422.*Close it on GitHub; this plan keeps no link to it\.$/s);
  assert.deepEqual(sent.slice(0, 4), [["POST", "Done", "/issues", undefined, undefined], ["PATCH", "Done", "/issues/7", "closed", undefined], ["POST", "Dropped", "/issues", undefined, undefined], ["PATCH", "Dropped", "/issues/7", "closed", "not_planned"]]);
});
