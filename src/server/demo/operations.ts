import { and, eq } from "drizzle-orm";
import { db, schema, type Tx } from "../db";

const { demoOperations } = schema;

/** The demo providers' order book: lets them behave like remote services with their own memory. */
export async function submitOnce(
  op: { ref: string; walletId: string; idempotencyKey: string; payload: Record<string, string>; outcome: string },
  onFirst: (tx: Tx) => Promise<void>,
) {
  return db().transaction(async (tx) => {
    const [row] = await tx.insert(demoOperations).values({ ...op, submittedAt: new Date() }).onConflictDoNothing().returning();
    if (row) {
      await onFirst(tx);
      return row;
    }
    const [existing] = await tx.select().from(demoOperations).where(eq(demoOperations.idempotencyKey, op.idempotencyKey));
    return existing!;
  });
}

export async function findOperation(idempotencyKey: string) {
  const [row] = await db().select().from(demoOperations).where(eq(demoOperations.idempotencyKey, idempotencyKey));
  return row;
}

/** Runs the balance effect of an operation exactly once. */
export async function settleOnce(ref: string, effect: (tx: Tx) => Promise<void>) {
  await db().transaction(async (tx) => {
    const [row] = await tx
      .update(demoOperations)
      .set({ settled: true })
      .where(and(eq(demoOperations.ref, ref), eq(demoOperations.settled, false)))
      .returning({ ref: demoOperations.ref });
    if (row) await effect(tx);
  });
}

export const after = (start: Date, ms: number) => new Date(start.getTime() + ms);
