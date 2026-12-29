import { randomUUID } from "node:crypto";
import type {
  Memory,
  MemoryFact,
  ObservedRecord,
  RecordRef,
  Retirement,
  RowLink,
} from "./types.js";

export type FactInput = {
  text: string;
  links: RecordRef[];
  observed?: ObservedRecord[];
};

/**
 * In-process memory store backed by plain tables (arrays).
 * The app writes memories and declares which rows they depend on.
 * A memory may hold several facts; a row change retires only the facts
 * tied to that row.
 */
export class MemoryStore {
  readonly memories: Memory[] = [];
  readonly facts: MemoryFact[] = [];
  readonly links: RowLink[] = [];
  readonly retirements: Retirement[] = [];

  remember(text: string, links: Array<{ table: string; rowId: string }>): Memory {
    return this.rememberFacts([{ text, links }]);
  }

  rememberFacts(inputs: FactInput[]): Memory {
    if (inputs.length === 0) {
      throw new Error("A memory must declare at least one fact");
    }

    const prepared = inputs.map((input) => {
      const trimmed = input.text.trim();
      if (!trimmed) {
        throw new Error("Memory text is required");
      }
      if (input.links.length === 0) {
        throw new Error("A memory must declare at least one row link");
      }
      return {
        text: trimmed,
        links: input.links,
        observed: input.observed ?? [],
      };
    });

    const memory: Memory = {
      id: randomUUID(),
      text: prepared.map((fact) => fact.text).join("; "),
      status: "active",
      createdAt: new Date(),
      facts: [],
    };
    this.memories.push(memory);

    for (const input of prepared) {
      const fact: MemoryFact = {
        id: randomUUID(),
        memoryId: memory.id,
        text: input.text,
        status: "active",
        createdAt: memory.createdAt,
        links: [],
        observed: [...input.observed],
      };
      this.facts.push(fact);
      memory.facts.push(fact);
      for (const link of input.links) {
        this.declareLink(memory.id, link.table, link.rowId, fact.id);
      }
    }

    return memory;
  }

  declareLink(
    memoryId: string,
    table: string,
    rowId: string,
    factId?: string,
  ): RowLink {
    const memory = this.getMemory(memoryId);
    if (!memory) {
      throw new Error(`Unknown memory ${memoryId}`);
    }
    const fact = factId
      ? this.getFact(factId)
      : memory.facts.find((entry) => entry.status === "active") ?? memory.facts[0];
    if (!fact || fact.memoryId !== memoryId) {
      throw new Error(`Unknown fact for memory ${memoryId}`);
    }

    const existing = this.links.find(
      (link) =>
        link.factId === fact.id && link.table === table && link.rowId === rowId,
    );
    if (existing) {
      return existing;
    }
    const link: RowLink = { memoryId, factId: fact.id, table, rowId };
    this.links.push(link);
    fact.links.push({ table, rowId });
    return link;
  }

  recordObservation(factId: string, observed: ObservedRecord[]): void {
    const fact = this.getFact(factId);
    if (!fact) {
      throw new Error(`Unknown fact ${factId}`);
    }
    fact.observed = [...observed];
  }

  getMemory(id: string): Memory | undefined {
    return this.memories.find((memory) => memory.id === id);
  }

  getFact(id: string): MemoryFact | undefined {
    return this.facts.find((fact) => fact.id === id);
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

  factsLinkedTo(table: string, rowId: string): MemoryFact[] {
    const ids = new Set(
      this.links
        .filter((link) => link.table === table && link.rowId === rowId)
        .map((link) => link.factId),
    );
    return this.facts.filter((fact) => ids.has(fact.id));
  }

  hasActiveFact(memoryId: string, table: string, rowId: string): boolean {
    return this.factsLinkedTo(table, rowId).some(
      (fact) => fact.memoryId === memoryId && fact.status === "active",
    );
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

    for (const fact of this.factsLinkedTo(table, rowId)) {
      if (fact.status === "retired") {
        continue;
      }
      fact.status = "retired";
      fact.retiredAt = retiredAt;
      fact.retireReason = trimmedReason;

      const retirement: Retirement = {
        memoryId: fact.memoryId,
        factId: fact.id,
        memoryText: fact.text,
        table,
        rowId,
        reason: trimmedReason,
        retiredAt,
        changeId,
      };
      this.retirements.push(retirement);
      recorded.push(retirement);
      this.refreshMemory(fact.memoryId);
    }

    return recorded;
  }

  reset(): void {
    this.memories.length = 0;
    this.facts.length = 0;
    this.links.length = 0;
    this.retirements.length = 0;
  }

  private refreshMemory(memoryId: string): void {
    const memory = this.getMemory(memoryId);
    if (!memory) {
      return;
    }
    const retiredFacts = memory.facts.filter((fact) => fact.status === "retired");
    if (retiredFacts.length === memory.facts.length) {
      const latest = retiredFacts.reduce((current, fact) => {
        if (!current.retiredAt) {
          return fact;
        }
        if (fact.retiredAt && fact.retiredAt > current.retiredAt) {
          return fact;
        }
        return current;
      });
      memory.status = "retired";
      memory.retiredAt = latest.retiredAt;
      memory.retireReason = latest.retireReason;
      return;
    }
    memory.status = "active";
  }
}
