export type MemoryStatus = "active" | "retired";

export type RecordRef = {
  table: string;
  rowId: string;
};

export type RecordPatch = {
  plan?: string;
  status?: string;
};

export type ObservedRecord = {
  table: string;
  rowId: string;
  plan: string | null;
  status: string | null;
  customerId: string | null;
  readAt: Date;
};

export type MemoryFact = {
  id: string;
  memoryId: string;
  text: string;
  status: MemoryStatus;
  createdAt: Date;
  retiredAt?: Date;
  retireReason?: string;
  links: RecordRef[];
  observed: ObservedRecord[];
};

export type Memory = {
  id: string;
  text: string;
  status: MemoryStatus;
  createdAt: Date;
  retiredAt?: Date;
  retireReason?: string;
  facts: MemoryFact[];
};

export type RowLink = {
  memoryId: string;
  factId: string;
  table: string;
  rowId: string;
};

export type Retirement = {
  memoryId: string;
  factId?: string;
  memoryText: string;
  table: string;
  rowId: string;
  reason: string;
  retiredAt: Date;
  changeId?: number;
};

export type SubscriptionRow = {
  id: number | string;
  customerId: string;
  plan: string;
  status: string;
  updatedAt: Date;
};

export type RowChange = {
  id: number;
  tableName: string;
  rowId: string;
  op: "INSERT" | "UPDATE" | "DELETE";
  oldRow: Record<string, unknown> | null;
  newRow: Record<string, unknown> | null;
  changedAt: Date;
};

export type LiveRead = {
  table: string;
  rowId: string;
  row: SubscriptionRow | null;
  readAt: Date;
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
  table: string;
  rowId: string;
  changed: boolean;
  live: SubscriptionRow | null;
  readAt: Date;
  retirementReasons: string[];
};

export type FreshnessCheck = {
  changed: boolean;
  records: FreshnessRecord[];
  liveFacts: MemoryFact[];
  retiredFacts: MemoryFact[];
};

export type WriteReceipt = {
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
  table: string | null;
  rowId: string | null;
};
