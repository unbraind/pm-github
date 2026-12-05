import { readGithubWorkspace, canonicalGithubStatus } from "../workspace.ts";
/** Generate canonical PM release history plus explicitly tagged pending work. */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { listAllComplete } from "@unbrained/pm-cli/sdk";
import { isMainInvocation } from "./main-invocation.ts";

/** Subprocess boundary for deterministic generator startup and signal diagnostics. */
export type ChangelogRunner = (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;

/**
 * Render complete history without marking unfinished candidate items closed.
 *
 * Only the explicit `changelog-unreleased` tag admits a nonterminal item. Other
 * ongoing work cannot acquire a release entry just because it was claimed.
 * Dependency notes remain visible when a release window also contains PM work.
 *
 * @param root - Repository containing the tracker and release tags.
 * @param args - Optional pm-changelog arguments, including its check flag.
 * @param runner - Generator subprocess boundary for deterministic failures.
 * @returns The generator's status, or a failure when the complete read fails.
 */
export async function generateChangelog(root: string, args: readonly string[], runner: ChangelogRunner = spawnSync): Promise<number> {
  try {
    const workspace = await readGithubWorkspace(root);
    const corpus = await listAllComplete({}, { cwd: root, pmRoot: workspace.pmRoot, noExtensions: true });
    const items = corpus.items.filter(item => workspace.statuses.terminal_done_statuses.has(canonicalGithubStatus(item.status, workspace.statuses)) || item.tags?.includes("changelog-unreleased"));
    const cli = resolve(dirname(createRequire(import.meta.url).resolve("pm-changelog/package.json")), "dist/cli.js");
    // Pending entries from the tracker are part of this repository's canonical file.
    const generatorArgs = args.map(arg => arg === "--check" ? "--check-pending" : arg);
    const result = runner("node", [cli, "--stdin", "--pm-root", ".agents/pm", "--status", [...new Set(["closed", ...items.map(item => item.status)])].join(","),
      "--mode", "replace", "--output", "CHANGELOG.md", "--all-release-tags", "--release-version-from-package", "--dependency-updates",
      "--date-from-version", "--item-url-base", "https://github.com/unbraind/pm-github/blob/main/.agents/pm",
      "--respect-item-release", ...generatorArgs], {
      cwd: root, input: JSON.stringify({ items }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env },
    });
    if (result.status === null) {
      console.error(result.error ? "changelog: generator could not spawn." : `changelog: generator terminated by ${result.signal}.`);
      return 1;
    }
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.status;
  } catch {
    console.error("changelog: complete tracker read or generator invocation failed.");
    return 1;
  }
}

/**
 * Generate the changelog when this file is the process entry point.
 *
 * @param argv - Process argv to compare with the module URL.
 * @param moduleUrl - `import.meta.url` of this module.
 * @param root - Repository containing the tracker and release tags.
 * @param args - Arguments forwarded to the changelog generator.
 */
export async function generateChangelogIfMain(argv: readonly string[], moduleUrl: string, root: string, args: readonly string[]): Promise<void> {
  if (isMainInvocation(argv, moduleUrl)) process.exitCode = await generateChangelog(root, args);
}

await generateChangelogIfMain(process.argv, import.meta.url, resolve(import.meta.dirname, ".."), process.argv.slice(2));
