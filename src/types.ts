export type MemoryStatus = "active" | "retired";

/**
 * A record link names the source first, then the table or collection, then
 * the row id. `source` may be omitted when Rowtruth has one default source.
 */
export type RecordRef = {
  source?: string;
  table: string;
  rowId: string;
};

export type QualifiedRecordRef = {
  source: string;
  table: string;
  rowId: string;
};

export type RecordPatch = {
  plan?: string;
  status?: string;
  fields?: Record<string, unknown>;
};

export type ObservedRecord = {
  source: string;
  table: string;
  rowId: string;
  plan: string | null;
  status: string | null;
  customerId: string | null;
  fields: Record<string, unknown> | null;
  readAt: Date;
};

export type MemoryScope = {
  tenantId?: string;
  userId?: string;
};

export type MemoryFact = {
  id: string;
  memoryId: string;
  text: string;
  status: MemoryStatus;
  createdAt: Date;
  retiredAt?: Date;
  retireReason?: string;
  links: QualifiedRecordRef[];
  observed: ObservedRecord[];
  tenantId?: string;
  userId?: string;
};

export type Memory = {
  id: string;
  text: string;
  status: MemoryStatus;
  createdAt: Date;
  retiredAt?: Date;
  retireReason?: string;
  facts: MemoryFact[];
  tenantId?: string;
  userId?: string;
};

export type RowLink = {
  memoryId: string;
  factId: string;
  source: string;
  table: string;
  rowId: string;
};

export type Retirement = {
  memoryId: string;
  factId?: string;
  memoryText: string;
  source: string;
  table: string;
  rowId: string;
  reason: string;
  retiredAt: Date;
  changeId?: number;
};

/** Narrow outbound notice when a memory fact retires. */
export type RetirementNotice = {
  factId: string;
  source: string;
  table: string;
  rowId: string;
  reason: string;
  retiredAt: Date;
};

export type SubscriptionRow = {
  id: number | string;
  customerId: string;
  plan: string;
  status: string;
  updatedAt: Date;
  fields?: Record<string, unknown>;
};

export type RowChange = {
  id: number;
  source?: string;
  tableName: string;
  rowId: string;
  op: "INSERT" | "UPDATE" | "DELETE";
  oldRow: Record<string, unknown> | null;
  newRow: Record<string, unknown> | null;
  changedAt: Date;
};

export type LiveRead = {
  source: string;
  table: string;
  rowId: string;
  row: SubscriptionRow | null;
  readAt: Date;
  feedCanLag: boolean;
};

export type AgentContext = {
  customerId: string;
  live: LiveRead;
  activeMemories: Memory[];
  retiredMemories: Memory[];
};

export type AgentAnswer = {
  question: string;
  answer: string;
  livePlan: string | null;
  liveReadAt: Date;
  usedMemoryIds: string[];
  retiredMemories: Retirement[];
};

export type FactLookup = {
  records: LiveRead[];
  liveFacts: MemoryFact[];
  retiredFacts: MemoryFact[];
  readAt: Date;
};

export type FreshnessRecord = {
  source: string;
  table: string;
  rowId: string;
  changed: boolean;
  live: SubscriptionRow | null;
  readAt: Date;
  feedCanLag: boolean;
  retirementReasons: string[];
};

export type FreshnessCheck = {
  changed: boolean;
  records: FreshnessRecord[];
  liveFacts: MemoryFact[];
  retiredFacts: MemoryFact[];
};

export type WriteReceipt = {
  source: string;
  table: string;
  rowId: string;
  row: SubscriptionRow;
  retiredMemories: Retirement[];
  writtenAt: Date;
};

export type RetirementExplanation = {
  memoryId: string;
  factId: string;
  text: string;
  status: MemoryStatus;
  reason: string | null;
  retiredAt: Date | null;
  source: string | null;
  table: string | null;
  rowId: string | null;
};

export type LastLiveRead = {
  source: string;
  table: string;
  rowId: string;
  readAt: Date;
  feedCanLag: boolean;
  live: SubscriptionRow | null;
};

export type OperatorView = {
  facts: MemoryFact[];
  links: RowLink[];
  retirements: Retirement[];
  lastReads: LastLiveRead[];
  sources: Array<{
    id: string;
    kind: string;
    changeFeed: string;
    feedCanLag: boolean;
    declaredTables: string[];
  }>;
};

export type PostgresRlsContext = {
  /** Database role to SET LOCAL ROLE. Use a non-bypass role so RLS applies. */
  role?: string;
  /** Claims written to request.jwt.claims for auth.uid() and similar helpers. */
  jwtClaims?: Record<string, unknown>;
  jwtClaimSub?: string;
};
