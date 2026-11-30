/** A second native writer inside the first Projects transition of a packed consumer test. */
import { resolve } from "node:path";
import { update } from "@unbrained/pm-cli/sdk";
import type { ExtensionModule, OnWriteHookContext } from "@unbrained/pm-cli/sdk/authoring";

/** Interleave edits after a real close for both the registered source command and the installed package. */
export async function editPullPeers(pmRoot: string, ctx: OnWriteHookContext) {
  if (!ctx.item_id?.endsWith("-first") || !ctx.changed_fields?.includes("status")) return;
  const prefix = ctx.item_id.slice(0, -"first".length);
  const options = { pmRoot, noExtensions: true };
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
