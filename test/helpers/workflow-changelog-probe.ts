import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const probe = fileURLToPath(new URL("../../.github/scripts/changelog-capability.mjs", import.meta.url));
const publisher = fileURLToPath(new URL("../../.github/scripts/pr-publication.sh", import.meta.url));
const sha = "a".repeat(40);

/** Replay immutable workflow asset downloads while running the real production scripts. */
export function workflowChangelogProbe(tools: string, searchPath = process.env.PATH): NodeJS.ProcessEnv {
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "curl"), `#!/usr/bin/env bash
set -euo pipefail
case "\${@: -1}" in
  "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/changelog-capability.mjs")
    cat -- "$WORKFLOW_CHANGELOG_PROBE"
    ;;
  "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/pr-publication.sh")
    cat -- "$WORKFLOW_PR_PUBLISHER"
    ;;
  *) PATH="$WORKFLOW_ORIGINAL_PATH" exec curl "$@" ;;
esac
`, { mode: 0o755 });
  return { PATH: tools + delimiter + searchPath, WORKFLOW_SHA: sha, WORKFLOW_CHANGELOG_PROBE: probe,
    WORKFLOW_PR_PUBLISHER: publisher, WORKFLOW_ORIGINAL_PATH: searchPath };
}

/** Read the real committed verifier without running the caller's capability probe. */
export function scopeFixtureVerifier(): string {
  return execFileSync(process.execPath, [probe, "--print-scope-verifier"], {
    encoding: "utf8", env: { ...process.env, NPM_PROJECT_PATH: "." },
  }).trimEnd();
}

/** Bind a synthetic scope fixture before any later replay mutates its file. */
export function scopeFixtureEnvironment(directory: string): NodeJS.ProcessEnv {
  return {
    PM_GITHUB_SCOPE_VERIFIER: scopeFixtureVerifier(),
    PM_GITHUB_SCOPE_SHA256: createHash("sha256").update(readFileSync(join(directory, "pm-github-sync-scope.sh"))).digest("hex"),
  };
}

/** Model Actions passing the generation step's outputs to each new shell. */
export const loadScopeFixtureOutputs = `if [[ -f "\${GITHUB_OUTPUT:-}" ]]; then
  fixture_scope_digest="$(sed -n 's/^sha256=//p' "$GITHUB_OUTPUT" | tail -n 1)"
  if [[ -n "$fixture_scope_digest" ]]; then
    export PM_GITHUB_SCOPE_SHA256="$fixture_scope_digest"
    export PM_GITHUB_SCOPE_VERIFIER="$(awk '/^verifier<<SCOPE_VERIFIER$/ { body=""; reading=1; next }
      /^SCOPE_VERIFIER$/ { reading=0; next }
      reading { body=body $0 "\\n" }
      END { printf "%s", body }' "$GITHUB_OUTPUT")"
  fi
fi
`;
