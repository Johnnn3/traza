import "dotenv/config";
import { getSession, startDemoSession } from "../src/server/auth/service";
import { config } from "../src/server/config";
import { closeDb } from "../src/server/db";
import { loadSampleHistory } from "../src/server/demo/simulate";
import { scopeOf } from "../src/server/money-trail/ledger";
import { listTrails } from "../src/server/money-trail/queries";
import { createReceipt, getOwnedReceipt, publishReceipt } from "../src/server/receipts/service";

/** Adds one demo workspace with history and a public sample receipt. Writes to the demo environment only. */
const { token } = await startDemoSession();
const session = (await getSession(token))!;
await loadSampleHistory(session);
const trail = (await listTrails(scopeOf(session))).find((t) => t.purchase.merchant === "Lumen Audio")!;
const { id } = await createReceipt(session, trail.id);
await publishReceipt(session, id);
console.log(`Demo data added.\nSample public receipt: ${(await getOwnedReceipt(scopeOf(session), id)).publicUrl}\nOpen ${config().origin} and choose "Open with activity" to explore your own copy.`);
await closeDb();
