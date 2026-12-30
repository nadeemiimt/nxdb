import { SupportAgent } from "./agent.js";
import {
  changePlanOutsideConversation,
  createPool,
  databaseUrl,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "./db.js";
import { checkPassCondition } from "./pass.js";
import { Rowtruth } from "./rowtruth.js";

const CUSTOMER_ID = "acme";
const START_PLAN = "monthly";
const NEXT_PLAN = "annual";

async function main(): Promise<void> {
  const connectionString = databaseUrl();
  const pool = createPool(connectionString);

  if (!(await pingDatabase(pool))) {
    console.error(
      `Cannot reach Postgres at ${connectionString}. Set DATABASE_URL to a local database and retry.`,
    );
    process.exitCode = 1;
    await pool.end();
    return;
  }

  const rowtruth = new Rowtruth({
    pool,
    connectionString,
    memoryPool: pool,
  });
  const agent = new SupportAgent(rowtruth);

  try {
    await rowtruth.migrate();
    await resetDatabase(pool);
    await rowtruth.startWatching();

    const subscription = await insertSubscription(pool, CUSTOMER_ID, START_PLAN);
    await rowtruth.catchUp();

    const memory = rowtruth.remember(
      `Customer ${CUSTOMER_ID} is on the ${START_PLAN} plan`,
      [{ table: "subscriptions", rowId: String(subscription.id) }],
    );

    console.log("Rowtruth demo");
    console.log("=============");
    console.log(
      `Seeded subscriptions row ${subscription.id}: customer ${CUSTOMER_ID}, plan ${START_PLAN}`,
    );
    console.log(`Declared memory ${memory.id}: "${memory.text}"`);
    console.log(
      `Link: memory depends on subscriptions row ${subscription.id}`,
    );

    const before = await agent.askAboutPlan(CUSTOMER_ID);
    printAnswer("Before the outside change", before);

    console.log("\nChanging the plan in the database, outside any conversation...");
    const updated = await changePlanOutsideConversation(
      pool,
      CUSTOMER_ID,
      NEXT_PLAN,
    );
    console.log(
      `subscriptions row ${updated.id} is now plan ${updated.plan} (updated_at ${updated.updatedAt.toISOString()})`,
    );

    const retiredNow = await rowtruth.catchUp();
    console.log("\nRetirements");
    console.log("-----------");
    if (retiredNow.length === 0 && rowtruth.retirements().length === 0) {
      console.log("No memories were retired.");
    }
    for (const retirement of rowtruth.retirements()) {
      console.log(`- memory: "${retirement.memoryText}"`);
      console.log(`  reason: ${retirement.reason}`);
      console.log(`  retired_at: ${retirement.retiredAt.toISOString()}`);
    }

    const after = await agent.askAboutPlan(CUSTOMER_ID);
    printAnswer("After the outside change", after);

    const result = checkPassCondition({
      retiredPlan: START_PLAN,
      currentPlan: NEXT_PLAN,
      answers: [after],
      retirements: rowtruth.retirements(),
    });

    console.log("\nPass condition");
    console.log("--------------");
    if (result.ok) {
      console.log(
        "PASS: no answer used the retired plan, and every retirement shows its reason.",
      );
    } else {
      console.log("FAIL:");
      for (const failure of result.failures) {
        console.log(`- ${failure}`);
      }
      process.exitCode = 1;
    }
  } finally {
    await rowtruth.stopWatching();
    await pool.end();
  }
}

function printAnswer(
  label: string,
  answer: Awaited<ReturnType<SupportAgent["askAboutPlan"]>>,
): void {
  console.log(`\n${label}`);
  console.log("-".repeat(label.length));
  console.log(`Q: ${answer.question}`);
  console.log(`A: ${answer.answer}`);
  console.log(`Live plan: ${answer.livePlan ?? "none"}`);
  console.log(`Live read at: ${answer.liveReadAt.toISOString()}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
