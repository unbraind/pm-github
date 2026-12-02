/** A second native writer inside the first Projects transition of a packed consumer test. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { create, deleteItem, mutateItem, readSettings, reopen, update } from "@unbrained/pm-cli/sdk";
import type { ExtensionModule, OnWriteHookContext } from "@unbrained/pm-cli/sdk/authoring";

/** Interleave edits after a real close for both the registered source command and the installed package. */
export async function editPullPeers(pmRoot: string, ctx: OnWriteHookContext) {
  const options = { pmRoot, noExtensions: true };
  if (ctx.op === "update" && ctx.item_id?.endsWith("-fulfilled-ztrigger") && ctx.changed_fields?.includes("status")) {
    const prefix = ctx.item_id.slice(0, -"ztrigger".length);
    await update(prefix + "canceled", { status: "canceled", closeReason: "Native cancellation after fulfillment" }, options);
    await update(prefix + "cycled", { status: "in_progress" }, options);
    await update(prefix + "cycled", { status: "open" }, options);
    await deleteItem(prefix + "deleted", {}, options);
    const old = Buffer.from(prefix + "moved").toString("hex");
    const next = Buffer.from(prefix + "canceled").toString("hex");
    await update(prefix + "moved", { removeTags: [`gh-project:acme/5#${old}`], addTags: [`gh-project:acme/5#${next}`] }, options);
    return;
  }
  if (ctx.op === "close" && ctx.item_id?.endsWith("-late-link-first")) {
    const prefix = ctx.item_id.slice(0, -"first".length);
    const id = prefix + "tag";
    await update(id, { addTags: [`gh-project:acme/5#${Buffer.from(id).toString("hex")}`] }, options);
    await update(prefix + "claimant", { addTags: [`gh-project:acme/5#${Buffer.from(prefix + "collision").toString("hex")}`] }, options);
    await mutateItem({ pmRoot, settings: await readSettings(pmRoot), id: prefix + "issue", op: "update", author: "fixture",
      mutate(document) {
        document.metadata.github_url = "https://github.com/acme/widgets/issues/59";
        return { changedFields: ["github_url"] };
      } });
    return;
  }
  if (ctx.op === "update:history:auto_create" && ctx.path.endsWith("-history-race-timed.jsonl")) {
    const prefix = basename(ctx.path, "timed.jsonl");
    await reopen(prefix + "peer", "Prerequisite reopened during history creation", {}, options);
    return;
  }
  if (ctx.op === "lock:create" && ctx.path.endsWith("-prerequisite-new-blocker.lock")) {
    const prefix = basename(ctx.path, "blocker.lock");
    const dependent = prefix + "dependent";
    if (existsSync(join(dirname(ctx.path), dependent + ".lock"))) {
      await mutateItem({ pmRoot, settings: await readSettings(pmRoot), id: prefix + "peer", op: "update", author: "fixture",
        mutate(document) {
          document.metadata.dependencies = [{ id: dependent, kind: "blocks" }];
          return { changedFields: ["dependencies"] };
        } });
    }
    return;
  }
  if (ctx.op === "lock:create" && ctx.path.endsWith("-timeout-cleanup-unrelated.lock")) {
    const prefix = basename(ctx.path, "unrelated.lock");
    const lock = JSON.parse(readFileSync(ctx.path, "utf8")) as { owner: string };
    if (lock.owner !== "pm-github:pull-graph") writeFileSync(join(pmRoot, prefix + "sibling-acquired"), "");
    return;
  }
  if (ctx.op === "lock:create" && ctx.path.endsWith("-timeout-cleanup-slow.lock")) {
    const prefix = basename(ctx.path, "slow.lock");
    if (existsSync(join(dirname(ctx.path), prefix + "dependent.lock"))) {
      await new Promise(resolve => { setTimeout(resolve, 5_500); });
    }
    return;
  }
  if (ctx.op === "lock:create" && ctx.path.endsWith("-source-set-blocker.lock")) {
    const prefix = basename(ctx.path, "blocker.lock");
    if (existsSync(join(dirname(ctx.path), prefix + "dependent.lock"))) {
      await create({ id: prefix + "new", type: "Task", title: "Prospective source created during lock acquisition" }, options);
    }
    return;
  }
  if (ctx.op === "close" && ctx.item_id?.endsWith("-reverse-foreign-first")) {
    const prefix = ctx.item_id.slice(0, -"first".length);
    await reopen(prefix + "global-peer", "Foreign namesake reopened", {}, options);
    await reopen(prefix + "external-peer", "Foreign namesake reopened", {}, options);
    return;
  }
  if (ctx.op === "close" && ctx.item_id?.endsWith("-terminal-first")) {
    const prefix = ctx.item_id.slice(0, -"first".length);
    await reopen(prefix + "peer", "Native prerequisite reopened", {}, options);
    await deleteItem(prefix + "vanished", {}, options);
    await update(prefix + "late", { dep: [`id=${prefix}added,kind=blocks`] }, options);
    return;
  }
  if (ctx.op === "update" && ctx.item_id?.endsWith("-fanout-peer-seed")) {
    const prefix = ctx.item_id.slice(0, -"seed".length);
    await create({ id: prefix + "new", title: "Native dependent after planning", type: "Task",
      status: "blocked", blockedBy: prefix + "blocker" }, options);
    return;
  }
  if (ctx.op === "close" && ctx.item_id?.endsWith("-fanout-peer-blocker")) {
    const prefix = ctx.item_id.slice(0, -"blocker".length);
    for (const id of ["selected", "unselected"]) {
      await update(prefix + id, { status: "canceled", closeReason: "Native cancellation" }, options);
    }
    await update(prefix + "rewired", { blockedBy: prefix + "seed" }, options);
    await update(prefix + "reason", { blockedReason: "Revised native reason" }, options);
    await update(prefix + "reason", { blockedReason: "Original native reason" }, options);
    await update(prefix + "working", { title: "Independent native title" }, options);
    return;
  }
  if (ctx.op === "update" && ctx.item_id?.endsWith("-fanout-peer-trigger") && ctx.changed_fields?.includes("status")) {
    const prefix = ctx.item_id.slice(0, -"trigger".length);
    await update(prefix + "after", { status: "canceled", closeReason: "Native edit after unblocking" }, options);
    return;
  }
  if (!ctx.item_id?.endsWith("-first") || !ctx.changed_fields?.includes("status")) return;
  const prefix = ctx.item_id.slice(0, -"first".length);
  for (const id of ["update", "close", "cycle"]) await update(prefix + id, { status: "open" }, options);
  await update(prefix + "cycle", { status: "waiting" }, options);
  await update(prefix + "arrived", { status: "in_progress" }, options);
  await update(prefix + "unrelated", { title: "Native title" }, options);
}

const peer: ExtensionModule = {
  /** Attach the same peer to the installed consumer's native write hook. */
  activate(api) {
    api.hooks.onWrite(ctx => editPullPeers(resolve(import.meta.dirname, "../.."), ctx));
  },
};
export default peer;
