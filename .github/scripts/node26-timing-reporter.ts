/** Emit one millisecond timing receipt for each completed Node test file. */
import { relative } from "node:path";
import type { TestEvent } from "node:test/reporters";

/** Marker that distinguishes timing receipts from other shard log output. */
export const timingPrefix = "NODE26_TEST_FILE ";

/**
 * Write the duration of each successful worker file from the Node test stream.
 *
 * @param events - Structured events from the isolated Node test runner.
 * @yields Timestamp-free log lines containing a relative filename and milliseconds.
 */
export default async function* timingReporter(events: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of events) {
    if (event.type !== "test:summary") continue;
    const { file, duration_ms: duration, success } = event.data;
    if (file && success) {
      yield timingPrefix + JSON.stringify([relative(process.cwd(), file), Math.max(1, Math.round(duration))]) + "\n";
    }
  }
}
