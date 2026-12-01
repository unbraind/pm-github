/** Durable package-owned state uses the SDK's sibling-file writer before publication. */
import { lstatSync, unlinkSync } from "node:fs";
import { writeFileAtomic } from "@unbrained/pm-cli/sdk";
import { mkdir, open, link, rename, unlink, lstat } from "node:fs/promises";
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
  /** Platform seam for portability tests; filesystem operations remain native. */
  platform?: () => NodeJS.Platform;
  /** Observation/fault-injection boundary after fsync and before publication. */
  onStaged?: (context: StagedGithubState) => void | Promise<void>;
  /** Optional directory flush used to exercise post-publication failures. */
  syncDirectory?: (directory: string, platform: NodeJS.Platform) => Promise<void>;
}

/** Writable file handles support Windows FlushFileBuffers; Windows cannot fsync directories. */
export function githubStateSyncMode(directory: boolean, platform: NodeJS.Platform = process.platform): "r" | "r+" | undefined {
  return directory ? platform === "win32" ? undefined : "r" : "r+";
}

/** Flush a complete file, or a directory only where the platform supports it. */
export async function syncGithubStatePath(target: string, directory: boolean, platform: NodeJS.Platform = process.platform): Promise<void> {
  const mode = githubStateSyncMode(directory, platform);
  if (mode === undefined) return; // win32 has no supported directory-fsync path through Node.
  const handle = await open(target, mode);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Remove the failed publication only while it still names our staged inode. */
function removeFailedExclusivePublication(file: string, staged: string): void {
  try {
    const candidate = lstatSync(staged, { bigint: true });
    const current = lstatSync(file, { bigint: true });
    if (`${candidate.dev}:${candidate.ino}` === `${current.dev}:${current.ino}`) unlinkSync(file);
  } catch {
    // Cleanup is best effort. Preserve the error that made publication fail.
  }
}

/** Publish only complete fsynced bytes; atomic link preserves exclusive-create semantics. */
export async function writeGithubStateAtomic(file: string, contents: string, options: GithubStateWriteOptions = {}): Promise<void> {
  const platform = (options.platform ?? (() => process.platform))();
  const directory = dirname(file);
  const created = await mkdir(directory, { recursive: true });
  const staged = join(directory, `.${basename(file)}.${randomUUID()}.stage`);
  let linked = false;
  try {
    try {
      if (options.exclusive) {
        // Match O_EXCL even when an existing owner's directory is read-only.
        // This is an early contention hint; link() remains the race-safe authority.
        const exists = await lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        if (exists) throw Object.assign(new Error("Durable state already exists"), { code: "EEXIST" });
      }
      await writeFileAtomic(staged, contents, { createParentDirectories: false });
      await syncGithubStatePath(staged, false, platform);
      await options.onStaged?.({ file, staged });
      if (options.exclusive) {
        await link(staged, file);
        linked = true;
      } else await rename(staged, file);
    } finally {
      // The new directory's parent entry needs a flush even if staging failed.
      const last = created ? dirname(created) : directory;
      for (let current = directory; ; current = dirname(current)) {
        if (options.syncDirectory) await options.syncDirectory(current, platform);
        else await syncGithubStatePath(current, true, platform);
        if (current === last || current === dirname(current)) break;
      }
    }
  } catch (error: unknown) {
    // The staged name pins the original inode even if a successor took over.
    if (linked) removeFailedExclusivePublication(file, staged);
    throw error;
  } finally {
    // An interrupted process can leave an invisible stage on disk.
    await unlink(staged).catch(() => undefined);
  }
}
