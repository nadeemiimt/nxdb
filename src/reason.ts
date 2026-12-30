import type { RowChange, SubscriptionRow } from "./types.js";

const TRACKED_FIELDS = ["plan", "status", "customer_id"] as const;
const SKIP_GENERIC_FIELDS = new Set(["updated_at", "updatedAt"]);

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
    if (plan !== "null") {
      return `${prefix} was inserted with plan ${plan} at ${when}`;
    }
    return `${prefix} was inserted at ${when}`;
  }

  const diffs: string[] = [];
  for (const field of TRACKED_FIELDS) {
    const before = fieldValue(change.oldRow, field);
    const after = fieldValue(change.newRow, field);
    if (before !== after) {
      diffs.push(`${field} ${before} → ${after}`);
    }
  }

  if (diffs.length === 0) {
    const keys = new Set([
      ...Object.keys(change.oldRow ?? {}),
      ...Object.keys(change.newRow ?? {}),
    ]);
    for (const field of keys) {
      if (
        SKIP_GENERIC_FIELDS.has(field) ||
        (TRACKED_FIELDS as readonly string[]).includes(field)
      ) {
        continue;
      }
      const before = fieldValue(change.oldRow, field);
      const after = fieldValue(change.newRow, field);
      if (before !== after) {
        diffs.push(`${field} ${before} → ${after}`);
      }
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
    oldRow: before ? rowAsChange(before) : null,
    newRow: after ? rowAsChange(after) : null,
    changedAt,
  });
}

export function observedDiffers(
  observed: {
    plan: string | null;
    status: string | null;
    customerId: string | null;
    fields?: Record<string, unknown> | null;
  },
  live: SubscriptionRow | null,
): boolean {
  if (!live) {
    return true;
  }
  if (
    observed.plan !== live.plan ||
    observed.status !== live.status ||
    observed.customerId !== live.customerId
  ) {
    return true;
  }
  if (observed.fields && live.fields) {
    return genericFieldsDiffer(observed.fields, live.fields);
  }
  return false;
}

export function rowsDiffer(
  before: SubscriptionRow | null,
  after: SubscriptionRow | null,
): boolean {
  if (before == null || after == null) {
    return before !== after;
  }
  if (
    before.plan !== after.plan ||
    before.status !== after.status ||
    before.customerId !== after.customerId
  ) {
    return true;
  }
  if (before.fields && after.fields) {
    return genericFieldsDiffer(before.fields, after.fields);
  }
  return false;
}

function rowAsChange(row: SubscriptionRow): Record<string, unknown> {
  return {
    ...(row.fields ?? {}),
    plan: row.plan,
    status: row.status,
    customer_id: row.customerId,
  };
}

function genericFieldsDiffer(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (SKIP_GENERIC_FIELDS.has(key)) {
      continue;
    }
    if (String(before[key] ?? "") !== String(after[key] ?? "")) {
      return true;
    }
  }
  return false;
}
