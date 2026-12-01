/** A second native writer inside the first Projects transition of a packed consumer test. */
import { resolve } from "node:path";
import { create, deleteItem, reopen, update } from "@unbrained/pm-cli/sdk";
import type { ExtensionModule, OnWriteHookContext } from "@unbrained/pm-cli/sdk/authoring";

/** Interleave edits after a real close for both the registered source command and the installed package. */
export async function editPullPeers(pmRoot: string, ctx: OnWriteHookContext) {
  const options = { pmRoot, noExtensions: true };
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
