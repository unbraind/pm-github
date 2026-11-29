/**
 * Verify the exact four-caller rollout recorded in issue 297. This acceptance
 * check is run on demand so subsequent Dependabot releases can advance freely.
 * Pass a caller name plus its Git commit, or a caller name plus --local and a checkout.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isScalar, parseDocument } from "yaml";

const [caller, revision, directory] = process.argv.slice(2);
assert.ok(caller && ["pm-rl", "pm-web", "pm-vcs", "pm-hypothesis"].includes(caller), "expected a rollout caller");
assert.ok(revision && (revision === "--local" ? directory : /^[0-9a-f]{40}$/.test(revision) && !directory),
  "pass the caller commit SHA, or --local followed by the caller checkout");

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

for (const kind of caller === "pm-hypothesis" ? ["sync"] : ["sync", "closeout"]) {
  const file = `pm-github-${kind}.yml`;
  const workflow = document(`.github/workflows/${file}`);
  const job = ["jobs", `gated-${kind}`];
  const pin = workflow.getIn([...job, "uses"], true);
  assert.ok(isScalar(pin), file);
  assert.equal(pin.value, `unbraind/pm-github/.github/workflows/${file}@e2935041a74e4b31938504a0e57d207aa1a427bb`, file);
  assert.equal(pin.comment?.trim(), "pm-github 2026.11.28", file);
  assert.equal(workflow.hasIn([...job, "with", "pm-github-version"]), false, file);
}

const updates: { "package-ecosystem": string; directory: string; groups?: Record<string, { patterns: string[] }> }[] =
  document(".github/dependabot.yml").toJS().updates;
const actions = updates.find(update => update["package-ecosystem"] === "github-actions" && update.directory === "/");
assert.ok(actions?.groups?.["pm-github-workflows"]?.patterns.includes("unbraind/pm-github/*"),
  "Dependabot must group both reusable workflows");
console.log(`${caller} passed the 2026.11.28 workflow, extension and Dependabot pin checks.`);
