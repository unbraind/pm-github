/** Convert Node 26 shard job logs on stdin into the sorted duration table on stdout. */
import { createInterface } from "node:readline";
import { timingPrefix } from "./node26-timing-reporter.ts";

const durations = new Map<string, number>();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const receipt = line.replace(/^\S+Z /, "");
  if (!receipt.startsWith(timingPrefix)) continue;
  const [file, ms] = JSON.parse(receipt.slice(timingPrefix.length)) as [unknown, unknown];
  if (typeof file !== "string" || !/^test\/[^/]+\.test\.ts$/.test(file)
      || typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || durations.has(file)) {
    throw new Error("Invalid or duplicate Node 26 file timing receipt");
  }
  durations.set(file, ms);
}
if (!durations.size) throw new Error("No Node 26 file timing receipts found");
console.log(JSON.stringify(Object.fromEntries([...durations.keys()].sort().map(file => [file, durations.get(file)])), null, 2));
