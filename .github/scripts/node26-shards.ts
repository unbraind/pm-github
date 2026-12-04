/** Assign Node 26 coverage files to the lightest shard in descending duration order. */
import { globSync, readFileSync } from "node:fs";

/** Recorded duration in milliseconds, indexed by repository-relative test file. */
export type Durations = Readonly<Record<string, number>>;

/** Pack each distinct file once. New files use the upper median known duration. */
export function packShards(files: readonly string[], durations: Durations, count: number): string[][] {
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError("Shard count must be a positive safe integer");
  const unique = [...new Set(files)].sort();
  const measured = unique.flatMap(file => durations[file] ?? []).sort((a, b) => a - b);
  const fallback = measured[Math.floor(measured.length / 2)] ?? 1000;
  const ranked = unique.map(file => ({ file, ms: durations[file] ?? fallback }));
  // The stable sort breaks equal-duration ties by filename.
  ranked.sort((a, b) => b.ms - a.ms);
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0 }));
  for (const { file, ms } of ranked) {
    // Strict comparison keeps the lower shard number on ties.
    const lightest = shards.reduce((best, shard) => shard.ms < best.ms ? shard : best);
    lightest.files.push(file);
    lightest.ms += ms;
  }
  return shards.map(shard => shard.files);
}

/** List the test files covered by every Node 26 shard plan. */
export function node26CoverageFiles(): string[] {
  const root = new URL("../../", import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
    coverageGate: { tests: string[] };
  };
  return [...new Set(globSync(pkg.coverageGate.tests, { cwd: root }))].sort();
}

if (import.meta.main) {
  const durations = JSON.parse(readFileSync(new URL("./node26-test-durations.json", import.meta.url), "utf8")) as Durations;
  const index = Number(process.argv[2]);
  const count = Number(process.argv[3]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count) {
    throw new Error("Usage: node .github/scripts/node26-shards.ts <shard> <shard-count>");
  }
  const files = packShards(node26CoverageFiles(), durations, count)[index - 1]!;
  if (files.length === 0) throw new Error(`Node 26 coverage shard ${index} has no test files`);
  process.stdout.write(files.join("\0") + "\0");
}
