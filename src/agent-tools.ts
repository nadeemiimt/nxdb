import type { Rowtruth } from "./rowtruth.js";
import type {
  FactLookup,
  FreshnessCheck,
  Memory,
  RecordPatch,
  RecordRef,
  RetirementExplanation,
  WriteReceipt,
} from "./types.js";

/**
 * Agent-facing memory tool. An agent saves facts linked to records, looks up
 * live facts, checks freshness before answering, and writes rows with a receipt.
 */
export class AgentMemoryTool {
  constructor(private readonly rowtruth: Rowtruth) {}

  /** Save a fact linked to one record, or to several records. */
  saveFact(text: string, records: RecordRef | RecordRef[]): Promise<Memory> {
    return this.rowtruth.saveFact(text, records);
  }

  /**
   * Save several facts in one memory. A change to one row retires only the
   * facts tied to that row.
   */
  saveFacts(
    facts: Array<{ text: string; records: RecordRef | RecordRef[] }>,
  ): Promise<Memory> {
    return this.rowtruth.saveFacts(facts);
  }

  /** Live facts for a record, plus retired facts and why they were retired. */
  lookupFacts(records: RecordRef | RecordRef[]): Promise<FactLookup> {
    return this.rowtruth.lookupFacts(records);
  }

  /** Why an old fact or memory was retired. */
  explainRetirement(id: string): Promise<RetirementExplanation> {
    return this.rowtruth.explainRetirement(id);
  }

  /**
   * Ask whether the linked row changed. Returns the live value and the
   * retirement reason. Call this before answering.
   */
  checkFreshness(records: RecordRef | RecordRef[]): Promise<FreshnessCheck> {
    return this.rowtruth.checkFreshness(records);
  }

  /** Update a row through the library. Returns the new value and retired memories. */
  writeRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
    source?: string,
  ): Promise<WriteReceipt> {
    return this.rowtruth.writeRecord(table, rowId, patch, source);
  }
}
