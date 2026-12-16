import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Match the receipt to the newly appended refusal for this attempted mutation. */
export function assertPolicyRefusalAudit(file: string, hash: string, operation: string, policyId: string, itemId?: string) {
  const entries = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as {
    record_hash: string; op: string;
    context?: { operation: string; item_id: string; workflow_policies: { policy_id: string }[] };
  });
  const entry = entries.find(record => record.record_hash === hash);
  assert.ok(entry, "receipt must identify a history record by its exact hash");
  assert.equal(entry.op, "policy_refused");
  assert.equal(entry.context?.operation, operation);
  assert.equal(entry.context?.workflow_policies[0]?.policy_id, policyId);
  if (itemId) assert.equal(entry.context?.item_id, itemId);
  assert.equal(entry, entries.at(-1), "receipt must identify the newly appended refusal");
}
