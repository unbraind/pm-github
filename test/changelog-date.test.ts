/** Exercise the release date gate on fixtures and with the pinned generator. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve(import.meta.dirname, "../scripts/verify-release-changelog-date.sh");
const scanner = "verify-release-changelog-invocations.ts";
const generator = "pm-changelog --release-version-from-package";
const versionDate = "--date-from-version";

test("the changelog-date control's heading grammar accepts and rejects the matrix it claims to", () => {
  const run = spawnSync("bash", [script, "--self-test"], { encoding: "utf-8" });
  assert.equal(
    run.status,
    0,
    `the heading grammar disagreed with its own matrix:\n${run.stdout}\n${run.stderr}`,
  );
  // A self-test that silently checked nothing would also exit 0, so require the
  // matrix to have actually run.
  assert.ok(
    run.stdout.includes("ok - reject ## 2026.1.2 - 2026-13-40"),
    "the impossible-date case must be exercised, not skipped",
  );
  assert.ok(
    run.stdout.includes("ok - accept ## 2026.1.2"),
    "the bare-version case must be exercised, not skipped",
  );
});

/** Store executable bodies and run the real verifier without executing the fixture's hooks. */
function verifyFixture(
  scripts: Record<string, string>,
  workflow: string,
  generatorFailure = "",
) {
  const root = mkdtempSync(join(tmpdir(), "pm-github-changelog-date-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    copyFileSync(script, join(root, "scripts/verify-release-changelog-date.sh"));
    symlinkSync(resolve(import.meta.dirname, "../scripts", scanner), join(root, "scripts", scanner));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
    writeFileSync(join(root, ".github/workflows/probe.yaml"), workflow);
    writeFileSync(join(root, "node_modules/.bin/pm-changelog"), [
      "#!/usr/bin/env bash",
      'heading="## 2026.1.2"',
      'case "${!#}" in',
      '  --date-from-version) heading="$heading - 2026-01-02" ;;',
      '  --date-fallback=*) heading="$heading - ${!#}"; heading="${heading/--date-fallback=/}" ;;',
      '  ????-??-??) heading="$heading - ${!#}" ;;',
      "esac",
      generatorFailure,
      'printf "%s\\n" "$heading"',
      "",
    ].join("\n"), { mode: 0o755 });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "package.json", ".github/workflows/probe.yaml"], { cwd: root });
    return spawnSync("bash", ["scripts/verify-release-changelog-date.sh"], { cwd: root, encoding: "utf8" });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

/** Build a workflow step with a block scalar, preserving shell continuations. */
function workflowStep(body: string): string {
  return `jobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${body.split("\n").map(line => `          ${line}`).join("\n")}\n`;
}

const accepted = [
  ["version-derived date", `${generator} ${versionDate}`, "", 1],
  ["space-form pin", `${generator} --date-fallback 2026-12-09`, "", 1],
  ["equals-form leap-day pin", `${generator} "--date-fallback=2000-02-29"`, "", 1],
  ["one valid policy per invocation", `${generator} ${versionDate} && ${generator} --date-fallback 2026-12-09`, "", 2],
  ["workflow continuation and quoted day", "", workflowStep(`npx --no-install ${generator} \\\n  --date-fallback '2026-12-09'`), 1],
  ["other runtime calls with variables", `node "$TOOL" --release-notes && node other.js --since-previous-tag "$DAY" && ${generator} ${versionDate}`, "", 1],
  ["node-launched generator with a pinned day", `node ./node_modules/pm-changelog/dist/cli.js --release-version-from-package --date-fallback 2026-12-09`, "", 1],
] as const;

for (const [label, command, workflow, count] of accepted) {
  test(`accepts ${label}`, () => {
    const run = verifyFixture({ release: command }, workflow);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`ok - ${count} generator invocation\\(s\\), each with`));
  });
}

const missing = /missing --date-from-version or a pinned --date-fallback day/;
const explicit = /must pin an explicit YYYY-MM-DD day/;
const impossible = /does not exist on the calendar/;
const refused = [
  ["bare fallback", `${generator} --date-fallback`, "", explicit],
  ["bare fallback preceding a version flag", `pm-changelog --date-fallback --release-version-from-package && ${generator} ${versionDate}`, "", explicit],
  ["fallback with an empty equals operand", `${generator} --date-fallback=`, "", explicit],
  ["nonliteral fallback", `${generator} --date-fallback "$RELEASE_DAY"`, "", explicit],
  ["malformed day", `${generator} --date-fallback 2026-2-9`, "", explicit],
  ["rolled-over day", `${generator} --date-fallback 2026-02-29`, "", impossible],
  ["out-of-range day", `${generator} --date-fallback=2026-13-01`, "", impossible],
  ["conflicting policies", `${generator} ${versionDate} --date-fallback=2026-12-09`, "", /mutually exclusive/],
  ["node-launched generator beside a compliant direct call", `${generator} ${versionDate} && node ./node_modules/pm-changelog/dist/cli.js --release-version-from-package`, "", missing],
  ["opaque node entry beside a compliant call", `${generator} ${versionDate} && node "$CHANGELOG_CLI" --release-version-from-package`, "", /entry must be a literal path/],
  ["opaque entry with an explicit release version", `${generator} ${versionDate} && node "$CHANGELOG_CLI" --release-version=2026.1.2`, "", /entry must be a literal path/],
  ["opaque bun entry with its own date policy", `${generator} ${versionDate} && bun "$(pick-cli)" --until-release-tag ${versionDate}`, "", /entry must be a literal path/],
  ["explicit heading override", `${generator} ${versionDate} --date=2026-12-09`, "", /explicit --date overrides/],
  ["another invocation's flag", `${generator} ${versionDate} && ${generator}`, "", missing],
  ["a trailing shell comment's flag", `${generator} # ${versionDate}`, "", missing],
  ["a flag passed to pm, not the generator", `${generator} --pm-arg ${versionDate}`, "", missing],
  ["a workflow's other step command lending its flag", `${generator} ${versionDate}`, workflowStep(`echo "${versionDate}"\n${generator}`), missing],
  ["a scan without a real versioned generator", "", workflowStep(`> probe.log\necho ${generator} ${versionDate}\npm-changelog --stdout`), /no versioned pm-changelog invocation found/],
] as const;

for (const [label, command, workflow, problem] of refused) {
  test(`refuses ${label}`, () => {
    const run = verifyFixture({ release: command }, workflow);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, problem);
  });
}

test("refuses a generator which reports the clock day for the space-form pin", () => {
  const run = verifyFixture({ release: `${generator} ${versionDate}` }, "", 'if [[ "${!#}" == ????-??-?? ]]; then heading="## 2026.1.2 - $(date -u +%F)"; fi');
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /FAIL: with --date-fallback .* expected/);
});

test("refuses a generator which exits unsuccessfully after printing the equals-form heading", () => {
  const run = verifyFixture({ release: `${generator} ${versionDate}` }, "", 'if [[ "${!#}" == --date-fallback=* ]]; then printf "%s\\n" "$heading"; exit 1; fi');
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /FAIL: with --date-fallback=.* the generator failed/);
});

test("the real generator honors both pinned spellings and the version-derived day", () => {
  const run = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { ...process.env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /the heading is version-derived: ## 2026\.1\.2 - 2026-01-02/);
  const pin = new Date().toISOString().slice(0, 10) === "2000-02-29" ? "2004-02-29" : "2000-02-29";
  for (const delimiter of [" ", "="]) {
    assert.ok(run.stdout.includes(`--date-fallback${delimiter}${pin} the heading uses the pinned day: ## 2026.1.2 - ${pin}`), run.stdout);
  }
});

test("the real verifier derives and pins the dates with an initialized zero-item tracker", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-github-empty-date-"));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  const checkout = resolve(import.meta.dirname, "..");
  const env = {
    ...process.env, PM_PATH: join(root, ".agents/pm"), PM_GLOBAL_PATH: join(root, "global"),
    PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", NPM_CONFIG_USERCONFIG: devNull,
  };
  const options = { cwd: root, env, encoding: "utf8" } as const;
  execFileSync("git", ["init", "--quiet"], options);
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/verify-release-changelog-date.sh"));
  copyFileSync(join(checkout, "scripts", scanner), join(root, "scripts", scanner));
  symlinkSync(join(checkout, "node_modules"), join(root, "node_modules"), "junction");
  writeFileSync(join(root, "package.json"), JSON.stringify({
    scripts: { notes: `${generator} ${versionDate}`, publishNotes: `${generator} --date-fallback 2026-01-03` },
  }));
  execFileSync("git", ["add", "--", "package.json"], options);
  /** Run the fixture's pinned PM CLI. */
  const pm = (...args: string[]) => execFileSync("npx", ["--no-install", "pm", ...args], options);
  pm("init", "--defaults", "--agent-guidance", "skip", "--prefix", "fixture", "--json");
  assert.deepEqual(JSON.parse(pm("list", "--all", "--json")).items, []);

  const run = spawnSync("bash", ["scripts/verify-release-changelog-date.sh"], options);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^ok - 2 generator invocation\(s\), each with/m);
  assert.match(run.stdout, /^ok - with the flag the heading is version-derived: ## 2026\.1\.2 - 2026-01-02$/m);
  const pin = new Date().toISOString().slice(0, 10) === "2000-02-29" ? "2004-02-29" : "2000-02-29";
  for (const delimiter of [" ", "="]) {
    const heading = `ok - with --date-fallback${delimiter}${pin} the heading uses the pinned day: ## 2026.1.2 - ${pin}`;
    assert.ok(run.stdout.split("\n").includes(heading), run.stdout);
  }
});
