/**
 * In-process use counters for facts kept in RAM.
 * Counts are process-local. A restart starts from zero; the durable log
 * still holds the facts themselves.
 */
export type FactUsage = {
  useCount: number;
  lastUsedAt: Date;
};

export type FactPrediction = {
  factId: string;
  score: number;
  useCount: number;
  lastUsedAt: Date;
  reason: string;
};

/**
 * Score = useCount + 1 / (1 + minutes since last use).
 * Frequent facts keep a high score after they go idle. A fact used just now
 * gets a recency boost of about 1. Eviction drops the lowest scores first.
 */
export function factScore(usage: FactUsage, now = Date.now()): number {
  const minutesIdle = Math.max(0, (now - usage.lastUsedAt.getTime()) / 60_000);
  return usage.useCount + 1 / (1 + minutesIdle);
}

export function emptyUsage(at: Date): FactUsage {
  return { useCount: 0, lastUsedAt: new Date(at) };
}

/**
 * Guess the next fact: among active facts not just used, pick the highest
 * score. Ties go to the more recently used fact, then the newer createdAt.
 * This looks only at RAM. It does not read conversation text.
 */
export function predictNextFact(
  facts: Array<{ id: string; status: string; createdAt: Date }>,
  usageOf: (id: string) => FactUsage,
  excludeIds: ReadonlySet<string>,
  now = Date.now(),
): FactPrediction | null {
  const candidates = facts.filter(
    (fact) => fact.status === "active" && !excludeIds.has(fact.id),
  );
  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((left, right) => {
    const leftUsage = usageOf(left.id);
    const rightUsage = usageOf(right.id);
    const scoreDiff = factScore(rightUsage, now) - factScore(leftUsage, now);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    const recency =
      rightUsage.lastUsedAt.getTime() - leftUsage.lastUsedAt.getTime();
    if (recency !== 0) {
      return recency;
    }
    return right.createdAt.getTime() - left.createdAt.getTime();
  });

  const winner = candidates[0];
  if (!winner) {
    return null;
  }
  const usage = usageOf(winner.id);
  const score = factScore(usage, now);
  return {
    factId: winner.id,
    score,
    useCount: usage.useCount,
    lastUsedAt: new Date(usage.lastUsedAt),
    reason: `Highest score ${score.toFixed(3)} from ${usage.useCount} uses, last used ${usage.lastUsedAt.toISOString()}`,
  };
}
