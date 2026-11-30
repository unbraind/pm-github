/**
 * Verify the exact four-caller rollout recorded in issue 297. This acceptance
 * check is run on demand so subsequent Dependabot releases can advance freely.
 * Pass a caller name plus its recorded merge commit, or use --local for fixtures.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isScalar, parseDocument } from "yaml";

const callerMergeCommits = new Map([
  ["pm-rl", "86137ef061f241ef58e9cc359d87ba40a4aa197c"],
  ["pm-web", "9a7df386b9d2ecbee4b51179ac9241f83a969daa"],
  ["pm-vcs", "77a9e0617ad011561357fda825baf68e1d455781"],
  ["pm-hypothesis", "3051133277e401446b5c802c752bfcefaaa2879b"],
]);
const releaseCommit = "e2935041a74e4b31938504a0e57d207aa1a427bb";
const [caller, revision, directory] = process.argv.slice(2);
const mergeCommit = callerMergeCommits.get(caller);
assert.ok(mergeCommit, "expected a rollout caller");
assert.ok(revision && (revision === "--local" ? directory : /^[0-9a-f]{40}$/.test(revision) && !directory),
  "pass the recorded merge commit SHA, or --local followed by the caller checkout");
if (revision !== "--local") {
  assert.equal(revision, mergeCommit, caller + " must be checked at its recorded rollout commit");
}

/** Read the same YAML from the public commit or a local copy used for revert proofs. */
function document(path: string) {
  const source = revision === "--local"
    ? readFileSync(join(directory!, path), "utf8")
    : execFileSync("gh", ["api", "-H", "Accept: application/vnd.github.raw+json",
      `repos/unbraind/${caller}/contents/${path}?ref=${revision}`], { encoding: "utf8" });
  const parsed = parseDocument(source);
  assert.deepEqual(parsed.errors, [], path);
  return parsed;
}

const kinds = caller === "pm-hypothesis" ? ["sync"] : ["sync", "closeout"];
const workflows = kinds.map(kind => ({
  path: `.github/workflows/pm-github-${kind}.yml`,
  job: ["jobs", `gated-${kind}`],
}));
for (const { path, job } of workflows) {
  const workflow = document(path);
  const pin = workflow.getIn([...job, "uses"], true);
  assert.ok(isScalar(pin), path);
  assert.equal(pin.value, `unbraind/pm-github/${path}@${releaseCommit}`, path);
  assert.equal(pin.comment?.trim(), "pm-github 2026.11.28", path);
  assert.equal(workflow.hasIn([...job, "with", "pm-github-version"]), false, path);
}

/** Match a dependency as Dependabot does, treating only '*' as a wildcard. */
function matchesDependabotPattern(pattern: string, dependency: string): boolean {
  const expression = pattern.split(/\*+/).map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join(".*");
  return new RegExp(`^${expression}$`, "i").test(dependency);
}

type DependabotGroup = { patterns?: string[]; "exclude-patterns"?: string[] | string };
const updates: { "package-ecosystem": string; directory: string; groups?: Record<string, DependabotGroup> }[] =
  document(".github/dependabot.yml").toJS().updates;
const actions = updates.find(update => update["package-ecosystem"] === "github-actions" && update.directory === "/");
const group = actions?.groups?.["pm-github-workflows"];
assert.ok(group && group.patterns?.includes("unbraind/pm-github/*"),
  "Dependabot must group the pm-github reusable workflows");
const excludePatterns = group["exclude-patterns"];
const exclusions = typeof excludePatterns === "string" ? [excludePatterns] : excludePatterns ?? [];
for (const { path } of workflows) {
  const dependency = `unbraind/pm-github/${path}`;
  assert.ok(!exclusions.some(pattern => matchesDependabotPattern(pattern, dependency)),
    `Dependabot must include ${dependency} without a matching exclude-pattern`);
}
console.log(`${caller} passed the 2026.11.28 workflow, extension and Dependabot pin checks.`);
