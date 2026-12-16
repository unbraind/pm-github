/** Durable package-owned state uses the SDK's sibling-file writer before publication. */
import { writeFileAtomic } from "@unbrained/pm-cli/sdk";
// Resolve each operation at call time so filesystem fault tests work under Node and Bun.
import fs from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { randomUUID } from "node:crypto";

/** A fully written and flushed candidate that is still invisible to state readers. */
export interface StagedGithubState {
  file: string;
  staged: string;
}

/** Exclusive publication never overwrites a peer's existing plan or lease. */
export interface GithubStateWriteOptions {
  exclusive?: boolean;
  /** Flush the directory entry even if another writer already created the directory. */
  syncParent?: boolean;
  /** Platform seam for portability tests; filesystem operations remain native. */
  platform?: () => NodeJS.Platform;
  /** Observation/fault-injection boundary after fsync and before publication. */
  onStaged?: (context: StagedGithubState) => void | Promise<void>;
  /** Optional directory flush used to exercise post-publication failures. */
  syncDirectory?: (directory: string, platform: NodeJS.Platform) => Promise<void>;
}

/** Writable file handles support Windows FlushFileBuffers; Windows cannot fsync directories. */
export function githubStateSyncMode(platform: NodeJS.Platform = process.platform): "file-only" | "file-and-directory" {
  return platform === "win32" ? "file-only" : "file-and-directory";
}

/** Flush a complete file, or a directory only where the platform supports it. */
export async function syncGithubStatePath(target: string, directory: boolean, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (directory && githubStateSyncMode(platform) === "file-only") return;
  const handle = await fs.open(target, directory ? "r" : "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Fence a retained import plan's directory entry before opening or resuming an SDK journal. */
export async function syncGithubImportPlanDirectory(pmRoot: string): Promise<void> {
  const transactions = join(pmRoot, "transactions");
  try { await syncGithubStatePath(join(transactions, "pm-github"), true); }
  catch (error: unknown) {
    // The ownership guard also runs for non-transactional writes.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // Another process may have created both directories without flushing their parents.
  await syncGithubStatePath(transactions, true);
  await syncGithubStatePath(pmRoot, true);
}

/** Remove the staging name before flushing that removal and any newly created ancestors. */
async function finishGithubState(staged: string, created: string | undefined, syncParent: boolean | undefined, platform: NodeJS.Platform,
  syncDirectory: GithubStateWriteOptions["syncDirectory"]): Promise<void> {
  const directory = dirname(staged);
  try {
    await fs.unlink(staged).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  } finally {
    const last = created ? dirname(created) : syncParent ? dirname(directory) : directory;
    for (let current = directory; ; current = dirname(current)) {
      if (syncDirectory) await syncDirectory(current, platform);
      else await syncGithubStatePath(current, true, platform);
      if (current === last || current === dirname(current)) break;
    }
  }
}

/** Publish complete fsynced bytes without revoking a name another process can already use. */
export async function writeGithubStateAtomic(file: string, contents: string, options: GithubStateWriteOptions = {}): Promise<void> {
  const platform = (options.platform ?? (() => process.platform))();
  const directory = dirname(file);
  const created = await fs.mkdir(directory, { recursive: true });
  const staged = join(directory, `.${basename(file)}.${randomUUID()}.stage`);
  let publishedLease = false;
  let exclusiveRefused = false;
  try {
    if (options.exclusive) {
      // Preserve O_EXCL semantics even when an existing owner's directory is read-only.
      // The early check is a hint. link() remains the race-safe authority.
      const exists = await fs.lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) throw Object.assign(new Error("Durable state already exists"), { code: "EEXIST" });
    }
    await writeFileAtomic(staged, contents, { createParentDirectories: false });
    await syncGithubStatePath(staged, false, platform);
    await options.onStaged?.({ file, staged });
    if (options.exclusive) {
      await fs.link(staged, file);
      // Comment-sync leases coordinate live processes. Their caller must receive
      // the release handle after link succeeds, even if directory flushing fails.
      publishedLease = basename(directory) === "locks" && /^pm-github\.comment-sync\..*\.lock(?:\.break)?$/.test(basename(file));
    } else await fs.rename(staged, file);
  } catch (error: unknown) {
    exclusiveRefused = options.exclusive === true;
    throw error;
  } finally {
    await finishGithubState(staged, created, options.syncParent, platform, options.syncDirectory).catch(error => {
      // Keep the original refusal, including EEXIST when a peer won. A
      // visible plan is retained even when its directory flush fails.
      if (!exclusiveRefused && !publishedLease) throw error;
    });
  }
}

/** Publish an exclusive, uniquely proved reservation before dispatch, or undo only that unsent attempt under the caller's ownership fence. */
export async function reserveGithubState(file: string, candidate: string, options: {
  syncParent?: boolean;
  onCleanupError?: (error: unknown, cleanup: unknown) => never;
}): Promise<void> {
  try {
    await writeGithubStateAtomic(file, candidate, { exclusive: true, syncParent: options.syncParent });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    try {
      // A failure after publication may leave the name visible. The exact
      // record (including attempt proof) distinguishes it from a peer's state.
      const published = await fs.readFile(file, "utf8").catch((readError: NodeJS.ErrnoException) => {
        if (readError.code !== "ENOENT") throw readError;
        return undefined;
      });
      if (published === candidate) {
        await fs.rm(file, { force: true });
        await syncGithubStatePath(dirname(file), true);
      }
    } catch (cleanup) {
      options.onCleanupError?.(error, cleanup);
    }
    throw error;
  }
}
