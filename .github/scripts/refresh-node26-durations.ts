/** Convert Node 26 shard job logs on stdin into the sorted duration table on stdout. */
import { createInterface } from "node:readline";
import { node26CoverageFiles } from "./node26-shards.ts";
import { timingPrefix } from "./node26-timing-reporter.ts";

const expected = new Set(node26CoverageFiles());
if (!expected.size) throw new Error("Node 26 coverage plan contains no test files");

const durations = new Map<string, number>();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const receipt = line.replace(/^\S+Z /, "");
  if (!receipt.startsWith(timingPrefix)) continue;
  const [file, ms] = JSON.parse(receipt.slice(timingPrefix.length)) as [unknown, unknown];
  if (typeof file !== "string" || !expected.has(file)
      || typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || durations.has(file)) {
    throw new Error("Invalid or duplicate Node 26 file timing receipt");
  }
  durations.set(file, ms);
}
const missing = [...expected].filter(file => !durations.has(file));
if (missing.length) throw new Error(`Missing Node 26 file timing receipts:\n${missing.join("\n")}`);
console.log(JSON.stringify(Object.fromEntries([...durations.keys()].sort().map(file => [file, durations.get(file)])), null, 2));
