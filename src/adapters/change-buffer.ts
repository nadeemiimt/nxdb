import type { RowChange } from "../types.js";
import type { ChangeListener } from "./types.js";

/** In-process queue of observed changes, plus per-record listeners. */
export class ChangeBuffer {
  private pending: RowChange[] = [];
  private nextId = 1;
  private readonly listeners = new Set<{
    table: string;
    rowId: string;
    listener: ChangeListener;
  }>();

  push(
    change: Omit<RowChange, "id"> & { id?: number },
  ): RowChange {
    const recorded: RowChange = {
      id: change.id ?? this.nextId++,
      source: change.source,
      tableName: change.tableName,
      rowId: change.rowId,
      op: change.op,
      oldRow: change.oldRow,
      newRow: change.newRow,
      changedAt: change.changedAt,
    };
    this.pending.push(recorded);
    for (const entry of this.listeners) {
      if (entry.table === recorded.tableName && entry.rowId === recorded.rowId) {
        entry.listener(recorded);
      }
    }
    return recorded;
  }

  drain(): RowChange[] {
    const changes = this.pending;
    this.pending = [];
    return changes;
  }

  observe(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): () => void {
    const entry = { table, rowId, listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }
}

export function startInterval(
  intervalMs: number,
  tick: () => Promise<void>,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const loop = async () => {
    if (stopped) {
      return;
    }
    try {
      await tick();
    } catch {
      // Keep polling. A later drain or live read is the backstop.
    }
    if (!stopped) {
      timer = setTimeout(() => {
        void loop();
      }, intervalMs);
    }
  };

  timer = setTimeout(() => {
    void loop();
  }, intervalMs);

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
