import { mkdirSync, writeFileSync } from "node:fs";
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
    [[ "\${@: -3:1}" == --output ]]
    cp -- "$WORKFLOW_CHANGELOG_PROBE" "\${@: -2:1}"
    ;;
  "https://raw.githubusercontent.com/unbraind/pm-github/$WORKFLOW_SHA/.github/scripts/pr-publication.sh")
    [[ "\${@: -3:1}" == --output ]]
    cp -- "$WORKFLOW_PR_PUBLISHER" "\${@: -2:1}"
    ;;
  *) PATH="$WORKFLOW_ORIGINAL_PATH" exec curl "$@" ;;
esac
`, { mode: 0o755 });
  return { PATH: tools + delimiter + searchPath, WORKFLOW_SHA: sha, WORKFLOW_CHANGELOG_PROBE: probe,
    WORKFLOW_PR_PUBLISHER: publisher, WORKFLOW_ORIGINAL_PATH: searchPath };
}
