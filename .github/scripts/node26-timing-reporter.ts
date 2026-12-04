/** Emit one millisecond timing receipt for each completed Node test file. */
import { relative } from "node:path";
import type { TestEvent } from "node:test/reporters";

export const timingPrefix = "NODE26_TEST_FILE ";

export default async function* timingReporter(events: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of events) {
    if (event.type !== "test:summary") continue;
    const { file, duration_ms: duration, success } = event.data;
    if (file && success) {
      yield timingPrefix + JSON.stringify([relative(process.cwd(), file), Math.max(1, Math.round(duration))]) + "\n";
    }
  }
}
