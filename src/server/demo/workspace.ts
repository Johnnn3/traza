import { randomBytes, randomUUID } from "node:crypto";
import bs58 from "bs58";
import { and, eq } from "drizzle-orm";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { schema, db, type Tx } from "../db";
import { AppError } from "../errors";
import { DEMO_HOLDINGS, DEMO_TOKENS } from "./data";
import { credit } from "./holdings";

const { cards, receipts, sessions, tokens, wallets } = schema;

export function requireDemo(session: Session) {
  if (session.environment !== "demo") throw new AppError("forbidden", "This action only works in the demo.");
}

/** Creates a demo wallet with sample holdings, no activity and an empty sample card. */
export async function provisionDemoWallet(tx: Tx, userId: string) {
  await tx
    .insert(tokens)
    .values(DEMO_TOKENS.map((t) => ({ ...t, environment: "demo" as const })))
    .onConflictDoNothing();
  const [wallet] = await tx
    .insert(wallets)
    // 64 characters: longer than any real Solana address, so it can't be mistaken for one.
    .values({ userId, environment: "demo", kind: "demo", address: `Demo${bs58.encode(randomBytes(48)).slice(0, 60)}` })
    .returning();
  for (const [asset, amount] of Object.entries(DEMO_HOLDINGS)) await credit(tx, wallet!.id, asset, amount);
  await tx.insert(cards).values({
    walletId: wallet!.id,
    environment: "demo",
    provider: "demo-cards",
    providerRef: `sample-card-${randomUUID()}`,
    last4: "0000",
    currency: "USD",
    balanceMicro: 0n,
    balanceAsOf: new Date(),
  });
  return wallet!;
}

/**
 * Gives the user a fresh demo workspace. The old one is retired, not deleted:
 * ledgers are append-only even in the demo. Its public receipts are taken down.
 */
export async function resetDemo(session: Session) {
  requireDemo(session);
  await db().transaction(async (tx) => {
    const now = new Date();
    const [old] = await tx.select().from(wallets).where(eq(wallets.id, session.walletId)).for("update");
    if (!old || old.retiredAt) return;
    await tx.update(wallets).set({ retiredAt: now }).where(eq(wallets.id, old.id));
    await tx
      .update(receipts)
      .set({ status: "unpublished", unpublishedAt: now, updatedAt: now })
      .where(and(eq(receipts.walletId, old.id), eq(receipts.status, "published")));
    const wallet = await provisionDemoWallet(tx, session.userId);
    // Every session on the old workspace moves, including other tabs and browsers.
    await tx.update(sessions).set({ walletId: wallet.id }).where(eq(sessions.walletId, old.id));
    await audit(tx, { action: "demo.reset", userId: session.userId, walletId: wallet.id, environment: "demo" });
  });
}
