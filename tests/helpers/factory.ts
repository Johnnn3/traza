import { randomBytes, randomUUID } from "node:crypto";
import bs58 from "bs58";
import { and, eq } from "drizzle-orm";
import type { Environment, EvidenceStatus } from "@/lib/evidence";
import { MAX_MICRO } from "@/lib/money";
import { db, schema } from "@/server/db";
import { beginFunding, confirmFunding, recordPurchase, recordSaleProceeds, type RecordPurchase } from "@/server/money-trail/engine";
import type { Scope } from "@/server/money-trail/ledger";

export const usd = (n: number) => BigInt(n) * 1_000_000n;
/** Minutes after a fixed origin, so event order is explicit in every test. */
export const t = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 12, minutes));

const EVIDENCE: Record<Environment, { sale: EvidenceStatus; card: EvidenceStatus; purchase: EvidenceStatus }> = {
  demo: { sale: "sample", card: "sample", purchase: "sample" },
  sandbox: { sale: "sandbox_test", card: "sandbox_test", purchase: "sandbox_test" },
  live: { sale: "verified_solana", card: "confirmed_vibed", purchase: "reported_vibed" },
};

export async function makeWallet(environment: Environment = "demo", userId?: string, address = bs58.encode(randomBytes(32))) {
  const uid = userId ?? (await db().insert(schema.users).values({}).returning())[0]!.id;
  const [wallet] = await db()
    .insert(schema.wallets)
    .values({ userId: uid, environment, kind: environment === "demo" ? "demo" : "solana", address, verifiedAt: new Date() })
    .returning();
  const scope: Scope = { walletId: wallet!.id, environment };
  const [card] = await db()
    .insert(schema.cards)
    .values({ ...scope, provider: "test", providerRef: randomUUID(), last4: "0000", currency: "USD" })
    .returning();
  return { userId: uid, scope, cardId: card!.id, address };
}
export type TestWallet = Awaited<ReturnType<typeof makeWallet>>;

export async function makeTrade(w: TestWallet, micro: bigint, at: Date, { mint = `mint-${randomUUID()}`, ...over }: Partial<typeof schema.trades.$inferInsert> & { mint?: string } = {}) {
  // A token has one record, whichever trade or test needed it first.
  await db().insert(schema.tokens).values({ environment: w.scope.environment, mint, symbol: "TEST", name: "Test token", decimals: 6 }).onConflictDoNothing();
  const [token] = await db().select().from(schema.tokens).where(and(eq(schema.tokens.environment, w.scope.environment), eq(schema.tokens.mint, mint)));
  const [trade] = await db()
    .insert(schema.trades)
    .values({
      ...w.scope,
      tokenId: token!.id,
      side: "sell",
      status: "finalized",
      provider: "test",
      tokenAmount: 1_000_000n,
      quotedUsdcMicro: micro + 5n,
      actualUsdcMicro: micro,
      quoteExpiresAt: at,
      finalizedAt: at,
      evidence: EVIDENCE[w.scope.environment].sale,
      ...over,
    })
    .returning();
  return trade!;
}

export const sell = async (w: TestWallet, micro: bigint, at: Date, over?: Partial<typeof schema.trades.$inferInsert>) =>
  recordSaleProceeds(w.scope, (await makeTrade(w, micro, at, over)).id);

/** Funds against all recorded proceeds unless told what a balance check allowed. */
export const begin = (w: TestWallet, micro: bigint, at: Date, over: { fee?: bigint; key?: string; attributable?: bigint } = {}) =>
  beginFunding(w.scope, {
    cardId: w.cardId,
    idempotencyKey: over.key ?? randomUUID(),
    requestedMicro: micro,
    estimatedFeeMicro: over.fee ?? 0n,
    provider: "test",
    initiatedAt: at,
    attributableMicro: over.attributable ?? MAX_MICRO,
    balanceCheckId: null,
  });

export async function fund(w: TestWallet, micro: bigint, at: Date, fee = 0n) {
  const { funding } = await begin(w, micro, at, { fee });
  return confirmFunding(w.scope, funding.id, { creditedMicro: micro, feeMicro: fee, evidence: EVIDENCE[w.scope.environment].card, confirmedAt: at });
}

export const buy = async (w: TestWallet, micro: bigint | null, at: Date, over: Partial<RecordPurchase> = {}) =>
  (
    await recordPurchase(w.scope, {
      cardId: w.cardId,
      provider: "test",
      providerRef: randomUUID(),
      merchant: "Test merchant",
      status: "completed",
      amountMinor: micro === null ? 1000n : micro / 10_000n,
      currency: "USD",
      usdMicro: micro,
      evidence: EVIDENCE[w.scope.environment].purchase,
      occurredAt: at,
      ...over,
    })
  ).purchase;

export const refundInput = (purchaseId: string, micro: bigint, at: Date, providerRef: string = randomUUID()) => ({
  purchaseId,
  provider: "test",
  providerRef,
  amountMinor: micro / 10_000n,
  currency: "USD",
  usdMicro: micro,
  evidence: "sample" as const,
  occurredAt: at,
});

export const lot = async (id: string) => {
  const [s] = await db().select().from(schema.saleProceeds).where(eq(schema.saleProceeds.id, id));
  return {
    available: s!.availableMicro,
    reserved: s!.reservedMicro,
    allocated: s!.allocatedMicro,
    consumed: s!.consumedMicro,
    fees: s!.feesMicro,
    redeployed: s!.redeployedMicro,
    withdrawn: s!.withdrawnMicro,
    setAside: s!.setAsideMicro,
    unresolved: s!.unresolvedMicro,
  };
};
export const bucket = (over: Partial<Awaited<ReturnType<typeof lot>>>) => ({
  available: 0n, reserved: 0n, allocated: 0n, consumed: 0n, fees: 0n, redeployed: 0n, withdrawn: 0n, setAside: 0n, unresolved: 0n, ...over,
});
export const slices = (fundingId: string) =>
  db().select().from(schema.allocations).where(eq(schema.allocations.fundingId, fundingId)).orderBy(schema.allocations.position);

/** The database's own message sits on `cause` once Drizzle wraps it. */
export const dbError = async (p: PromiseLike<unknown>) => {
  try {
    await p;
  } catch (e) {
    return String((e as Error).cause ?? e);
  }
  throw new Error("Expected the database to refuse this statement");
};
