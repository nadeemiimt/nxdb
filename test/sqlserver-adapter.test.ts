import { afterEach, describe, expect, it } from "vitest";
import { SqlServerAdapter } from "../src/adapters/sqlserver.js";
import {
  runAdapterPassCondition,
  runLiveReadBackstop,
  runWriteReceipt,
} from "./adapter-support.js";

async function openAdapter(database: string): Promise<SqlServerAdapter | null> {
  const adapter = new SqlServerAdapter({ database, pollIntervalMs: 150 });
  if (!(await adapter.ping())) {
    await adapter.close();
    return null;
  }
  await adapter.migrate();
  await adapter.reset();
  return adapter;
}

describe("SQL Server adapter", () => {
  const opened: SqlServerAdapter[] = [];

  afterEach(async () => {
    while (opened.length > 0) {
      const adapter = opened.pop();
      await adapter?.close();
    }
  });

  it("detects row changes with change tracking and reads the live row", async () => {
    const adapter = await openAdapter("rowtruth_mssql_test");
    if (!adapter) {
      console.warn("Skipping SQL Server tests: cannot reach a local SQL Server.");
      return;
    }
    opened.push(adapter);
    expect(adapter.changeFeed).toBe("sqlserver-change-tracking");
    await runAdapterPassCondition({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
      changePlan: (customerId, plan) =>
        adapter.changePlanOutsideConversation(customerId, plan),
    });
  });

  it("returns a write receipt with the live value and retired memories", async () => {
    const adapter = await openAdapter("rowtruth_mssql_receipt");
    if (!adapter) {
      console.warn("Skipping SQL Server write-receipt test: cannot reach a local SQL Server.");
      return;
    }
    opened.push(adapter);
    await runWriteReceipt({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    });
  });

  it("reads the live row even if retirement has not run yet", async () => {
    const adapter = await openAdapter("rowtruth_mssql_live");
    if (!adapter) {
      console.warn("Skipping SQL Server live-read test: cannot reach a local SQL Server.");
      return;
    }
    opened.push(adapter);
    const result = await runLiveReadBackstop({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
      changePlan: (customerId, plan) =>
        adapter.changePlanOutsideConversation(customerId, plan),
    });
    expect(result.livePlan).toBe("annual");
    expect(result.memoryStillActive).toBe(true);
  });
});
