export type MemoryStatus = "active" | "retired";

export type Memory = {
  id: string;
  text: string;
  status: MemoryStatus;
  createdAt: Date;
  retiredAt?: Date;
  retireReason?: string;
};

export type RowLink = {
  memoryId: string;
  table: string;
  rowId: string;
};

export type Retirement = {
  memoryId: string;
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
