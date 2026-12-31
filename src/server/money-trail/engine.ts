import { and, asc, desc, eq, gt, lt, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Environment, EvidenceStatus } from "@/lib/evidence";
import { minBig, sumBig } from "@/lib/money";
import { AppError, notFound } from "../errors";
import { schema, type Tx } from "../db";
import { post, withWalletLock, type Scope } from "./ledger";
import { applyRestore, FUNDING_OPEN, planRestore, purchaseById, putBack, settleCard } from "./settle";

const { allocations, cardFundings, cardPurchases, ledgerEntries, moneyTrails, purchaseConversions, refunds, reversals, saleProceeds, tokens, trades } = schema;

export type Funding = typeof cardFundings.$inferSelect;
export type Purchase = typeof cardPurchases.$inferSelect;

/** The only evidence that makes a sale's proceeds usable, per environment. */
export const ELIGIBLE_SALE_EVIDENCE: Record<Environment, EvidenceStatus> = {
  live: "verified_solana",
  sandbox: "sandbox_test",
  demo: "sample",
};

/**
 * What a provider's confirmation of a card load proves. The provider moves this
 * money itself, so its word confirms the load, while a purchase it only reports.
 */
export const CONFIRMED_FUNDING_EVIDENCE: Record<Environment, EvidenceStatus> = {
  live: "confirmed_vibed",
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

/** Lots with verified proceeds left, earliest sale first. `sold` limits them by when the sale happened. */
export const eligibleSales = (tx: Tx, scope: Scope, sold?: SQL) =>
  tx
    .select()
    .from(saleProceeds)
    .where(
      and(
        inScope(saleProceeds, scope),
        eq(saleProceeds.evidence, ELIGIBLE_SALE_EVIDENCE[scope.environment]),
        sold,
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
      for (const sale of await eligibleSales(tx, scope, lt(saleProceeds.soldAt, input.at))) {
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

/**
 * A balance check found that these proceeds have left the wallet. New entries
 * record it; the original ones stay as they are. Must run under the wallet's
 * lock, which every caller already holds for the check itself.
 */
export async function withdrawProceeds(
  tx: Tx,
  scope: Scope,
  takes: { saleProceedsId: string; amountMicro: bigint }[],
  input: { balanceCheckId: string; at: Date; key: string },
) {
  for (const take of takes) {
    await post(tx, scope, { ...take, type: "withdraw", balanceCheckId: input.balanceCheckId, occurredAt: input.at, idempotencyKey: `withdraw:${input.key}:${take.saleProceedsId}` });
  }
}

/* ---------- funding ---------- */

export type BeginFunding = {
  cardId: string;
  idempotencyKey: string;
  requestedMicro: bigint;
  estimatedFeeMicro: bigint;
  /** The part of the fee that is the price of a new card. */
  issueFeeMicro?: bigint | null;
  /** Set when the person still has to pay the provider themselves. */
  payment?: { ref: string; expiresAt: Date };
  provider: string;
  initiatedAt: Date;
  /**
   * The most that may be attributed to sales, from a check of the wallet's real
   * balance. Deliberately required: recorded proceeds alone don't prove the
   * money is still there.
   */
  attributableMicro: bigint;
  balanceCheckId: string | null;
};

/** Creates the funding and reserves proceeds for it, before any money moves. */
export async function beginFunding(
  scope: Scope,
  { attributableMicro, payment, ...input }: BeginFunding,
  outer?: Tx,
): Promise<{ funding: Funding; created: boolean; attributedMicro: bigint }> {
  if (input.requestedMicro <= 0n || input.estimatedFeeMicro < 0n) throw new AppError("validation", "Enter an amount greater than zero.");
  return withWalletLock(
    scope,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(cardFundings)
        .where(and(inScope(cardFundings, scope), eq(cardFundings.idempotencyKey, input.idempotencyKey)));
      if (existing) {
        if (existing.requestedMicro !== input.requestedMicro || existing.cardId !== input.cardId) {
          throw new AppError("conflict", "This request was already used for a different funding.");
        }
        return { funding: existing, created: false, attributedMicro: 0n };
      }

      const state = payment ? { status: "awaiting_payment" as const, providerRef: payment.ref, paymentExpiresAt: payment.expiresAt } : { status: "reserved" as const };
      const [funding] = await tx.insert(cardFundings).values({ ...scope, ...input, ...state }).returning();
      let allowed = attributableMicro;
      const pool = (await eligibleSales(tx, scope, lt(saleProceeds.soldAt, input.initiatedAt))).map((s) => {
        const left = minBig(s.availableMicro, allowed);
        allowed -= left;
        return { id: s.id, left };
      });

      // The card credit is covered before the fee, so a shortfall falls on the fee first.
      let position = 0;
      let attributedMicro = 0n;
      for (const [kind, target] of [["principal", input.requestedMicro], ["fee", input.estimatedFeeMicro]] as const) {
        let left = target;
        for (const lot of pool) {
          if (left === 0n) break;
          const take = minBig(left, lot.left);
          if (take === 0n) continue;
          lot.left -= take;
          left -= take;
          attributedMicro += take;
          await reserveSlice(tx, scope, { fundingId: funding!.id, saleProceedsId: lot.id, kind, position: position++, amountMicro: take, at: input.initiatedAt });
        }
        if (left > 0n) {
          await reserveSlice(tx, scope, { fundingId: funding!.id, saleProceedsId: null, kind, position: position++, amountMicro: left, at: input.initiatedAt });
        }
      }
      return { funding: funding!, created: true, attributedMicro };
    },
    outer,
  );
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

/** The provider hasn't given a final answer, so the reservation stays. */
export const isOpen = (f: Pick<Funding, "status">) => (FUNDING_OPEN as readonly string[]).includes(f.status);

async function lockedFunding(tx: Tx, scope: Scope, fundingId: string) {
  const [funding] = await tx.select().from(cardFundings).where(and(eq(cardFundings.id, fundingId), inScope(cardFundings, scope)));
  if (!funding) throw notFound("card funding");
  return funding;
}

/** A funding's slices in order, each with the entry that reserved it and the one that stranded it, if any. */
const slicesOf = (tx: Tx, scope: Scope, fundingId: string) => {
  const strand = alias(ledgerEntries, "strand");
  return tx
    .select({ slice: allocations, reserveEntryId: ledgerEntries.id, strandEntryId: strand.id })
    .from(allocations)
    .innerJoin(ledgerEntries, and(eq(ledgerEntries.allocationId, allocations.id), eq(ledgerEntries.type, "reserve")))
    .leftJoin(strand, and(eq(strand.allocationId, allocations.id), eq(strand.type, "strand")))
    .where(and(eq(allocations.fundingId, fundingId), inScope(allocations, scope)))
    .orderBy(asc(allocations.position));
};

/**
 * The provider accepted the request or the payment, or we can't tell whether
 * it did. Reservations stay in place either way.
 */
export async function markFundingInFlight(scope: Scope, fundingId: string, input: { status: "processing" | "unknown"; providerRef?: string }, outer?: Tx) {
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (!isOpen(funding)) return funding;
    // Several checks can report "unknown". Only a known reference ever replaces a missing one.
    if (input.providerRef && funding.providerRef && input.providerRef !== funding.providerRef) {
      throw new AppError("conflict", "The provider gave a second reference for the same funding.");
    }
    const [updated] = await tx
      .update(cardFundings)
      .set({ status: input.status, providerRef: funding.providerRef ?? input.providerRef, updatedAt: new Date() })
      .where(eq(cardFundings.id, fundingId))
      .returning();
    return updated!;
  }, outer);
}

/**
 * Settles against the amounts the provider confirmed, which can differ from the
 * estimate. Also resolves a funding the provider had been holding: only what it
 * now says reached the card leaves the unresolved bucket, and the rest stays.
 */
export async function confirmFunding(
  scope: Scope,
  fundingId: string,
  input: { creditedMicro: bigint; feeMicro: bigint; evidence: EvidenceStatus; confirmedAt: Date },
  outer?: Tx,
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
      for (const { slice, reserveEntryId, strandEntryId } of slices.filter((s) => s.slice.kind === kind)) {
        const base = { saleProceedsId: slice.saleProceedsId, allocationId: slice.id, fundingId, occurredAt: input.confirmedAt };
        // An unresolved slice has nothing reserved, so nothing of it can end up being released below.
        const resolved = minBig(left, slice.unresolvedMicro);
        if (resolved > 0n) await post(tx, scope, { ...base, type: "unstrand", amountMicro: resolved, reversesId: strandEntryId, idempotencyKey: `unstrand:${slice.id}` });
        const reserved = slice.reservedMicro + resolved;
        const keep = minBig(left, reserved);
        left -= keep;
        if (keep > 0n) await post(tx, scope, { ...base, type, amountMicro: keep, idempotencyKey: `${type}:${slice.id}` });
        const excess = reserved - keep;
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
    // Purchases may have been reported before this confirmation.
    await settleCard(tx, scope, funding.cardId, { since: input.confirmedAt, trigger: "funding_confirmed" });
    return updated!;
  }, outer);
}

/**
 * The provider has the money, but the card wasn't credited: the load failed
 * after it was paid, or too little arrived. What the provider received leaves
 * every usable balance, card credit before the fee and earliest sale first.
 * Whatever it didn't receive never left the wallet, so that part is released.
 *
 * Nothing says yet that a provider returns this money, so it never becomes
 * available again. If the card is credited after all, `confirmFunding` moves it
 * there.
 */
export async function strandFunding(
  scope: Scope,
  fundingId: string,
  input: { /** Null when the provider doesn't say. Then all of it counts as received. */ receivedMicro: bigint | null; reason: string; at: Date },
  outer?: Tx,
) {
  if (input.receivedMicro !== null && input.receivedMicro <= 0n) throw new AppError("validation", "The amount the provider received must be greater than zero.");
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (funding.status === "unresolved") {
      if (funding.receivedMicro === input.receivedMicro) return funding;
      throw new AppError("conflict", "The provider now reports a different amount for money it already holds.");
    }
    if (!isOpen(funding)) throw new AppError("conflict", `This funding was already ${funding.status}, so its money can't be recorded as held by the provider.`);
    const slices = await slicesOf(tx, scope, fundingId);
    let left = input.receivedMicro ?? sumBig(slices.map((s) => s.slice.reservedMicro));
    // By position, which puts the card credit before the fee and the earliest sale first.
    for (const { slice, reserveEntryId } of slices) {
      const base = { saleProceedsId: slice.saleProceedsId, allocationId: slice.id, fundingId, occurredAt: input.at };
      const received = minBig(left, slice.reservedMicro);
      left -= received;
      if (received > 0n) await post(tx, scope, { ...base, type: "strand", amountMicro: received, idempotencyKey: `strand:${slice.id}` });
      const unsent = slice.reservedMicro - received;
      if (unsent > 0n) await post(tx, scope, { ...base, type: "release", amountMicro: unsent, reversesId: reserveEntryId, idempotencyKey: `release:${slice.id}` });
    }
    if (left > 0n) {
      // The provider received more than we reserved. Don't guess which sale paid for it.
      const slice = await reserveSlice(tx, scope, { fundingId, saleProceedsId: null, kind: "principal", position: slices.length, amountMicro: left, at: input.at });
      await post(tx, scope, { type: "strand", amountMicro: left, allocationId: slice.id, fundingId, occurredAt: input.at, idempotencyKey: `strand:${slice.id}` });
    }
    const [updated] = await tx
      .update(cardFundings)
      .set({ status: "unresolved", receivedMicro: input.receivedMicro, unresolvedAt: input.at, failureReason: input.reason, updatedAt: new Date() })
      .where(eq(cardFundings.id, fundingId))
      .returning();
    // The card didn't get this credit, so purchases that were waiting to find out stop waiting.
    await settleCard(tx, scope, funding.cardId, { since: null, trigger: "funding_unresolved" });
    return updated!;
  }, outer);
}

/** Releases every reservation. Call only when the provider's answer is definitive and it never received the money. */
export async function closeFunding(scope: Scope, fundingId: string, input: { status: "failed" | "cancelled"; reason: string; at: Date }, outer?: Tx) {
  return withWalletLock(scope, async (tx) => {
    const funding = await lockedFunding(tx, scope, fundingId);
    if (funding.status === "failed" || funding.status === "cancelled") return funding;
    if (funding.status === "confirmed") throw new AppError("conflict", "This funding is confirmed. Undo it with a reversal instead.");
    if (funding.status === "unresolved") throw new AppError("conflict", "The provider has this money, so it can't be released.");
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
    // Nothing reached the card, but purchases may have been waiting to find that out.
    await settleCard(tx, scope, funding.cardId, { since: null, trigger: "funding_closed" });
    return updated!;
  }, outer);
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
  /** The provider message this came from. Kept with a USD figure that arrives late. */
  eventId?: string;
};

export type PurchaseResult = {
  purchase: Purchase;
  created: boolean;
  /** Set when the report contradicts what is on record. Nothing was changed. */
  conflict?: string;
};

export async function recordPurchase(scope: Scope, { eventId, ...input }: RecordPurchase, outer?: Tx): Promise<PurchaseResult> {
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
        if (existing.status !== "pending") return repeatedReport(tx, scope, existing, { ...input, eventId: eventId ?? input.providerRef });
        if (input.status === "pending") return { purchase: existing, created: false };
      }

      // A pending or declined purchase is recorded, but uses no proceeds.
      const attribution = input.status === "declined" ? ("unattributed" as const) : ("pending" as const);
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
      await tx.insert(moneyTrails).values({ ...scope, purchaseId: purchase!.id });
      await settleCard(tx, scope, purchase!.cardId, { since: purchase!.occurredAt, trigger: "purchase_recorded", recorded: purchase!.id });
      return { purchase: await purchaseById(tx, purchase!.id), created: !existing };
    },
    outer,
  );
}

/**
 * Another report about a purchase that already has an outcome. A repeat changes
 * nothing, a first USD figure prices the purchase, and anything that disagrees
 * with the record is refused rather than applied over it.
 */
async function repeatedReport(tx: Tx, scope: Scope, existing: Purchase, input: RecordPurchase & { eventId: string }): Promise<PurchaseResult> {
  const unchanged = { purchase: existing, created: false };
  if (input.status === "pending") return unchanged; // An older report that arrived late.
  if (input.status !== existing.status) return { ...unchanged, conflict: `reported as ${input.status} after it was ${existing.status}` };
  if (input.amountMinor !== existing.amountMinor || input.currency !== existing.currency) return { ...unchanged, conflict: "reported again with a different amount" };
  if (existing.status === "declined" || input.usdMicro === null) return unchanged;
  return pricePurchase(scope, { ...input, purchaseId: existing.id, usdMicro: input.usdMicro }, tx);
}

export type PricePurchase = Pick<RecordPurchase, "provider" | "exchangeRate" | "conversionFeeMicro" | "conversionSource" | "evidence" | "occurredAt"> & {
  purchaseId: string;
  usdMicro: bigint;
  eventId: string;
};

/**
 * Applies a USD figure the provider supplied after an unpriced purchase
 * completed. The credit set aside for it goes back, as of the purchase's own
 * time, and is matched again now that the cost is known. A figure can be
 * supplied once; it is never replaced and never worked out here.
 */
export async function pricePurchase(scope: Scope, input: PricePurchase, outer?: Tx): Promise<PurchaseResult> {
  if (input.usdMicro <= 0n) throw new AppError("validation", "The USD figure must be greater than zero.");
  return withWalletLock(
    scope,
    async (tx) => {
      const [purchase] = await tx.select().from(cardPurchases).where(and(eq(cardPurchases.id, input.purchaseId), inScope(cardPurchases, scope)));
      if (!purchase) throw notFound("purchase");
      const unchanged = { purchase, created: false };
      if (purchase.status === "pending") throw new AppError("conflict", "This purchase hasn't settled yet, so its USD figure can't be applied.");
      if (purchase.status === "declined") return { ...unchanged, conflict: "given a USD figure after it was declined" };
      if (purchase.usdMicro !== null) return purchase.usdMicro === input.usdMicro ? unchanged : { ...unchanged, conflict: "reported again with a different USD figure" };

      const price = { usdMicro: input.usdMicro, exchangeRate: input.exchangeRate ?? null, conversionFeeMicro: input.conversionFeeMicro ?? null };
      await tx.insert(purchaseConversions).values({
        ...scope,
        ...price,
        purchaseId: purchase.id,
        provider: input.provider,
        providerRef: input.eventId,
        source: input.conversionSource ?? null,
        evidence: input.evidence,
        occurredAt: input.occurredAt,
      });
      await tx.update(cardPurchases).set({ ...price, conversionSource: input.conversionSource ?? null }).where(eq(cardPurchases.id, purchase.id));
      // Purchases from as far back as the released credit may have a claim on it.
      const creditFrom = await putBack(tx, scope, { purchaseId: purchase.id }, { at: purchase.occurredAt, key: "priced" });
      const since = creditFrom && creditFrom < purchase.occurredAt ? creditFrom : purchase.occurredAt;
      await settleCard(tx, scope, purchase.cardId, { since, trigger: "purchase_priced", recorded: purchase.id });
      return { purchase: await purchaseById(tx, purchase.id), created: false };
    },
    outer,
  );
}

/* ---------- refunds and reversals ---------- */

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
      // Purchases made after the refund may already be on record.
      if (total > 0n) await settleCard(tx, scope, purchase.cardId, { since: input.occurredAt, trigger: "refund_recorded" });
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
      // An unpriced purchase that never happened needs none of the credit set aside for it.
      const released = purchase.usdMicro === null && (await putBack(tx, scope, { purchaseId: purchase.id }, { at: input.occurredAt, key: reversal!.id, reversalId: reversal!.id }));
      if (total > 0n || released) await settleCard(tx, scope, purchase.cardId, { since: input.occurredAt, trigger: "purchase_reversed" });
      return { reversal: reversal!, created: true };
    },
    outer,
  );
}

/**
 * The provider took back a card load and returned the USDC. Only credit that
 * hasn't been spent can come back, newest slices first. Fees stay spent. When
 * the amount reaches into credit set aside for an unpriced purchase, that part
 * evidently wasn't used by it.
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
        .where(and(eq(allocations.fundingId, funding.id), inScope(allocations, scope), or(gt(allocations.heldMicro, 0n), gt(allocations.setAsideMicro, 0n))))
        .orderBy(desc(allocations.position));
      if (input.amountMicro > sumBig(slices.map((s) => s.slice.heldMicro + s.slice.setAsideMicro))) {
        throw new AppError("conflict", "The reversal is more than the unspent part of this funding.");
      }
      const [reversal] = await tx
        .insert(reversals)
        .values({ ...scope, ...input, restoredMicro: input.amountMicro })
        .returning();
      let left = input.amountMicro;
      const takes = slices.map(({ slice, commitId }) => {
        const held = minBig(left, slice.heldMicro);
        left -= held;
        return { slice, commitId, held, aside: 0n };
      });
      for (const t of takes) {
        t.aside = minBig(left, t.slice.setAsideMicro);
        left -= t.aside;
      }
      for (const { slice, commitId, held, aside } of takes) {
        const take = held + aside;
        if (take === 0n) continue;
        if (aside > 0n) await putBack(tx, scope, { allocationId: slice.id }, { at: input.occurredAt, key: reversal!.id, reversalId: reversal!.id, amount: aside });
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

