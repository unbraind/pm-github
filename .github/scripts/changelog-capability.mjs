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

    const help = execFileSync(launcher, ["--help"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      timeout: 10000, maxBuffer: 65536, killSignal: "SIGKILL",
    });
    return /^[ \t]+--check-pending(?:[ \t]|$)/m.test(help);
  } catch {
    // Missing or unreadable metadata or launcher retains legacy policy.
    return false;
  }
}

// Only this fixed-format verdict is sourced by the workflow.
console.log("legacy_changelog=" + !supportsTrackerOnly());
