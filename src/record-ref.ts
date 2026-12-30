import type { QualifiedRecordRef, RecordRef } from "./types.js";

export function qualifyRecord(
  record: RecordRef,
  defaultSource: string,
): QualifiedRecordRef {
  const table = record.table.trim();
  const rowId = String(record.rowId).trim();
  if (!table) {
    throw new Error("A record link needs a table or collection");
  }
  if (!rowId) {
    throw new Error("A record link needs a row id");
  }
  const source = record.source?.trim() || defaultSource;
  if (!source) {
    throw new Error("A record link needs a source");
  }
  return { source, table, rowId };
}

export function recordKey(record: QualifiedRecordRef): string {
  return `${record.source}\0${record.table}\0${record.rowId}`;
}

export function sameRecord(
  left: { source?: string; table: string; rowId: string },
  right: { source?: string; table: string; rowId: string },
): boolean {
  return (
    (left.source ?? "") === (right.source ?? "") &&
    left.table === right.table &&
    left.rowId === right.rowId
  );
}
