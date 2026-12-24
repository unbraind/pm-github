/** Audit date policies on executable changelog commands without running the hooks. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { executableShellBodies } from "pm-ops/attestation";
import { releaseHookCommand, tokenizeCommands, type ShellToken } from "pm-ops/shell-scan";

const FROM_VERSION = "--date-from-version";
const FALLBACK = "--date-fallback";
const VERSION_INPUT = /^(?:--release-version-from-package$|--(?:release-)?version(?:=|$))/;
const GENERATOR = /(?:^|\/)pm-changelog$/;
const RUNTIME = /(?:^|\/)(?:node|bun|deno)$/;
const GENERATOR_ONLY = /^--(?:release-version(?:-from-package)?|since-previous-tag|until-release-tag)(?:=|$)/;
const GENERATOR_SCRIPT = /(?:^|\/)pm-changelog\/.+\.[cm]?[jt]s$/;

/**
 * Return the generator's own argv: a direct `pm-changelog` call, or a runtime that launches a script
 * from the pm-changelog package (for example `node ./node_modules/pm-changelog/dist/cli.js`).
 */
function generatorArgs(command: readonly ShellToken[]): readonly ShellToken[] | undefined {
  if (GENERATOR.test(command[0].value)) return command.slice(1);
  if (!RUNTIME.test(command[0].value)) return undefined;
  const script = command.findIndex(({ value, unresolved }, index) => index > 0 && !unresolved && GENERATOR_SCRIPT.test(value));
  return script < 0 ? undefined : command.slice(script + 1);
}

/** A runtime entry held in a variable cannot be audited; generator-only options give the call away. */
function opaqueEntry(command: readonly ShellToken[]): boolean {
  const flag = command.findIndex(({ value }) => GENERATOR_ONLY.test(value));
  return RUNTIME.test(command[0].value) && command.slice(1, Math.max(flag, 1)).some(({ unresolved }) => unresolved);
}

/** Check a literal ISO day by round-tripping it through the UTC calendar. */
function pinnedDayProblem(operand: ShellToken | undefined, equals = false): string | undefined {
  const missing = `every ${FALLBACK} must pin an explicit YYYY-MM-DD day`;
  if (!operand || operand.unresolved) return missing;
  const day = equals ? operand.value.slice(FALLBACK.length + 1) : operand.value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return missing;
  if (new Date(day).toJSON()?.slice(0, 10) !== day) {
    return `a pinned ${FALLBACK} day does not exist on the calendar (${day})`;
  }
  return undefined;
}

/** Inspect one command's argv, never lending a date policy to a different invocation. */
function versionedInvocation(args: readonly ShellToken[]): { problems: string[] } | undefined {
  let versioned = false;
  let fromVersion = false;
  let pinned = false;
  const problems: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    const { value, unresolved } = word;
    if (value === "--pm-arg") {
      // The generator consumes the next word verbatim, even if it looks like a flag.
      index += 1;
    } else if (VERSION_INPUT.test(value)) {
      versioned = true;
    } else if (value === FROM_VERSION && !unresolved) {
      fromVersion = true;
    } else if (/^--date(?:=|$)/.test(value)) {
      problems.push("explicit --date overrides the release heading");
    } else if (value === FALLBACK || value.startsWith(`${FALLBACK}=`)) {
      const problem = value === FALLBACK
        ? pinnedDayProblem(args[index + 1])
        : pinnedDayProblem(word, true);
      if (problem) problems.push(problem);
      else {
        pinned = true;
        if (value === FALLBACK) index += 1;
      }
    }
  }
  if (!versioned) return undefined;
  if (problems.length === 0) {
    if (fromVersion && pinned) problems.push(`mutually exclusive ${FROM_VERSION} and ${FALLBACK}`);
    else if (!fromVersion && !pinned) problems.push(`missing ${FROM_VERSION} or a pinned ${FALLBACK} day`);
  }
  return { problems };
}

const tracked = execFileSync(
  "git", ["ls-files", "-z", "--", "package.json", ".github/workflows/*.yml", ".github/workflows/*.yaml"],
  { encoding: "utf8" },
).split("\0").filter(Boolean);
let count = 0;
for (const file of tracked) {
  for (const body of executableShellBodies({ file, text: readFileSync(file, "utf8") })) {
    for (const words of tokenizeCommands(body.text)) {
      const command = releaseHookCommand(words);
      const args = command && generatorArgs(command);
      if (!args) {
        if (command && opaqueEntry(command)) {
          console.error(`FAIL: ${file}:${body.line}: the generator entry must be a literal path to the pm-changelog CLI`);
          process.exitCode = 1;
        }
        continue;
      }
      const invocation = versionedInvocation(args);
      if (!invocation) continue;
      count += 1;
      for (const problem of invocation.problems) {
        console.error(`FAIL: ${file}:${body.line}: ${problem}`);
        process.exitCode = 1;
      }
    }
  }
}
if (count === 0) {
  console.error("FAIL: no versioned pm-changelog invocation found in tracked release sources");
  process.exitCode = 1;
} else if (!process.exitCode) {
  console.log(`ok - ${count} generator invocation(s), each with ${FROM_VERSION} or a pinned ${FALLBACK} day`);
}
