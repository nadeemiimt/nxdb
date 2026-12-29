import { SupportAgent } from "../src/agent.js";
import { sleep } from "../src/adapters/mapping.js";
import type { DatabaseAdapter } from "../src/adapters/types.js";
import { checkPassCondition } from "../src/pass.js";
import { Rowtruth } from "../src/rowtruth.js";

export async function waitForRetirement(
  rowtruth: Rowtruth,
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await rowtruth.catchUp();
    if (rowtruth.retirements().length > 0) {
      return;
    }
    await sleep(50);
  }
}

export async function runAdapterPassCondition(input: {
  adapter: DatabaseAdapter;
  insert: (customerId: string, plan: string) => Promise<{ id: number | string }>;
  changePlan: (customerId: string, plan: string) => Promise<unknown>;
}): Promise<void> {
  const rowtruth = new Rowtruth({ adapter: input.adapter });
  const agent = new SupportAgent(rowtruth);
  await rowtruth.startWatching();

  try {
    const subscription = await input.insert("acme", "monthly");
    await waitForInsertCatchUp(rowtruth, String(subscription.id));

    const memory = rowtruth.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: String(subscription.id) },
    ]);

    const before = await agent.askAboutPlan("acme");
    if (!/\bmonthly\b/i.test(before.answer) || before.livePlan !== "monthly") {
      throw new Error(`Expected monthly before the change, got ${before.answer}`);
    }
    if (rowtruth.store.getMemory(memory.id)?.status !== "active") {
      throw new Error("Memory should stay active before the outside change");
    }

    await input.changePlan("acme", "annual");
    await waitForRetirement(rowtruth);

    const afterFirst = await agent.askAboutPlan("acme");
    const afterSecond = await agent.askAboutPlan(
      "acme",
      "Remind me which plan acme is on.",
    );

    const stored = rowtruth.store.getMemory(memory.id);
    if (stored?.status !== "retired" || !stored.retireReason?.trim()) {
      throw new Error("Linked memory was not retired with a reason");
    }
    if (!/plan monthly → annual/.test(stored.retireReason ?? "")) {
      throw new Error(`Unexpected retirement reason: ${stored.retireReason}`);
    }

    const result = checkPassCondition({
      retiredPlan: "monthly",
      currentPlan: "annual",
      answers: [afterFirst, afterSecond],
      retirements: rowtruth.retirements(),
    });
    if (!result.ok) {
      throw new Error(result.failures.join("; "));
    }
  } finally {
    await rowtruth.stopWatching();
  }
}

export async function runWriteReceipt(input: {
  adapter: DatabaseAdapter;
  insert: (customerId: string, plan: string) => Promise<{ id: number | string }>;
}): Promise<void> {
  const rowtruth = new Rowtruth({ adapter: input.adapter });
  await rowtruth.startWatching();
  try {
    const acme = await input.insert("acme", "monthly");
    const beta = await input.insert("beta", "monthly");
    await waitForInsertCatchUp(rowtruth, String(acme.id));
    await waitForInsertCatchUp(rowtruth, String(beta.id));

    await rowtruth.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const betaMemory = await rowtruth.saveFact(
      "Customer beta is on the monthly plan",
      { table: "subscriptions", rowId: String(beta.id) },
    );

    const receipt = await rowtruth.writeRecord(
      "subscriptions",
      String(acme.id),
      { plan: "annual" },
    );
    if (receipt.row.plan !== "annual") {
      throw new Error(`Write receipt live plan was ${receipt.row.plan}`);
    }
    if (receipt.retiredMemories.length === 0) {
      throw new Error("Write receipt did not name the retired memory");
    }
    if (!/plan monthly → annual/.test(receipt.retiredMemories[0]?.reason ?? "")) {
      throw new Error(
        `Unexpected receipt reason: ${receipt.retiredMemories[0]?.reason}`,
      );
    }
    if (rowtruth.store.getMemory(betaMemory.id)?.status !== "active") {
      throw new Error("Write retired a memory tied to a different row");
    }
  } finally {
    await rowtruth.stopWatching();
  }
}

export async function runLiveReadBackstop(input: {
  adapter: DatabaseAdapter;
  insert: (customerId: string, plan: string) => Promise<{ id: number | string }>;
  changePlan: (customerId: string, plan: string) => Promise<unknown>;
}): Promise<{ livePlan: string | null; memoryStillActive: boolean }> {
  const rowtruth = new Rowtruth({ adapter: input.adapter });
  const agent = new SupportAgent(rowtruth);

  const subscription = await input.insert("acme", "monthly");
  await rowtruth.catchUp();
  rowtruth.remember("Customer acme is on the monthly plan", [
    { table: "subscriptions", rowId: String(subscription.id) },
  ]);

  await input.changePlan("acme", "annual");

  const live = await rowtruth.liveRead("subscriptions", String(subscription.id));
  const answer = await agent.askAboutPlan("acme", undefined, { catchUp: false });
  return {
    livePlan: live.row?.plan ?? answer.livePlan,
    memoryStillActive: rowtruth.store.activeMemories().length === 1,
  };
}

async function waitForInsertCatchUp(
  rowtruth: Rowtruth,
  rowId: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 8_000) {
    const live = await rowtruth.liveRead("subscriptions", rowId);
    await rowtruth.catchUp();
    if (live.row) {
      // Drain the INSERT before a memory is linked, matching the Postgres tests.
      await sleep(50);
      await rowtruth.catchUp();
      return;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting to observe INSERT for subscriptions ${rowId}`);
}
