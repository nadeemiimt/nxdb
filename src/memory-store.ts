import { randomUUID } from "node:crypto";
import type { Memory, Retirement, RowLink } from "./types.js";

/**
 * In-process memory store backed by plain tables (arrays).
 * The app writes memories and declares which rows they depend on.
 */
export class MemoryStore {
  readonly memories: Memory[] = [];
  readonly links: RowLink[] = [];
  readonly retirements: Retirement[] = [];

  remember(text: string, links: Array<{ table: string; rowId: string }>): Memory {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("Memory text is required");
    }
    if (links.length === 0) {
      throw new Error("A memory must declare at least one row link");
    }

    const memory: Memory = {
      id: randomUUID(),
      text: trimmed,
      status: "active",
      createdAt: new Date(),
    };
    this.memories.push(memory);

    for (const link of links) {
      this.declareLink(memory.id, link.table, link.rowId);
    }
    return memory;
  }

  declareLink(memoryId: string, table: string, rowId: string): RowLink {
    const memory = this.getMemory(memoryId);
    if (!memory) {
      throw new Error(`Unknown memory ${memoryId}`);
    }
    const existing = this.links.find(
      (link) =>
        link.memoryId === memoryId && link.table === table && link.rowId === rowId,
    );
    if (existing) {
      return existing;
    }
    const link: RowLink = { memoryId, table, rowId };
    this.links.push(link);
    return link;
  }

  getMemory(id: string): Memory | undefined {
    return this.memories.find((memory) => memory.id === id);
  }

  activeMemories(): Memory[] {
    return this.memories.filter((memory) => memory.status === "active");
  }

  retiredMemories(): Memory[] {
    return this.memories.filter((memory) => memory.status === "retired");
  }

  memoriesLinkedTo(table: string, rowId: string): Memory[] {
    const ids = new Set(
      this.links
        .filter((link) => link.table === table && link.rowId === rowId)
        .map((link) => link.memoryId),
    );
    return this.memories.filter((memory) => ids.has(memory.id));
  }

  retireLinked(
    table: string,
    rowId: string,
    reason: string,
    changeId?: number,
  ): Retirement[] {
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      throw new Error("Retirement reason is required");
    }

    const retiredAt = new Date();
    const recorded: Retirement[] = [];

    for (const memory of this.memoriesLinkedTo(table, rowId)) {
      if (memory.status === "retired") {
        continue;
      }
      memory.status = "retired";
      memory.retiredAt = retiredAt;
      memory.retireReason = trimmedReason;

      const retirement: Retirement = {
        memoryId: memory.id,
        memoryText: memory.text,
        table,
        rowId,
        reason: trimmedReason,
        retiredAt,
        changeId,
      };
      this.retirements.push(retirement);
      recorded.push(retirement);
    }

    return recorded;
  }

  reset(): void {
    this.memories.length = 0;
    this.links.length = 0;
    this.retirements.length = 0;
  }
}
