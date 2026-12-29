import { and, eq, gte, sql } from "drizzle-orm";
import { schema, type Executor } from "../db";

const { demoHoldings } = schema;

export async function credit(tx: Executor, walletId: string, asset: string, amount: bigint) {
  if (amount === 0n) return;
  await tx
    .insert(demoHoldings)
    .values({ walletId, asset, amount })
    .onConflictDoUpdate({ target: [demoHoldings.walletId, demoHoldings.asset], set: { amount: sql`${demoHoldings.amount} + ${amount}` } });
}

/** Returns false, changing nothing, when the balance is too low. */
export async function debit(tx: Executor, walletId: string, asset: string, amount: bigint) {
  const rows = await tx
    .update(demoHoldings)
    .set({ amount: sql`${demoHoldings.amount} - ${amount}` })
    .where(and(eq(demoHoldings.walletId, walletId), eq(demoHoldings.asset, asset), gte(demoHoldings.amount, amount)))
    .returning({ asset: demoHoldings.asset });
  return rows.length === 1;
}

export async function balances(tx: Executor, walletId: string): Promise<Record<string, bigint>> {
  const rows = await tx.select().from(demoHoldings).where(eq(demoHoldings.walletId, walletId));
  return Object.fromEntries(rows.map((r) => [r.asset, r.amount]));
}
