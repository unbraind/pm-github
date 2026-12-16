/** Exercise provider refusals through the packed extension and the real pm host. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { init } from "@unbrained/pm-cli/sdk";
import { acceptGithubWebhook } from "../webhooks.ts";
import { boundedCli } from "./helpers/bounded-cli.ts";
import { createImportMirror } from "./helpers/import-mirror.ts";
import { jsonResponse, startMockGithub } from "./helpers/mock-github-server.ts";
import { withPackedFixture } from "./helpers/packed-fixture.ts";

const packageRoot = join(import.meta.dirname, "..");
const cli = join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js");
const issuePath = "/repos/fixture/project/issues/1";
const closedIssue = {
  number: 1, title: "Closed issue", body: null, state: "closed", state_reason: "completed",
  created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-02T00:00:00Z", closed_at: "2026-11-02T00:00:00Z",
  html_url: "https://github.com/fixture/project/issues/1", labels: [], assignee: null, milestone: null,
};

test("packed npm and Bun hosts refuse GitHub HTTP errors in JSON and TOON", { timeout: 600_000 }, async t => {
  await withPackedFixture(mkdtempSync(join(tmpdir(), "pm-github-http-refusal-")), async ({ root, env }) => {
    const pmRoot = join(root, ".agents/pm");
    const environment = { ...env, PM_TELEMETRY_SOURCE_CONTEXT: "test" };
    await init("fixture", { defaults: true, withPackages: false, agentGuidance: "skip" }, { cwd: root, pmRoot, noExtensions: true });
    writeFileSync(join(root, "package.json"), "{}\n");
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(root, "node_modules/@unbrained"), { recursive: true });
    symlinkSync(cli, join(root, "node_modules/.bin/pm"));
    symlinkSync(join(packageRoot, "node_modules/@unbrained/pm-cli"), join(root, "node_modules/@unbrained/pm-cli"));

    const packed = await boundedCli("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], packageRoot, environment);
    assert.equal(packed.code, 0, packed.stderr);
    const [{ filename }] = JSON.parse(packed.stdout) as [{ filename: string }];
    const installed = await boundedCli(cli, ["--path", pmRoot, "package", "install", join(root, filename), "--project"], root, environment);
    assert.equal(installed.code, 0, installed.stdout + installed.stderr);

    await createImportMirror({ title: "Linked issue", tags: "gh:fixture/project#1" }, { cwd: root, pmRoot });
    const payload = Buffer.from(JSON.stringify({ action: "opened", repository: { full_name: "fixture/project" }, issue: { number: 1 } }));
    const secret = "fixture-webhook-key";
    const signature = "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
    await acceptGithubWebhook(pmRoot, { repo: "fixture/project", delivery: "delivery-1", event: "issues", payload, secret, signature });

    const scenarios = [
      { status: 405, method: "POST", path: "/graphql", exitCode: 1, args: ["github", "import", "fixture/project", "--issue", "1"] },
      { status: 404, method: "POST", path: "/graphql", exitCode: 1, args: ["github", "import", "fixture/project", "--issue", "1"] },
      { status: 403, method: "GET", path: issuePath + "/timeline", exitCode: 1, args: ["github", "import", "fixture/project", "--issue", "1"] },
    ];
    const callerScenarios = [
      { status: 404, method: "GET", path: issuePath, exitCode: 3, args: ["github", "import", "fixture/project", "--issue", "1"] },
      { status: 403, method: "GET", path: "/repos/fixture/project/issues", exitCode: 1, args: ["github", "import", "fixture/project"] },
      { status: 404, method: "GET", path: "/repos/fixture/project", exitCode: 3, args: ["github", "validate", "fixture/project"] },
      { status: 403, method: "GET", path: "/repos/fixture/project/pulls", exitCode: 1, args: ["github", "closeout", "--repo", "fixture/project", "--since", "2026-11-01"] },
      { status: 422, method: "POST", path: "/graphql", exitCode: 1, args: ["github", "project", "list", "fixture"] },
      { status: 401, method: "POST", path: "/graphql", exitCode: 1, args: ["github", "webhook", "reconcile", "fixture/project"] },
    ];
    for (const runner of ["npm", "bun"]) {
      for (const format of ["json", "toon"]) {
        const cases = runner === "npm" && format === "json" ? [...scenarios, ...callerScenarios] : scenarios;
        for (const scenario of cases) {
          await t.test(`${runner}/${format} ${scenario.args.join(" ")} ${scenario.method} ${scenario.status}`, async () => {
            const server = await startMockGithub((req, res) => {
              const pathname = req.url?.split("?")[0];
              if (pathname === scenario.path) jsonResponse(res, scenario.status, { message: "Private provider response" });
              else if (pathname === issuePath) jsonResponse(res, 200, closedIssue);
              else if (pathname === issuePath + "/timeline") jsonResponse(res, 200, []);
              else jsonResponse(res, 400, {});
            });
            try {
              const args = ["--path", pmRoot, "--output-format", format, ...scenario.args];
              const prefix = runner === "npm" ? ["exec", "--offline", "--", "pm"] : ["--bun", cli];
              const result = await boundedCli(runner, [...prefix, ...args], root, { ...environment, PM_GITHUB_API_BASE: server.baseUrl });
              assert.equal(result.timedOut, false, result.stderr);
              assert.equal(result.code, scenario.exitCode, result.stderr + result.stdout);
              assert.doesNotMatch(result.stderr, /extension_command_handler_failed|Private provider response/);
              const code = `github_api_http_${scenario.status}`;
              assert.match(result.stderr, new RegExp(code));
              const diagnostic = scenario.args[1] === "closeout"
                ? /GitHub GET \/repos\/fixture\/project\/pulls failed; verify token read access and retry: HTTP 403/
                : new RegExp(`HTTP ${scenario.status} for ${scenario.method} ${scenario.path}`);
              assert.match(result.stderr, diagnostic);
              assert.match(result.stderr, /Check the GitHub endpoint, request parameters and token permissions before retrying\./);
              if (format === "json") {
                const start = result.stderr.search(/^\{$/m);
                assert.ok(start >= 0, result.stderr);
                const problem = JSON.parse(result.stderr.slice(start)) as Record<string, unknown>;
                assert.equal(problem.code, code);
                assert.equal(problem.exit_code, scenario.exitCode);
                assert.deepEqual(problem.details, { status: scenario.status, method: scenario.method, path: scenario.path });
                assert.match(String(problem.required), /token permissions/);
              }
              assert.equal(server.requests.filter(req => req.method === scenario.method && req.url.split("?")[0] === scenario.path).length, 1);
            } finally { await server.close(); }
          });
        }
      }
    }
  });
});
