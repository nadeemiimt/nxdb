import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MONGO_STANDALONE_URL,
  DEFAULT_MONGO_URL,
  MongoAdapter,
} from "../src/adapters/mongodb.js";
import {
  runAdapterPassCondition,
  runLiveReadBackstop,
  runWriteReceipt,
} from "./adapter-support.js";

const replicaUrl = process.env.MONGO_URL?.trim() || DEFAULT_MONGO_URL;
const standaloneUrl =
  process.env.MONGO_STANDALONE_URL?.trim() || DEFAULT_MONGO_STANDALONE_URL;

async function openAdapter(
  url: string,
  dbName: string,
  forcePoll = false,
): Promise<MongoAdapter | null> {
  const adapter = new MongoAdapter({ url, dbName, forcePoll, pollIntervalMs: 100 });
  if (!(await adapter.ping())) {
    await adapter.close();
    return null;
  }
  await adapter.migrate();
  await adapter.reset();
  return adapter;
}

describe("MongoDB adapter", () => {
  const opened: MongoAdapter[] = [];

  afterEach(async () => {
    while (opened.length > 0) {
      const adapter = opened.pop();
      await adapter?.close();
    }
  });

  it("uses a change stream on a replica set and retires memory after a document change", async () => {
    const adapter = await openAdapter(replicaUrl, "rowtruth_mongo_rs");
    if (!adapter) {
      console.warn(`Skipping MongoDB replica-set tests: cannot reach ${replicaUrl}.`);
      return;
    }
    opened.push(adapter);
    await adapter.startWatching(() => undefined);
    expect(adapter.changeFeed).toBe("mongodb-change-stream");
    await adapter.stopWatching();

    await runAdapterPassCondition({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
      changePlan: (customerId, plan) =>
        adapter.changePlanOutsideConversation(customerId, plan),
    });
  });

  it("reads the live document even if retirement has not run yet", async () => {
    const adapter = await openAdapter(replicaUrl, "rowtruth_mongo_live");
    if (!adapter) {
      console.warn(`Skipping MongoDB live-read test: cannot reach ${replicaUrl}.`);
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
    const adapter = await openAdapter(replicaUrl, "rowtruth_mongo_receipt");
    if (!adapter) {
      console.warn(`Skipping MongoDB write-receipt test: cannot reach ${replicaUrl}.`);
      return;
    }
    opened.push(adapter);
    await runWriteReceipt({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    });
  });

  it("falls back to polling when the deployment is not a replica set", async () => {
    const adapter = await openAdapter(standaloneUrl, "rowtruth_mongo_poll");
    if (!adapter) {
      console.warn(
        `Skipping MongoDB standalone poll tests: cannot reach ${standaloneUrl}.`,
      );
      return;
    }
    opened.push(adapter);
    await adapter.startWatching(() => undefined);
    expect(adapter.changeFeed).toBe("mongodb-poll");
    await adapter.stopWatching();

    await runAdapterPassCondition({
      adapter,
      insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
      changePlan: (customerId, plan) =>
        adapter.changePlanOutsideConversation(customerId, plan),
    });
  });
});
