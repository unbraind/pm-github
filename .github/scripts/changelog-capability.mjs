import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const cwd = process.env.NPM_PROJECT_PATH;
const modules = join(cwd, "node_modules");
const launcher = join(modules, ".bin/pm-changelog");
const minimum = [2026n, 12n, 4n];

/** Read the metadata of the caller package that supplies the npm launcher. */
function installedVersion() {
  const unscoped = join(modules, "pm-changelog");
  const scoped = join(modules, "@unbrained/pm-changelog");
  const read = directory => JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))?.version;

  let target;
  try {
    target = resolve(dirname(launcher), readlinkSync(launcher));
  } catch (error) {
    if (error.code !== "EINVAL") throw error;
    // Some installs expose a regular-file launcher instead of an npm symlink.
  }
  if (target?.startsWith(scoped + sep)) return read(scoped);
  if (target?.startsWith(unscoped + sep)) return read(unscoped);
  try {
    return read(unscoped);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return read(scoped);
  }
}

/** Tracker-only publication requires both pending checks and stable release preservation. */
function supportsTrackerOnly() {
  try {
    const version = installedVersion();
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || /\s/.test(version)) return false;
    const parts = version.split(".").map(BigInt);
    const difference = parts.map((part, index) => part - minimum[index]).find(part => part !== 0n) ?? 0n;
    if (difference < 0n) return false;

    // npm launcher code may influence the verdict, not the attesting step's outputs.
    const env = { ...process.env };
    for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STATE", "GITHUB_STEP_SUMMARY"]) delete env[key];
    const help = execFileSync(launcher, ["--help"], {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      timeout: 10000, maxBuffer: 65536, killSignal: "SIGKILL",
    });
    return /^[ \t]+--check-pending(?:[ \t]|$)/m.test(help);
  } catch {
    // Missing or unreadable metadata or launcher retains legacy policy.
    return false;
  }
}

// The workflow exports this verifier from its pinned asset, not from runner state.
const scopeVerifier = String.raw`read_verified_scope() {
  local expected="$1" file="$2" payload='' digest=''
  if [[ "$expected" =~ ^[a-f0-9]{64}$ && -f "$file" && ! -L "$file" ]] &&
    ! IFS= read -r -d '' payload < "$file" &&
    digest="$(printf '%s' "$payload" | command -p sha256sum)" &&
    [[ "$digest" == "$expected "* ]]; then
    printf '%s' "$payload"
  else
    printf '::error title=PR_SCOPE_INTEGRITY::The generated scope helper did not match its trusted digest. Refusing to load it.\n' >&2
    return 1
  fi
}
read_verified_scope "$@"`;

if (process.argv[2] === "--print-scope-verifier") console.log(scopeVerifier);
else console.log("legacy_changelog=" + !supportsTrackerOnly());
