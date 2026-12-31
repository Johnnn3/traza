import "dotenv/config";
import { parseArgs } from "node:util";
import { CARD_KINDS, type CardKind } from "../src/lib/cards";
import { config } from "../src/server/config";
import { checkVibed } from "../src/server/vibed/check";

/**
 * Checks the connection to Vibed's sandbox. It needs VIBED_SANDBOX_API_KEY.
 *   npm run vibed:check                    prices, test balance and test cards. Changes nothing
 *   npm run vibed:check -- --card online   also makes and uses one made-up card (or "standard")
 */
const { card } = parseArgs({ options: { card: { type: "string" } } }).values;

if (card !== undefined && !(CARD_KINDS as readonly string[]).includes(card)) {
  console.error(`Give one of these kinds of card: ${CARD_KINDS.join(", ")}.`);
  process.exitCode = 1;
} else if (!config().vibedSandbox) {
  console.error("VIBED_SANDBOX_API_KEY isn't set, so there is nothing to check yet. .env.example says where to get one.");
  process.exitCode = 1;
} else {
  console.log("Vibed's sandbox. Nothing here is real money, and card numbers, addresses and ids aren't shown.\n");
  const good = await checkVibed(console.log, card as CardKind | undefined);
  console.log(good ? "\nEverything is as TRAZA expects." : "\nSomething isn't as TRAZA expects. See the lines marked WRONG.");
  process.exitCode = good ? 0 : 1;
}
