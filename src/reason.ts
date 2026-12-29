import type { RowChange, SubscriptionRow } from "./types.js";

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

/** Retirement reason from a live read when the change feed has not caught up. */
export function liveChangeReason(
  table: string,
  rowId: string,
  before: SubscriptionRow | null,
  after: SubscriptionRow | null,
  changedAt = new Date(),
): string {
  return retirementReason({
    id: 0,
    tableName: table,
    rowId,
    op: after == null ? "DELETE" : before == null ? "INSERT" : "UPDATE",
    oldRow: before
      ? {
          plan: before.plan,
          status: before.status,
          customer_id: before.customerId,
        }
      : null,
    newRow: after
      ? {
          plan: after.plan,
          status: after.status,
          customer_id: after.customerId,
        }
      : null,
    changedAt,
  });
}

export function observedDiffers(
  observed: {
    plan: string | null;
    status: string | null;
    customerId: string | null;
  },
  live: SubscriptionRow | null,
): boolean {
  if (!live) {
    return true;
  }
  return (
    observed.plan !== live.plan ||
    observed.status !== live.status ||
    observed.customerId !== live.customerId
  );
}

export function rowsDiffer(
  before: SubscriptionRow | null,
  after: SubscriptionRow | null,
): boolean {
  if (before == null || after == null) {
    return before !== after;
  }
  return (
    before.plan !== after.plan ||
    before.status !== after.status ||
    before.customerId !== after.customerId
  );
}
