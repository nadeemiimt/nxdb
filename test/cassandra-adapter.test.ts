import { afterEach, describe, expect, it } from "vitest";
import { CassandraAdapter } from "../src/adapters/cassandra.js";
import { Rowtruth } from "../src/rowtruth.js";
import {
  runAdapterPassCondition,
  runLiveReadBackstop,
  runWriteReceipt,
  waitForRetirement,
} from "./adapter-support.js";

async function openAdapter(keyspace: string): Promise<CassandraAdapter | null> {
  const adapter = new CassandraAdapter({ keyspace, pollIntervalMs: 100 });
  if (!(await adapter.ping())) {
    await adapter.close();
    return null;
  }
  await adapter.migrate();
  await adapter.reset();
  return adapter;
}

describe("Cassandra adapter", () => {
  const opened: CassandraAdapter[] = [];

  afterEach(async () => {
    while (opened.length > 0) {
      const adapter = opened.pop();
      await adapter?.close();
    }
  });

  it("retires memory from the application change log and reads the live row", async () => {
    const adapter = await openAdapter("rowtruth_cass_test");
    if (!adapter) {
      console.warn("Skipping Cassandra tests: cannot reach a local Cassandra node.");
      return;
    }
    opened.push(adapter);
    expect(adapter.changeFeed).toBe("cassandra-change-log+poll");
    await runAdapterPassCondition({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
      changePlan: (customerId, plan) =>
        adapter.changePlanOutsideConversation(customerId, plan),
    });
  });

  it("reads the live row even if retirement has not run yet", async () => {
    const adapter = await openAdapter("rowtruth_cass_live");
    if (!adapter) {
      console.warn("Skipping Cassandra live-read test: cannot reach Cassandra.");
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

  it("returns a write receipt with the live value and retired memories", async () => {
    const adapter = await openAdapter("rowtruth_cass_receipt");
    if (!adapter) {
      console.warn("Skipping Cassandra write-receipt test: cannot reach Cassandra.");
      return;
    }
    opened.push(adapter);
    await runWriteReceipt({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    });
  });

  it("polls the live row when a writer skips the change log", async () => {
    const adapter = await openAdapter("rowtruth_cass_poll");
    if (!adapter) {
      console.warn("Skipping Cassandra poll test: cannot reach Cassandra.");
      return;
    }
    opened.push(adapter);

    const rowtruth = new Rowtruth({ adapter });
    await rowtruth.startWatching();
    try {
      const subscription = await adapter.insertSubscription("acme", "monthly");
      await rowtruth.catchUp();
      const memory = rowtruth.remember("Customer acme is on the monthly plan", [
        { table: "subscriptions", rowId: String(subscription.id) },
      ]);

      await adapter.updatePlanWithoutChangeLog("acme", "annual");
      await waitForRetirement(rowtruth);

      expect(rowtruth.store.getMemory(memory.id)?.status).toBe("retired");
      expect(rowtruth.store.getMemory(memory.id)?.retireReason).toMatch(
        /plan monthly → annual/,
      );
      const live = await rowtruth.liveRead(
        "subscriptions",
        String(subscription.id),
      );
      expect(live.row?.plan).toBe("annual");
    } finally {
      await rowtruth.stopWatching();
    }
  });
});
