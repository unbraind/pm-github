/** Platform selection is stubbed; publication and fsync use the real filesystem. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { githubStateSyncMode, syncGithubStatePath, writeGithubStateAtomic } from "../durable-state.ts";
import { flushGithubWebhookState } from "../webhooks.ts";

for (const platform of ["win32", "linux", "darwin"] as const) test(`durable state uses writable file sync and supported directory sync (${platform})`, async () => {
  assert.equal(githubStateSyncMode(false, platform), "r+", "FlushFileBuffers requires a writable file handle");
  assert.equal(githubStateSyncMode(true, platform), platform === "win32" ? undefined : "r");
  const root = await mkdtemp(join(tmpdir(), "github-sync-mode-"));
  try {
    const file = join(root, "nested/state.json");
    let platformChecks = 0;
    const options = { platform: () => { platformChecks++; return process.platform; },
      syncDirectory: async (target: string, selected: NodeJS.Platform) => {
        assert.equal(selected, process.platform, "native filesystem calls use the actual platform");
        await syncGithubStatePath(target, true, selected);
      } };
    await writeGithubStateAtomic(file, '{"sequence":1}', options);
    await writeGithubStateAtomic(file, '{"sequence":2}', options);
    assert.equal(await readFile(file, "utf8"), '{"sequence":2}');
    assert.equal(githubStateSyncMode(false), "r+");
    assert.equal(githubStateSyncMode(true), process.platform === "win32" ? undefined : "r");
    await syncGithubStatePath(join(root, "absent-directory"), true, "win32");
    await syncGithubStatePath(file, false);
    assert.equal(platformChecks, 2);
    await flushGithubWebhookState(file, options.platform);
    assert.equal(platformChecks, 3);
    await assert.rejects(() => writeGithubStateAtomic(file, "collision", { ...options, exclusive: true }), (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST");
    assert.equal(await readFile(file, "utf8"), '{"sequence":2}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const replacement of ["unchanged", "missing", "same-device successor"] as const) test(`Failed exclusive flush cleans up only its own published inode (${replacement})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "github-exclusive-flush-"));
  const file = join(root, "lease");
  const failure = Object.assign(new Error("Directory flush failed"), { code: "EIO" });
  try {
    await assert.rejects(writeGithubStateAtomic(file, "candidate", { exclusive: true, syncDirectory: async () => {
      assert.equal(await readFile(file, "utf8"), "candidate", "the directory flush is post-publication");
      if (replacement !== "unchanged") await unlink(file);
      if (replacement === "same-device successor") await writeFile(file, "successor", { flag: "wx" });
      throw failure;
    } }), error => error === failure);
    if (replacement === "same-device successor") await assert.rejects(writeGithubStateAtomic(file, "retry", { exclusive: true }), { code: "EEXIST" });
    else await writeGithubStateAtomic(file, "retry", { exclusive: true });
    assert.equal(await readFile(file, "utf8"), replacement === "same-device successor" ? "successor" : "retry");
  } finally { await rm(root, { recursive: true, force: true }); }
});
