import type { SubscriptionRow } from "../types.js";

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return null;
}

export function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      return asRecord(parsed);
    } catch {
      return null;
    }
  }
  return null;
}

/** Normalize a live row so retirement reasons can read plan/status/customer_id. */
export function snapshotRow(row: SubscriptionRow): Record<string, unknown> {
  return {
    ...(row.fields ?? {}),
    id: row.id,
    customer_id: row.customerId,
    plan: row.plan,
    status: row.status,
    updated_at:
      row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : String(row.updatedAt),
  };
}

/** Map an arbitrary declared row. Subscriptions fields stay populated when present. */
export function mapGenericRecord(raw: Record<string, unknown>): SubscriptionRow {
  const id = raw.id ?? raw._id ?? "";
  const updated = raw.updated_at ?? raw.updatedAt;
  return {
    id:
      typeof id === "number"
        ? id
        : typeof id === "bigint"
          ? Number(id)
          : String(id),
    customerId: String(raw.customer_id ?? raw.customerId ?? ""),
    plan: raw.plan != null ? String(raw.plan) : "",
    status: raw.status != null ? String(raw.status) : "",
    updatedAt:
      updated instanceof Date
        ? updated
        : updated
          ? new Date(String(updated))
          : new Date(),
    fields: { ...raw },
  };
}

export function mapSubscriptionFields(input: {
  id: unknown;
  customerId: unknown;
  plan: unknown;
  status: unknown;
  updatedAt: unknown;
}): SubscriptionRow {
  const rawId = input.id;
  const id =
    typeof rawId === "number"
      ? rawId
      : typeof rawId === "bigint"
        ? Number(rawId)
        : String(rawId);
  return {
    id,
    customerId: String(input.customerId),
    plan: String(input.plan),
    status: String(input.status),
    updatedAt:
      input.updatedAt instanceof Date
        ? input.updatedAt
        : new Date(String(input.updatedAt)),
  };
}

export function rowsEqual(
  left: Record<string, unknown> | null,
  right: Record<string, unknown> | null,
): boolean {
  if (left == null || right == null) {
    return left === right;
  }
  if (
    String(left.plan ?? "") !== String(right.plan ?? "") ||
    String(left.status ?? "") !== String(right.status ?? "") ||
    String(left.customer_id ?? "") !== String(right.customer_id ?? "")
  ) {
    return false;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (key === "updated_at" || key === "updatedAt") {
      continue;
    }
    if (String(left[key] ?? "") !== String(right[key] ?? "")) {
      return false;
    }
  }
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
