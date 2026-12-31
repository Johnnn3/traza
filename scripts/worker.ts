import "dotenv/config";
import { parseArgs } from "node:util";
import { closeDb } from "../src/server/db";
import { requeueByName, runBackgroundChecks } from "../src/server/jobs/background";
import { errorCode } from "../src/server/operations";

/**
 * Finishes trades and card fundings, and keeps wallet balances reconciled,
 * without anyone having the app open.
 *   npm run worker                       keep running
 *   npm run worker -- --once             one round, for a scheduler
 *   npm run worker -- --requeue <id|all> check operations that need review again
 */
const { values } = parseArgs({ options: { once: { type: "boolean" }, requeue: { type: "string" } } });
const EVERY_MS = 5_000;
const MAX_WAIT_MS = 60_000;

let stopping = false;
let wake = () => {};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // The current round finishes first. Leases cover the case where it can't.
    stopping = true;
    wake();
  });
}

if (values.requeue) {
  console.log(`${await requeueByName(values.requeue)} operations put back on the schedule.`);
} else {
  if (!values.once) console.log("Background checks are running. Press Ctrl+C to stop.");
  let failures = 0;
  while (!stopping) {
    try {
      const { operations: o, wallets: w, cards: c } = await runBackgroundChecks();
      failures = 0;
      if (values.once || o.settled + o.retry + o.needs_review + w.checked + c.checked + c.failed) {
        console.log(`${new Date().toISOString()} operations: ${o.settled} settled, ${o.retry} to retry, ${o.needs_review} need review. Wallets: ${w.checked} checked, ${w.notReconciled} not reconciled. Cards: ${c.checked} checked, ${c.failed} failed.`);
      }
    } catch (error) {
      failures += 1;
      console.error(`Background checks failed: ${errorCode(error)}`);
      if (values.once) process.exitCode = 1;
    }
    if (values.once || stopping) break;
    const wait = Math.min(EVERY_MS * 2 ** failures, MAX_WAIT_MS);
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, wait);
    });
  }
}
await closeDb();
process.exit();
