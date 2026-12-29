import { and, asc, desc, eq, gt, lt, lte, sql } from "drizzle-orm";
import type { AttributionStatus, Environment, EvidenceStatus } from "@/lib/evidence";
import { minBig, sumBig } from "@/lib/money";
import { AppError, notFound } from "../errors";
import { schema, type Tx } from "../db";
import { post, withWalletLock, type Scope } from "./ledger";

const { allocations, cardFundings, cardPurchases, ledgerEntries, moneyTrails, refunds, reversals, saleProceeds, tokens, trades } = schema;

export type Funding = typeof cardFundings.$inferSelect;
export type Purchase = typeof cardPurchases.$inferSelect;

/** The only evidence that makes a sale's proceeds usable, per environment. */
const ELIGIBLE_SALE_EVIDENCE: Record<Environment, EvidenceStatus> = {
  live: "verified_solana",
  sandbox: "sandbox_test",
  demo: "sample",
};

const inScope = <T extends typeof saleProceeds | typeof cardFundings | typeof cardPurchases | typeof trades | typeof allocations>(
  t: T,
  scope: Scope,
) => and(eq(t.walletId, scope.walletId), eq(t.environment, scope.environment));

/* ---------- sale proceeds ---------- */

/** Records a finalized sale's actual net USDC. Quotes and unfinalized trades are refused. */
export async function recordSaleProceeds(scope: Scope, tradeId: string, outer?: Tx) {
  return withWalletLock(
    scope,
    async (tx) => {
      const [existing] = await tx.select().from(saleProceeds).where(and(eq(saleProceeds.tradeId, tradeId), inScope(saleProceeds, scope)));
      if (existing) return existing;

      const [row] = await tx
        .select({ trade: trades, token: tokens })
        .from(trades)
        .innerJoin(tokens, eq(tokens.id, trades.tokenId))
        .where(and(eq(trades.id, tradeId), inScope(trades, scope)));
      if (!row) throw notFound("trade");
      const { trade, token } = row;
      if (trade.side !== "sell") throw new AppError("conflict", "Only sales produce sale proceeds.");
      if (trade.status !== "finalized" || trade.actualUsdcMicro === null || !trade.finalizedAt) {
        throw new AppError("conflict", "Sale proceeds are recorded only after the sale is finalized.");
      }

      const [sale] = await tx
        .insert(saleProceeds)
        .values({
          ...scope,
          tradeId,
          tokenMint: token.mint,
          tokenSymbol: token.symbol,
          tokenDecimals: token.decimals,
          tokenAmount: trade.actualTokenAmount ?? trade.tokenAmount,
          netUsdcMicro: trade.actualUsdcMicro,
          signature: trade.signature,
          provider: trade.provider,
          evidence: trade.evidence,
          soldAt: trade.finalizedAt,
          availableMicro: trade.actualUsdcMicro,
          reservedMicro: 0n,
          allocatedMicro: 0n,
          consumedMicro: 0n,
          feesMicro: 0n,
          redeployedMicro: 0n,
        })
        .returning();
      await post(tx, scope, {
        type: "proceeds_recorded",
        amountMicro: trade.actualUsdcMicro,
        saleProceedsId: sale!.id,
        tradeId,
        occurredAt: trade.finalizedAt,
        idempotencyKey: `proceeds:${tradeId}`,
      });
      return sale!;
    },
    outer,
  );
}

/** Earliest eligible lots first, limited to sales that happened strictly before `before`. */
const eligibleSales = (tx: Tx, scope: Scope, before: Date) =>
  tx
    .select()
    .from(saleProceeds)
    .where(
      and(
        inScope(saleProceeds, scope),
        eq(saleProceeds.evidence, ELIGIBLE_SALE_EVIDENCE[scope.environment]),
        lt(saleProceeds.soldAt, before),
        gt(saleProceeds.availableMicro, 0n),
      ),
    )
    .orderBy(asc(saleProceeds.soldAt), asc(saleProceeds.seq));

/**
 * USDC spent buying tokens can no longer pay for a card. Proceeds are used
 * before any untracked balance, so attribution is never overstated.
 */
export async function redeployProceeds(scope: Scope, input: { tradeId: string; usdcMicro: bigint; at: Date }, outer?: Tx) {
  return withWalletLock(
    scope,
    async (tx) => {
      const [done] = await tx
        .select({ id: ledgerEntries.id })
        .from(ledgerEntries)
        .where(and(eq(ledgerEntries.tradeId, input.tradeId), eq(ledgerEntries.type, "redeploy"), eq(ledgerEntries.walletId, scope.walletId)))
        .limit(1);
      if (done) return;
      let left = input.usdcMicro;
      for (const sale of await eligibleSales(tx, scope, input.at)) {
        if (left === 0n) break;
        const take = minBig(left, sale.availableMicro);
        left -= take;
        await post(tx, scope, {
          type: "redeploy",
          amountMicro: take,
          saleProceedsId: sale.id,
          tradeId: input.tradeId,
          occurredAt: input.at,
          idempotencyKey: `redeploy:${input.tradeId}:${sale.id}`,
        });
      }
    },
    outer,
  );
}

/* ---------- funding ---------- */

export type BeginFunding = {
  cardId: string;
  idempotencyKey: string;
  requestedMicro: bigint;
  estimatedFeeMicro: bigint;
  provider: string;
  initiatedAt: Date;
};

/** Creates the funding and reserves proceeds for it, before the provider is contacted. */
export async function beginFunding(scope: Scope, input: BeginFunding): Promise<{ funding: Funding; created: boolean }> {
  if (input.requestedMicro <= 0n || input.estimatedFeeMicro < 0n) throw new AppError("validation", "Enter an amount greater than zero.");
  return withWalletLock(scope, async (tx) => {
    const [existing] = await tx
      .select()
      .from(cardFundings)
      .where(and(inScope(cardFundings, scope), eq(cardFundings.idempotencyKey, input.idempotencyKey)));
    if (existing) {
      if (existing.requestedMicro !== input.requestedMicro || existing.cardId !== input.cardId) {
        throw new AppError("conflict", "This request was already used for a different funding.");
      }
      return { funding: existing, created: false };
    }

    const [funding] = await tx.insert(cardFundings).values({ ...scope, ...input, status: "reserved" }).returning();
    const pool = (await eligibleSales(tx, scope, input.initiatedAt)).map((s) => ({ id: s.id, left: s.availableMicro }));

    // The card credit is covered before the fee, so a shortfall falls on the fee first.
    let position = 0;
    for (const [kind, target] of [["principal", input.requestedMicro], ["fee", input.estimatedFeeMicro]] as const) {
      let left = target;
      for (const lot of pool) {
        if (left === 0n) break;
        const take = minBig(left, lot.left);
        if (take === 0n) continue;
        lot.left -= take;
        left -= take;
        await reserveSlice(tx, scope, { fundingId: funding!.id, saleProceedsId: lot.id, kind, position: position++, amountMicro: take, at: input.initiatedAt });
      }
      if (left > 0n) {
        await reserveSlice(tx, scope, { fundingId: funding!.id, saleProceedsId: null, kind, position: position++, amountMicro: left, at: input.initiatedAt });
      }
    }
    return { funding: funding!, created: true };
  });
}

async function reserveSlice(
  tx: Tx,
  scope: Scope,
  s: { fundingId: string; saleProceedsId: string | null; kind: "principal" | "fee"; position: number; amountMicro: bigint; at: Date },
) {
  const [slice] = await tx
    .insert(allocations)
    .values({
      ...scope,
      fundingId: s.fundingId,
      saleProceedsId: s.saleProceedsId,
      kind: s.kind,
      position: s.position,
      amountMicro: s.amountMicro,
      reservedMicro: s.amountMicro,
      heldMicro: 0n,
      consumedMicro: 0n,
      releasedMicro: 0n,
    })
    .returning();
  await post(tx, scope, {
    type: "reserve",
    amountMicro: s.amountMicro,
    saleProceedsId: s.saleProceedsId,
    allocationId: slice!.id,
    fundingId: s.fundingId,
    occurredAt: s.at,
    idempotencyKey: `reserve:${slice!.id}`,
  });
  return slice!;
}

async function lockedFunding(tx: Tx, scope: Scope, fundingId: string) {
  const [funding] = await tx.select().from(cardFundings).where(and(eq(cardFundings.id, fundingId), inScope(cardFundings, scope)));
  if (!funding) throw notFound("card funding");
  return funding;
}

const slicesOf = (tx: Tx, scope: Scope, fundingId: string) =>
  tx
    .select({ slice: allocations, reserveEntryId: ledgerEntries.id })
    .from(allocations)
    .innerJoin(ledgerEntries, and(eq(ledgerEntries.allocationId, allocations.id), eq(ledgerEntries.type, "reserve")))
    .where(and(eq(allocations.fundingId, fundingId), inScope(allocations, scope)))
    .orderBy(asc(allocations.position));

/**
 * The provider accepted the request, or we can't tell whether it did.
 * Reservations stay in place either way.
 */
export async function markFundingInFlight(scope: Scope, fundingId: string, input: { status: "processing" | "unknown"; providerRef?: string }) {
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (!["reserved", "processing", "unknown"].includes(funding.status)) return funding;
    const [updated] = await tx
      .update(cardFundings)
      .set({ status: input.status, providerRef: input.providerRef ?? funding.providerRef, updatedAt: new Date() })
      .where(eq(cardFundings.id, fundingId))
      .returning();
    return updated!;
  });
}

/** Settles against the amounts the provider confirmed, which can differ from the estimate. */
export async function confirmFunding(
  scope: Scope,
  fundingId: string,
  input: { creditedMicro: bigint; feeMicro: bigint; evidence: EvidenceStatus; confirmedAt: Date },
) {
  if (input.creditedMicro <= 0n || input.feeMicro < 0n) throw new AppError("validation", "The confirmed amounts are invalid.");
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (funding.status === "confirmed") return funding;
    if (funding.status === "failed" || funding.status === "cancelled") {
      throw new AppError("conflict", "This funding was already closed, so it can't be confirmed.");
    }
    const slices = await slicesOf(tx, scope, fundingId);
    let position = slices.length;
    for (const [kind, target] of [["principal", input.creditedMicro], ["fee", input.feeMicro]] as const) {
      const type = kind === "principal" ? "commit" : "fee_spent";
      let left = target;
      for (const { slice, reserveEntryId } of slices.filter((s) => s.slice.kind === kind)) {
        const keep = minBig(left, slice.reservedMicro);
        left -= keep;
        const base = { saleProceedsId: slice.saleProceedsId, allocationId: slice.id, fundingId, occurredAt: input.confirmedAt };
        if (keep > 0n) await post(tx, scope, { ...base, type, amountMicro: keep, idempotencyKey: `${type}:${slice.id}` });
        const excess = slice.reservedMicro - keep;
        if (excess > 0n) {
          await post(tx, scope, { ...base, type: "release", amountMicro: excess, reversesId: reserveEntryId, idempotencyKey: `release:${slice.id}` });
        }
      }
      if (left > 0n) {
        // More was credited or charged than we reserved. Don't guess which sale paid for it.
        const slice = await reserveSlice(tx, scope, { fundingId, saleProceedsId: null, kind, position: position++, amountMicro: left, at: input.confirmedAt });
        await post(tx, scope, { type, amountMicro: left, allocationId: slice.id, fundingId, occurredAt: input.confirmedAt, idempotencyKey: `${type}:${slice.id}` });
      }
    }
    const [updated] = await tx
      .update(cardFundings)
      .set({
        status: "confirmed",
        creditedMicro: input.creditedMicro,
        actualFeeMicro: input.feeMicro,
        confirmedAt: input.confirmedAt,
        evidence: input.evidence,
        updatedAt: new Date(),
      })
      .where(eq(cardFundings.id, fundingId))
      .returning();
    return updated!;
  });
}

/** Releases every reservation. Call only when the provider's answer is definitive. */
export async function closeFunding(scope: Scope, fundingId: string, input: { status: "failed" | "cancelled"; reason: string; at: Date }) {
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (funding.status === "failed" || funding.status === "cancelled") return funding;
    if (funding.status === "confirmed") throw new AppError("conflict", "This funding is confirmed. Undo it with a reversal instead.");
    if (input.status === "cancelled" && funding.status !== "reserved") {
      throw new AppError("conflict", "This funding was already sent to the provider, so it can't be cancelled.");
    }
    for (const { slice, reserveEntryId } of await slicesOf(tx, scope, fundingId)) {
      await post(tx, scope, {
        type: "release",
        amountMicro: slice.reservedMicro,
        saleProceedsId: slice.saleProceedsId,
        allocationId: slice.id,
        fundingId,
        reversesId: reserveEntryId,
        occurredAt: input.at,
        idempotencyKey: `release:${slice.id}`,
      });
    }
    const [updated] = await tx
      .update(cardFundings)
      .set({ status: input.status, failureReason: input.reason, updatedAt: new Date() })
      .where(eq(cardFundings.id, fundingId))
      .returning();
    return updated!;
  });
}

/* ---------- purchases ---------- */

export type RecordPurchase = {
  cardId: string;
  provider: string;
  providerRef: string;
  merchant: string;
  status: "pending" | "completed" | "declined";
  amountMinor: bigint;
  currency: string;
  usdMicro: bigint | null;
  exchangeRate?: string | null;
  conversionFeeMicro?: bigint | null;
  conversionSource?: string | null;
  evidence: EvidenceStatus;
  occurredAt: Date;
};

export async function recordPurchase(scope: Scope, input: RecordPurchase, outer?: Tx): Promise<{ purchase: Purchase; created: boolean }> {
  return withWalletLock(
    scope,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(cardPurchases)
        .where(
          and(
            eq(cardPurchases.environment, scope.environment),
            eq(cardPurchases.provider, input.provider),
            eq(cardPurchases.providerRef, input.providerRef),
          ),
        );
      if (existing) {
        if (existing.walletId !== scope.walletId) throw new AppError("conflict", "This purchase belongs to another wallet.");
        if (existing.status !== "pending" || input.status === "pending") return { purchase: existing, created: false };
      }

      // A pending or declined purchase is recorded, but uses no proceeds.
      const attribution: AttributionStatus = input.status === "pending" ? "pending" : "unattributed";
      const [purchase] = existing
        ? await tx
            .update(cardPurchases)
            .set({
              status: input.status,
              amountMinor: input.amountMinor,
              currency: input.currency,
              usdMicro: input.usdMicro,
              exchangeRate: input.exchangeRate,
              conversionFeeMicro: input.conversionFeeMicro,
              conversionSource: input.conversionSource,
              evidence: input.evidence,
              attribution,
            })
            .where(eq(cardPurchases.id, existing.id))
            .returning()
        : await tx.insert(cardPurchases).values({ ...scope, ...input, attribution }).returning();
      if (input.status !== "completed") return { purchase: purchase!, created: !existing };
      return { purchase: await attributePurchase(tx, scope, purchase!), created: !existing };
    },
    outer,
  );
}

/** Consumes card credit oldest first, following each slice back to the sale behind it. */
async function attributePurchase(tx: Tx, scope: Scope, purchase: Purchase): Promise<Purchase> {
  let attribution: AttributionStatus = "unable_to_verify";
  if (purchase.usdMicro !== null) {
    const lots = await tx
      .select({ slice: allocations })
      .from(allocations)
      .innerJoin(cardFundings, eq(cardFundings.id, allocations.fundingId))
      .where(
        and(
          inScope(allocations, scope),
          eq(allocations.kind, "principal"),
          gt(allocations.heldMicro, 0n),
          eq(cardFundings.cardId, purchase.cardId),
          eq(cardFundings.status, "confirmed"),
          lte(cardFundings.confirmedAt, purchase.occurredAt),
        ),
      )
      .orderBy(asc(cardFundings.confirmedAt), asc(cardFundings.seq), asc(allocations.position));

    let left = purchase.usdMicro;
    let attributed = 0n;
    for (const { slice } of lots) {
      if (left === 0n) break;
      const take = minBig(left, slice.heldMicro);
      left -= take;
      if (slice.saleProceedsId) attributed += take;
      await post(tx, scope, {
        type: "consume",
        amountMicro: take,
        saleProceedsId: slice.saleProceedsId,
        allocationId: slice.id,
        fundingId: slice.fundingId,
        purchaseId: purchase.id,
        occurredAt: purchase.occurredAt,
        idempotencyKey: `consume:${purchase.id}:${slice.id}`,
      });
    }
    attribution = attributed === 0n ? "unattributed" : attributed === purchase.usdMicro ? "attributed" : "partial";
  }
  const [updated] = await tx.update(cardPurchases).set({ attribution }).where(eq(cardPurchases.id, purchase.id)).returning();
  await tx.insert(moneyTrails).values({ ...scope, purchaseId: purchase.id });
  return updated!;
}

/* ---------- refunds and reversals ---------- */

/** What is left of each consumption after earlier restorations, in the order it was consumed. */
async function openConsumption(tx: Tx, scope: Scope, purchaseId: string) {
  const consumed = await tx
    .select()
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.walletId, scope.walletId), eq(ledgerEntries.purchaseId, purchaseId), eq(ledgerEntries.type, "consume")))
    .orderBy(asc(ledgerEntries.seq));
  const restored = await tx
    .select({ reversesId: ledgerEntries.reversesId, total: sql<string>`sum(${ledgerEntries.amountMicro})` })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.walletId, scope.walletId), eq(ledgerEntries.purchaseId, purchaseId), eq(ledgerEntries.type, "restore")))
    .groupBy(ledgerEntries.reversesId);
  const byId = new Map(restored.map((r) => [r.reversesId, BigInt(r.total)]));
  return consumed.map((entry) => ({ entry, left: entry.amountMicro - (byId.get(entry.id) ?? 0n) })).filter((c) => c.left > 0n);
}

/** Returns up to `amount` to the exact slices the purchase used, first consumed first restored. */
async function planRestore(tx: Tx, scope: Scope, purchaseId: string, amount: bigint) {
  const plan: { entry: typeof ledgerEntries.$inferSelect; take: bigint }[] = [];
  let left = amount;
  for (const c of await openConsumption(tx, scope, purchaseId)) {
    if (left === 0n) break;
    const take = minBig(left, c.left);
    left -= take;
    plan.push({ entry: c.entry, take });
  }
  return { plan, total: amount - left };
}

async function applyRestore(
  tx: Tx,
  scope: Scope,
  plan: Awaited<ReturnType<typeof planRestore>>["plan"],
  source: { refundId?: string; reversalId?: string; purchaseId: string; at: Date },
) {
  for (const { entry, take } of plan) {
    await post(tx, scope, {
      type: "restore",
      amountMicro: take,
      saleProceedsId: entry.saleProceedsId,
      allocationId: entry.allocationId,
      fundingId: entry.fundingId,
      purchaseId: source.purchaseId,
      refundId: source.refundId,
      reversalId: source.reversalId,
      reversesId: entry.id,
      occurredAt: source.at,
      idempotencyKey: `restore:${source.refundId ?? source.reversalId}:${entry.id}`,
    });
  }
}

async function refundablePurchase(tx: Tx, scope: Scope, purchaseId: string) {
  const [purchase] = await tx.select().from(cardPurchases).where(and(eq(cardPurchases.id, purchaseId), inScope(cardPurchases, scope)));
  if (!purchase) throw notFound("purchase");
  if (purchase.status !== "completed") throw new AppError("conflict", "Only a completed purchase can be refunded or reversed.");
  const earlier = await tx.select().from(refunds).where(eq(refunds.purchaseId, purchaseId));
  const [reversal] = await tx.select().from(reversals).where(eq(reversals.purchaseId, purchaseId));
  const anyUnknown = earlier.some((r) => r.usdMicro === null);
  return {
    purchase,
    reversed: !!reversal,
    minorLeft: purchase.amountMinor - sumBig(earlier.map((r) => r.amountMinor)),
    // Null when any part of the USD history is unknown.
    usdLeft: purchase.usdMicro === null || anyUnknown ? null : purchase.usdMicro - sumBig(earlier.map((r) => r.usdMicro!)),
  };
}

export type RecordRefund = {
  purchaseId: string;
  provider: string;
  providerRef: string;
  amountMinor: bigint;
  currency: string;
  usdMicro: bigint | null;
  evidence: EvidenceStatus;
  occurredAt: Date;
};

export async function recordRefund(scope: Scope, input: RecordRefund, outer?: Tx) {
  return withWalletLock(
    scope,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(refunds)
        .where(and(eq(refunds.environment, scope.environment), eq(refunds.provider, input.provider), eq(refunds.providerRef, input.providerRef)));
      if (existing) {
        if (existing.walletId !== scope.walletId || existing.purchaseId !== input.purchaseId) {
          throw new AppError("conflict", "This refund was already recorded for another purchase.");
        }
        return { refund: existing, created: false };
      }
      const { purchase, reversed, minorLeft, usdLeft } = await refundablePurchase(tx, scope, input.purchaseId);
      if (reversed) throw new AppError("conflict", "This purchase was reversed, so there is nothing left to refund.");
      if (input.currency !== purchase.currency) throw new AppError("validation", "The refund currency doesn't match the purchase.");
      if (input.amountMinor <= 0n) throw new AppError("validation", "Enter an amount greater than zero.");
      if (input.amountMinor > minorLeft || (input.usdMicro !== null && purchase.usdMicro !== null && input.usdMicro > (usdLeft ?? purchase.usdMicro))) {
        throw new AppError("validation", "The refund is more than what's left of the purchase.");
      }

      // Without a USD figure on both sides there is nothing reliable to restore.
      const { plan, total } =
        input.usdMicro === null || purchase.usdMicro === null
          ? { plan: [], total: 0n }
          : await planRestore(tx, scope, purchase.id, input.usdMicro);
      const [refund] = await tx.insert(refunds).values({ ...scope, ...input, restoredMicro: total }).returning();
      await applyRestore(tx, scope, plan, { refundId: refund!.id, purchaseId: purchase.id, at: input.occurredAt });
      return { refund: refund!, created: true };
    },
    outer,
  );
}

type ReversalSource = { provider: string; providerRef: string; reason: string; evidence: EvidenceStatus; occurredAt: Date };

async function existingReversal(tx: Tx, scope: Scope, input: ReversalSource, target: { purchaseId?: string; fundingId?: string }) {
  const [row] = await tx
    .select()
    .from(reversals)
    .where(and(eq(reversals.environment, scope.environment), eq(reversals.provider, input.provider), eq(reversals.providerRef, input.providerRef)));
  if (row && (row.walletId !== scope.walletId || row.purchaseId !== (target.purchaseId ?? null) || row.fundingId !== (target.fundingId ?? null))) {
    throw new AppError("conflict", "This reversal was already recorded for something else.");
  }
  return row;
}

/** The provider undid the whole purchase. Restores whatever refunds haven't already. */
export async function reversePurchase(scope: Scope, input: ReversalSource & { purchaseId: string }, outer?: Tx) {
  return withWalletLock(
    scope,
    async (tx) => {
      const existing = await existingReversal(tx, scope, input, { purchaseId: input.purchaseId });
      if (existing) return { reversal: existing, created: false };
      const { purchase, reversed, minorLeft, usdLeft } = await refundablePurchase(tx, scope, input.purchaseId);
      if (reversed) throw new AppError("conflict", "This purchase was already reversed.");
      if (minorLeft === 0n || usdLeft === 0n) throw new AppError("conflict", "This purchase was already refunded in full.");
      const { plan, total } = usdLeft === null ? { plan: [], total: 0n } : await planRestore(tx, scope, purchase.id, usdLeft);
      const [reversal] = await tx
        .insert(reversals)
        .values({ ...scope, ...input, amountMicro: usdLeft, restoredMicro: total })
        .returning();
      await applyRestore(tx, scope, plan, { reversalId: reversal!.id, purchaseId: purchase.id, at: input.occurredAt });
      return { reversal: reversal!, created: true };
    },
    outer,
  );
}

/**
 * The provider took back a card load and returned the USDC. Only credit that
 * hasn't been spent can come back, newest slices first. Fees stay spent.
 */
export async function reverseFunding(scope: Scope, input: ReversalSource & { fundingId: string; amountMicro: bigint }, outer?: Tx) {
  if (input.amountMicro <= 0n) throw new AppError("validation", "Enter an amount greater than zero.");
  return withWalletLock(
    scope,
    async (tx) => {
      const existing = await existingReversal(tx, scope, input, { fundingId: input.fundingId });
      if (existing) return { reversal: existing, created: false };
      const funding = await lockedFunding(tx, scope, input.fundingId);
      if (funding.status !== "confirmed") throw new AppError("conflict", "Only a confirmed funding can be reversed.");
      const slices = await tx
        .select({ slice: allocations, commitId: ledgerEntries.id })
        .from(allocations)
        .innerJoin(ledgerEntries, and(eq(ledgerEntries.allocationId, allocations.id), eq(ledgerEntries.type, "commit")))
        .where(and(eq(allocations.fundingId, funding.id), inScope(allocations, scope), gt(allocations.heldMicro, 0n)))
        .orderBy(desc(allocations.position));
      if (input.amountMicro > sumBig(slices.map((s) => s.slice.heldMicro))) {
        throw new AppError("conflict", "The reversal is more than the unspent part of this funding.");
      }
      const [reversal] = await tx
        .insert(reversals)
        .values({ ...scope, ...input, restoredMicro: input.amountMicro })
        .returning();
      let left = input.amountMicro;
      for (const { slice, commitId } of slices) {
        if (left === 0n) break;
        const take = minBig(left, slice.heldMicro);
        left -= take;
        await post(tx, scope, {
          type: "return",
          amountMicro: take,
          saleProceedsId: slice.saleProceedsId,
          allocationId: slice.id,
          fundingId: funding.id,
          reversalId: reversal!.id,
          reversesId: commitId,
          occurredAt: input.occurredAt,
          idempotencyKey: `return:${reversal!.id}:${slice.id}`,
        });
      }
      await tx
        .update(cardFundings)
        .set({ returnedMicro: sql`${cardFundings.returnedMicro} + ${input.amountMicro}`, updatedAt: new Date() })
        .where(eq(cardFundings.id, funding.id));
      return { reversal: reversal!, created: true };
    },
    outer,
  );
}

