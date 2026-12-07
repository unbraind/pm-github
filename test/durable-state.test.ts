/** Platform selection is stubbed; publication and fsync use the real filesystem. */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, readFile, rm, unlink, writeFile, readdir, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { githubStateSyncMode, syncGithubStatePath, writeGithubStateAtomic } from "../durable-state.ts";
import { flushGithubWebhookState } from "../webhooks.ts";

for (const platform of ["win32", "linux", "darwin"] as const) test(`durable state uses writable file sync and supported directory sync (${platform})`, async () => {
  assert.equal(githubStateSyncMode(platform), platform === "win32" ? "file-only" : "file-and-directory");
  const root = await mkdtemp(join(tmpdir(), "github-sync-mode-"));
  try {
    const file = join(root, "nested/state.json");
    let platformChecks = 0;
    const options = { platform: () => { platformChecks++; return platform; },
      syncDirectory: async (target: string, selected: NodeJS.Platform) => {
        assert.equal(selected, platform, "the selector forwards the requested platform");
        await syncGithubStatePath(target, true, process.platform);
      } };
    await writeGithubStateAtomic(file, '{"sequence":1}', options);
    await writeGithubStateAtomic(file, '{"sequence":2}', options);
    assert.equal(await readFile(file, "utf8"), '{"sequence":2}');
    assert.equal(githubStateSyncMode(), process.platform === "win32" ? "file-only" : "file-and-directory");
    const missing = join(root, "absent");
    await syncGithubStatePath(missing, true, "win32");
    await assert.rejects(syncGithubStatePath(missing, false, "win32"), { code: "ENOENT" });
    await syncGithubStatePath(file, false, "win32");
    assert.equal(platformChecks, 2);
    await flushGithubWebhookState(file, () => { platformChecks++; return process.platform; });
    assert.equal(platformChecks, 3);
    await assert.rejects(() => writeGithubStateAtomic(file, "collision", { ...options, exclusive: true }), (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST");
    assert.equal(await readFile(file, "utf8"), '{"sequence":2}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows file-only publication fsyncs a writable file before exposing it", { skip: Boolean(process.versions.bun) }, async () => {
  const root = await mkdtemp(join(tmpdir(), "github-win32-sync-"));
  const file = join(root, "subdirectory/state.json");
  const open = fs.promises.open;
  let flushes = 0;
  fs.promises.open = async (target, flags, mode) => {
    assert.equal(flags, "r+", "the state writer must not open directories on Windows");
    const handle = await open(target, flags, mode);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); flushes++; };
    return handle;
  };
  syncBuiltinESMExports();
  try {
    await writeGithubStateAtomic(file, "candidate", {
      platform: () => "win32", syncParent: true,
      onStaged: () => { assert.equal(flushes, 1, "the file was flushed before publication"); },
    });
    assert.equal(await readFile(file, "utf8"), "candidate");
    assert.equal(flushes, 1);
  } finally {
    Object.assign(fs.promises, { open });
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

for (const replacement of ["unchanged", "missing", "same-device successor"] as const) test(`Failed exclusive flush never revokes a visible publication (${replacement})`, async () => {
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
    if (replacement === "missing") await writeGithubStateAtomic(file, "retry", { exclusive: true });
    else await assert.rejects(writeGithubStateAtomic(file, "retry", { exclusive: true }), { code: "EEXIST" });
    assert.equal(await readFile(file, "utf8"), { unchanged: "candidate", missing: "retry", "same-device successor": "successor" }[replacement]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("staging names are removed before a successful directory flush", async () => {
  const root = await mkdtemp(join(tmpdir(), "github-stage-flush-"));
  try {
    const file = join(root, "recovery.json");
    await writeGithubStateAtomic(file, "plan", { exclusive: true, syncDirectory: async () => {
      assert.deepEqual(await readdir(root), ["recovery.json"]);
      assert.equal(await readFile(file, "utf8"), "plan");
    } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an exclusive collision remains contention even when the directory flush also fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "github-collision-flush-"));
  try {
    const file = join(root, "plan.json");
    await assert.rejects(writeGithubStateAtomic(file, "candidate", {
      exclusive: true,
      onStaged: async () => { await writeFile(file, "winner", { flag: "wx" }); },
      syncDirectory: () => Promise.reject(Object.assign(new Error("Directory could not flush"), { code: "EIO" })),
    }), { code: "EEXIST" });
    assert.deepEqual(await readdir(root), ["plan.json"]);
    assert.equal(await readFile(file, "utf8"), "winner");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("staging removal errors preserve the primary exclusive failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "github-stage-cleanup-"));
  try {
    const file = join(root, "plan.json");
    let flushed = false;
    const primary = new Error("Stage became a directory before publication");
    await assert.rejects(writeGithubStateAtomic(file, "candidate", {
      exclusive: true,
      onStaged: async ({ staged }) => {
        await unlink(staged);
        await mkdir(staged);
        throw primary;
      },
      syncDirectory: async () => { flushed = true; throw new Error("Directory could not flush after staging removal failed"); },
    }), error => error === primary);
    assert.equal(flushed, true);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a visible comment-sync lease and breaker survive a flush error for their live owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "github-visible-lock-"));
  try {
    const directory = join(root, "locks");
    await mkdir(directory);
    const lease = "pm-github.comment-sync.fixture.lock";
    const syncDirectory = () => Promise.reject(Object.assign(new Error("Directory could not flush"), { code: "EIO" }));
    for (const name of [lease, lease + ".break"]) {
      const file = join(directory, name);
      await writeGithubStateAtomic(file, "owner", { exclusive: true, syncDirectory });
      await assert.rejects(writeGithubStateAtomic(file, "contender", { exclusive: true, syncDirectory }), { code: "EEXIST" });
      assert.equal(await readFile(file, "utf8"), "owner");
      await unlink(file);
    }
    const plan = join(directory, "plan.json");
    await assert.rejects(writeGithubStateAtomic(plan, "source", { exclusive: true, syncDirectory }), { code: "EIO" });
    assert.deepEqual(await readdir(directory), ["plan.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("an exclusive staging throw retains an undefined rejection value", async () => {
  const root = await mkdtemp(join(tmpdir(), "github-stage-no-error-object-"));
  try {
    const file = join(root, "plan.json");
    await assert.rejects(writeGithubStateAtomic(file, "candidate", {
      exclusive: true,
      onStaged: () => { throw undefined; },
      syncDirectory: async () => { assert.deepEqual(await readdir(root), []); },
    }), error => error === undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
