import { randomUUID } from "node:crypto";
import { qualifyRecord } from "./record-ref.js";
import type {
  LastLiveRead,
  Memory,
  MemoryFact,
  MemoryScope,
  ObservedRecord,
  QualifiedRecordRef,
  RecordRef,
  Retirement,
  RowLink,
} from "./types.js";

export type FactInput = {
  text: string;
  links: RecordRef[];
  observed?: ObservedRecord[];
};

export type MemoryStoreState = {
  memories: Memory[];
  facts: MemoryFact[];
  links: RowLink[];
  retirements: Retirement[];
  lastReads: LastLiveRead[];
};

export type MemoryStoreOptions = {
  defaultSource?: string;
  scope?: MemoryScope;
};

/**
 * Memory store backed by plain tables (arrays). Persistence, when configured,
 * writes these tables to a database the customer already runs. Source rows
 * stay in their home database.
 */
export class MemoryStore {
  readonly memories: Memory[] = [];
  readonly facts: MemoryFact[] = [];
  readonly links: RowLink[] = [];
  readonly retirements: Retirement[] = [];
  readonly lastReads: LastLiveRead[] = [];
  defaultSource: string;
  scope: MemoryScope;

  constructor(options: MemoryStoreOptions = {}) {
    this.defaultSource = options.defaultSource?.trim() || "default";
    this.scope = { ...(options.scope ?? {}) };
  }

  setScope(scope: MemoryScope): void {
    this.scope = { ...scope };
  }

  remember(text: string, links: Array<RecordRef>): Memory {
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
        links: input.links.map((link) =>
          qualifyRecord(link, this.defaultSource),
        ),
        observed: input.observed ?? [],
      };
    });

    const memory: Memory = {
      id: randomUUID(),
      text: prepared.map((fact) => fact.text).join("; "),
      status: "active",
      createdAt: new Date(),
      facts: [],
      tenantId: this.scope.tenantId,
      userId: this.scope.userId,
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
        tenantId: this.scope.tenantId,
        userId: this.scope.userId,
      };
      this.facts.push(fact);
      memory.facts.push(fact);
      for (const link of input.links) {
        this.declareQualifiedLink(memory.id, link, fact.id);
      }
    }

    return memory;
  }

  declareLink(
    memoryId: string,
    table: string,
    rowId: string,
    factId?: string,
    source?: string,
  ): RowLink {
    return this.declareQualifiedLink(
      memoryId,
      qualifyRecord({ source, table, rowId }, this.defaultSource),
      factId,
    );
  }

  recordObservation(factId: string, observed: ObservedRecord[]): void {
    const fact = this.getFact(factId);
    if (!fact) {
      throw new Error(`Unknown fact ${factId}`);
    }
    fact.observed = [...observed];
  }

  recordLiveRead(read: LastLiveRead): void {
    const index = this.lastReads.findIndex(
      (entry) =>
        entry.source === read.source &&
        entry.table === read.table &&
        entry.rowId === read.rowId,
    );
    if (index >= 0) {
      this.lastReads[index] = read;
      return;
    }
    this.lastReads.push(read);
  }

  getMemory(id: string): Memory | undefined {
    const memory = this.memories.find((entry) => entry.id === id);
    return memory && this.inScope(memory) ? memory : undefined;
  }

  getFact(id: string): MemoryFact | undefined {
    const fact = this.facts.find((entry) => entry.id === id);
    return fact && this.inScope(fact) ? fact : undefined;
  }

  activeMemories(): Memory[] {
    return this.memories.filter(
      (memory) => memory.status === "active" && this.inScope(memory),
    );
  }

  retiredMemories(): Memory[] {
    return this.memories.filter(
      (memory) => memory.status === "retired" && this.inScope(memory),
    );
  }

  memoriesLinkedTo(table: string, rowId: string, source?: string): Memory[] {
    const ids = new Set(
      this.matchingLinks(table, rowId, source).map((link) => link.memoryId),
    );
    return this.memories.filter(
      (memory) => ids.has(memory.id) && this.inScope(memory),
    );
  }

  factsLinkedTo(table: string, rowId: string, source?: string): MemoryFact[] {
    const ids = new Set(
      this.matchingLinks(table, rowId, source).map((link) => link.factId),
    );
    return this.facts.filter((fact) => ids.has(fact.id) && this.inScope(fact));
  }

  hasActiveFact(
    memoryId: string,
    table: string,
    rowId: string,
    source?: string,
  ): boolean {
    return this.factsLinkedTo(table, rowId, source).some(
      (fact) => fact.memoryId === memoryId && fact.status === "active",
    );
  }

  retireLinked(
    table: string,
    rowId: string,
    reason: string,
    changeId?: number,
    source?: string,
  ): Retirement[] {
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      throw new Error("Retirement reason is required");
    }

    const retiredAt = new Date();
    const recorded: Retirement[] = [];
    const links = this.matchingLinks(table, rowId, source);

    for (const fact of this.facts.filter((entry) =>
      links.some((link) => link.factId === entry.id),
    )) {
      if (fact.status === "retired") {
        continue;
      }
      const link =
        links.find((entry) => entry.factId === fact.id) ??
        fact.links[0];
      fact.status = "retired";
      fact.retiredAt = retiredAt;
      fact.retireReason = trimmedReason;

      const retirement: Retirement = {
        memoryId: fact.memoryId,
        factId: fact.id,
        memoryText: fact.text,
        source: link?.source ?? source ?? this.defaultSource,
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

  snapshot(): MemoryStoreState {
    return {
      memories: this.memories.map(cloneMemory),
      facts: this.facts.map(cloneFact),
      links: this.links.map((link) => ({ ...link })),
      retirements: this.retirements.map(cloneRetirement),
      lastReads: this.lastReads.map(cloneLastRead),
    };
  }

  restore(state: MemoryStoreState): void {
    this.reset();
    for (const memory of state.memories) {
      this.memories.push(cloneMemory(memory));
    }
    for (const fact of state.facts) {
      this.facts.push(cloneFact(fact));
    }
    for (const memory of this.memories) {
      memory.facts = this.facts.filter((fact) => fact.memoryId === memory.id);
    }
    this.links.push(...state.links.map((link) => ({ ...link })));
    this.retirements.push(...state.retirements.map(cloneRetirement));
    this.lastReads.push(...state.lastReads.map(cloneLastRead));
  }

  reset(): void {
    this.memories.length = 0;
    this.facts.length = 0;
    this.links.length = 0;
    this.retirements.length = 0;
    this.lastReads.length = 0;
  }

  scopedFacts(): MemoryFact[] {
    return this.facts.filter((fact) => this.inScope(fact));
  }

  scopedLinks(): RowLink[] {
    const factIds = new Set(this.scopedFacts().map((fact) => fact.id));
    return this.links.filter((link) => factIds.has(link.factId));
  }

  scopedRetirements(): Retirement[] {
    const factIds = new Set(this.scopedFacts().map((fact) => fact.id));
    return this.retirements.filter(
      (retirement) =>
        retirement.factId == null || factIds.has(retirement.factId),
    );
  }

  private declareQualifiedLink(
    memoryId: string,
    link: QualifiedRecordRef,
    factId?: string,
  ): RowLink {
    const memory = this.memories.find((entry) => entry.id === memoryId);
    if (!memory) {
      throw new Error(`Unknown memory ${memoryId}`);
    }
    const fact = factId
      ? this.facts.find((entry) => entry.id === factId)
      : memory.facts.find((entry) => entry.status === "active") ??
        memory.facts[0];
    if (!fact || fact.memoryId !== memoryId) {
      throw new Error(`Unknown fact for memory ${memoryId}`);
    }

    const existing = this.links.find(
      (entry) =>
        entry.factId === fact.id &&
        entry.source === link.source &&
        entry.table === link.table &&
        entry.rowId === link.rowId,
    );
    if (existing) {
      return existing;
    }
    const stored: RowLink = {
      memoryId,
      factId: fact.id,
      source: link.source,
      table: link.table,
      rowId: link.rowId,
    };
    this.links.push(stored);
    fact.links.push({ ...link });
    return stored;
  }

  private matchingLinks(
    table: string,
    rowId: string,
    source?: string,
  ): RowLink[] {
    return this.links.filter((link) => {
      if (link.table !== table || link.rowId !== rowId) {
        return false;
      }
      if (source && link.source !== source) {
        return false;
      }
      return true;
    });
  }

  private inScope(entry: { tenantId?: string; userId?: string }): boolean {
    if (this.scope.tenantId && entry.tenantId !== this.scope.tenantId) {
      return false;
    }
    if (this.scope.userId && entry.userId !== this.scope.userId) {
      return false;
    }
    return true;
  }

  private refreshMemory(memoryId: string): void {
    const memory = this.memories.find((entry) => entry.id === memoryId);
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

function cloneFact(fact: MemoryFact): MemoryFact {
  return {
    ...fact,
    createdAt: new Date(fact.createdAt),
    retiredAt: fact.retiredAt ? new Date(fact.retiredAt) : undefined,
    links: fact.links.map((link) => ({ ...link })),
    observed: fact.observed.map((entry) => ({
      ...entry,
      fields: entry.fields ? { ...entry.fields } : null,
      readAt: new Date(entry.readAt),
    })),
  };
}

function cloneMemory(memory: Memory): Memory {
  return {
    ...memory,
    createdAt: new Date(memory.createdAt),
    retiredAt: memory.retiredAt ? new Date(memory.retiredAt) : undefined,
    facts: memory.facts.map(cloneFact),
  };
}

function cloneRetirement(retirement: Retirement): Retirement {
  return {
    ...retirement,
    retiredAt: new Date(retirement.retiredAt),
  };
}

function cloneLastRead(read: LastLiveRead): LastLiveRead {
  return {
    ...read,
    readAt: new Date(read.readAt),
    live: read.live
      ? {
          ...read.live,
          updatedAt: new Date(read.live.updatedAt),
          fields: read.live.fields ? { ...read.live.fields } : undefined,
        }
      : null,
  };
}
