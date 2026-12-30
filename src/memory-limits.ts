/**
 * Caps for what Rowtruth keeps in process memory.
 * The durable Postgres log remains the long-term store when configured.
 * Live reads remain the answer backstop.
 */
export type MemoryLimits = {
  /**
   * Active facts kept in RAM. Facts that are neither frequent nor recent
   * are dropped first. See factScore in fact-usage.ts.
   */
  maxActiveFacts: number;
  /** Retired facts kept in RAM. Same frequent-and-recent score as active facts. */
  maxRetiredFacts: number;
  /** Retirement records kept in RAM. */
  maxRetirements: number;
  /** Last live-read metadata rows kept in RAM. */
  maxLastReads: number;
};

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  maxActiveFacts: 256,
  maxRetiredFacts: 64,
  maxRetirements: 64,
  maxLastReads: 32,
};

export function resolveMemoryLimits(
  limits?: Partial<MemoryLimits>,
): MemoryLimits {
  return {
    maxActiveFacts: positive(
      limits?.maxActiveFacts,
      DEFAULT_MEMORY_LIMITS.maxActiveFacts,
    ),
    maxRetiredFacts: nonNegative(
      limits?.maxRetiredFacts,
      DEFAULT_MEMORY_LIMITS.maxRetiredFacts,
    ),
    maxRetirements: nonNegative(
      limits?.maxRetirements,
      DEFAULT_MEMORY_LIMITS.maxRetirements,
    ),
    maxLastReads: nonNegative(
      limits?.maxLastReads,
      DEFAULT_MEMORY_LIMITS.maxLastReads,
    ),
  };
}

function positive(value: number | undefined, fallback: number): number {
  if (value == null) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("maxActiveFacts must be an integer of at least 1");
  }
  return value;
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (value == null) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("Memory limits must be integers of at least 0");
  }
  return value;
}
