import { randomUUID } from "node:crypto";
import {
  emptyUsage,
  factScore,
  type FactUsage,
} from "./fact-usage.js";
import { resolveMemoryLimits, type MemoryLimits } from "./memory-limits.js";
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
  limits?: Partial<MemoryLimits>;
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
  limits: MemoryLimits;
  private readonly usage = new Map<string, FactUsage>();

  constructor(options: MemoryStoreOptions = {}) {
    this.defaultSource = options.defaultSource?.trim() || "default";
    this.scope = { ...(options.scope ?? {}) };
    this.limits = resolveMemoryLimits(options.limits);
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
      this.touchFact(fact.id);
      for (const link of input.links) {
        this.declareQualifiedLink(memory.id, link, fact.id);
      }
    }

    return memory;
  }

  /** Record a use. Lookup, freshness, save, and explain all call this. */
  touchFact(id: string): void {
    const current = this.usageOf(id);
    this.usage.set(id, {
      useCount: current.useCount + 1,
      lastUsedAt: new Date(),
    });
  }

  touchFacts(ids: Iterable<string>): void {
    for (const id of ids) {
      this.touchFact(id);
    }
  }

  usageOf(id: string): FactUsage {
    const existing = this.usage.get(id);
    if (existing) {
      return { useCount: existing.useCount, lastUsedAt: new Date(existing.lastUsedAt) };
    }
    const fact = this.facts.find((entry) => entry.id === id);
    const created = emptyUsage(fact?.createdAt ?? new Date(0));
    this.usage.set(id, created);
    return { useCount: created.useCount, lastUsedAt: new Date(created.lastUsedAt) };
  }

  scoreOf(id: string, now = Date.now()): number {
    return factScore(this.usageOf(id), now);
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
      this.trimLastReads();
      return;
    }
    this.lastReads.push(read);
    this.trimLastReads();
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
    this.merge(state);
  }

  /** Add or replace records from the durable log without wiping the working set. */
  merge(state: MemoryStoreState): void {
    for (const memory of state.memories) {
      const index = this.memories.findIndex((entry) => entry.id === memory.id);
      if (index >= 0) {
        this.memories[index] = cloneMemory(memory);
      } else {
        this.memories.push(cloneMemory(memory));
      }
    }
    for (const fact of state.facts) {
      const index = this.facts.findIndex((entry) => entry.id === fact.id);
      if (index >= 0) {
        this.facts[index] = cloneFact(fact);
      } else {
        this.facts.push(cloneFact(fact));
      }
      if (!this.usage.has(fact.id)) {
        this.usage.set(fact.id, emptyUsage(fact.createdAt));
      }
    }
    for (const memory of this.memories) {
      memory.facts = this.facts.filter((fact) => fact.memoryId === memory.id);
    }
    for (const link of state.links) {
      const exists = this.links.some(
        (entry) =>
          entry.factId === link.factId &&
          entry.source === link.source &&
          entry.table === link.table &&
          entry.rowId === link.rowId,
      );
      if (!exists) {
        this.links.push({ ...link });
      }
    }
    for (const retirement of state.retirements) {
      const exists = this.retirements.some(
        (entry) =>
          entry.factId === retirement.factId &&
          entry.memoryId === retirement.memoryId &&
          entry.retiredAt.getTime() === new Date(retirement.retiredAt).getTime() &&
          entry.reason === retirement.reason,
      );
      if (!exists) {
        this.retirements.push(cloneRetirement(retirement));
      }
    }
    for (const read of state.lastReads) {
      this.recordLiveRead(cloneLastRead(read));
    }
  }

  /**
   * Keep frequent and recent facts in RAM. Drop the rest under the caps.
   * Retirements and last reads still drop oldest first.
   * Callers that configured a durable log must persist before eviction.
   */
  evict(): void {
    this.trimLastReads();
    this.trimRetirements();
    this.trimFacts("retired", this.limits.maxRetiredFacts);
    this.trimFacts("active", this.limits.maxActiveFacts);
    this.dropOrphanMemories();
    this.dropOrphanUsage();
  }

  workingSetSize(): {
    facts: number;
    activeFacts: number;
    retiredFacts: number;
    retirements: number;
    lastReads: number;
  } {
    return {
      facts: this.facts.length,
      activeFacts: this.facts.filter((fact) => fact.status === "active").length,
      retiredFacts: this.facts.filter((fact) => fact.status === "retired").length,
      retirements: this.retirements.length,
      lastReads: this.lastReads.length,
    };
  }

  reset(): void {
    this.memories.length = 0;
    this.facts.length = 0;
    this.links.length = 0;
    this.retirements.length = 0;
    this.lastReads.length = 0;
    this.usage.clear();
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

  private trimLastReads(): void {
    if (this.lastReads.length <= this.limits.maxLastReads) {
      return;
    }
    this.lastReads.sort(
      (left, right) => left.readAt.getTime() - right.readAt.getTime(),
    );
    this.lastReads.splice(0, this.lastReads.length - this.limits.maxLastReads);
  }

  private trimRetirements(): void {
    if (this.retirements.length <= this.limits.maxRetirements) {
      return;
    }
    this.retirements.sort(
      (left, right) => left.retiredAt.getTime() - right.retiredAt.getTime(),
    );
    this.retirements.splice(
      0,
      this.retirements.length - this.limits.maxRetirements,
    );
  }

  private trimFacts(status: MemoryFact["status"], cap: number): void {
    const now = Date.now();
    const matching = this.facts
      .filter((fact) => fact.status === status)
      .sort((left, right) => {
        const scoreDiff = this.scoreOf(left.id, now) - this.scoreOf(right.id, now);
        if (scoreDiff !== 0) {
          return scoreDiff;
        }
        const recency =
          this.usageOf(left.id).lastUsedAt.getTime() -
          this.usageOf(right.id).lastUsedAt.getTime();
        if (recency !== 0) {
          return recency;
        }
        return left.createdAt.getTime() - right.createdAt.getTime();
      });
    if (matching.length <= cap) {
      return;
    }
    const drop = new Set(matching.slice(0, matching.length - cap).map((fact) => fact.id));
    for (let index = this.facts.length - 1; index >= 0; index -= 1) {
      const fact = this.facts[index];
      if (fact && drop.has(fact.id)) {
        this.facts.splice(index, 1);
      }
    }
    for (let index = this.links.length - 1; index >= 0; index -= 1) {
      const link = this.links[index];
      if (link && drop.has(link.factId)) {
        this.links.splice(index, 1);
      }
    }
  }

  private dropOrphanUsage(): void {
    const live = new Set(this.facts.map((fact) => fact.id));
    for (const id of this.usage.keys()) {
      if (!live.has(id)) {
        this.usage.delete(id);
      }
    }
  }

  private dropOrphanMemories(): void {
    const liveMemoryIds = new Set(this.facts.map((fact) => fact.memoryId));
    for (let index = this.memories.length - 1; index >= 0; index -= 1) {
      const memory = this.memories[index];
      if (memory && !liveMemoryIds.has(memory.id)) {
        this.memories.splice(index, 1);
      } else if (memory) {
        memory.facts = this.facts.filter((fact) => fact.memoryId === memory.id);
      }
    }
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
