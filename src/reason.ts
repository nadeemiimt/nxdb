import type { RowChange } from "./types.js";

const TRACKED_FIELDS = ["plan", "status", "customer_id"] as const;

function fieldValue(row: Record<string, unknown> | null, field: string): string {
  if (!row || row[field] == null) {
    return "null";
  }
  return String(row[field]);
}

export function retirementReason(change: RowChange): string {
  const when = change.changedAt.toISOString();
  const prefix = `${change.tableName} row ${change.rowId}`;

  if (change.op === "DELETE") {
    return `${prefix} was deleted at ${when}`;
  }
  if (change.op === "INSERT") {
    const plan = fieldValue(change.newRow, "plan");
    return `${prefix} was inserted with plan ${plan} at ${when}`;
  }

  const diffs: string[] = [];
  for (const field of TRACKED_FIELDS) {
    const before = fieldValue(change.oldRow, field);
    const after = fieldValue(change.newRow, field);
    if (before !== after) {
      diffs.push(`${field} ${before} → ${after}`);
    }
  }

  const detail = diffs.length > 0 ? diffs.join(", ") : "row updated";
  return `${prefix} changed (${detail}) at ${when}`;
}
