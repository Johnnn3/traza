import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { AttributionStatus, BalanceCheckStatus, EvidenceStatus } from "@/lib/evidence";
import type { BalanceReason } from "@/lib/labels";
import { minBig, sumBig } from "@/lib/money";
import { db, schema } from "../db";
import { notFound } from "../errors";
import { ELIGIBLE_SALE_EVIDENCE } from "./engine";
import type { Scope } from "./ledger";

const {
  allocations,
  cardFundings,
  cardPurchases,
  ledgerEntries,
  moneyTrails,
  purchaseConversions,
  receipts,
  refunds,
  reversals,
  saleProceeds,
  saleVerifications,
  tokens,
  trades,
  walletMonitors,
} = schema;

const inScope = (t: { walletId: AnyPgColumn; environment: AnyPgColumn }, s: Scope) => and(eq(t.walletId, s.walletId), eq(t.environment, s.environment));
const total = (expr: ReturnType<typeof sql>) => sql<bigint>`coalesce(sum(${expr}), 0)`.mapWith(BigInt);
const count = () => sql<number>`count(*)`.mapWith(Number);

/** Every figure comes from this wallet's records in this environment. */
export async function getSummary(scope: Scope) {
  const verified = eq(saleProceeds.evidence, ELIGIBLE_SALE_EVIDENCE[scope.environment]);
  const [[sales], [fundings], [purchases], [refunded], [reversed], [trails], [receiptCount], [split]] = await Promise.all([
    db()
      .select({
        count: count(),
        net: total(sql`${saleProceeds.netUsdcMicro}`),
        /** Recorded as unused. Whether the wallet still holds it is a separate question, answered by `getWalletCheck`. */
        unused: total(sql`case when ${verified} then ${saleProceeds.availableMicro} end`),
        /** From sales TRAZA couldn't verify. Never attributed to anything. */
        unverified: total(sql`case when ${verified} then 0 else ${saleProceeds.availableMicro} end`),
        reserved: total(sql`${saleProceeds.reservedMicro}`),
        allocated: total(sql`${saleProceeds.allocatedMicro}`),
        consumed: total(sql`${saleProceeds.consumedMicro}`),
        fees: total(sql`${saleProceeds.feesMicro}`),
        redeployed: total(sql`${saleProceeds.redeployedMicro}`),
        withdrawn: total(sql`${saleProceeds.withdrawnMicro}`),
        setAside: total(sql`${saleProceeds.setAsideMicro}`),
        /** Reached the card provider but not the card. Not part of any balance the person can use. */
        unresolved: total(sql`${saleProceeds.unresolvedMicro}`),
      })
      .from(saleProceeds)
      .where(inScope(saleProceeds, scope)),
    db()
      .select({ count: count(), net: total(sql`${cardFundings.creditedMicro} - ${cardFundings.returnedMicro}`) })
      .from(cardFundings)
      .where(and(inScope(cardFundings, scope), eq(cardFundings.status, "confirmed"))),
    db()
      .select({ count: count(), usd: total(sql`${cardPurchases.usdMicro}`), withoutUsd: sql<number>`count(*) filter (where ${cardPurchases.usdMicro} is null)`.mapWith(Number) })
      .from(cardPurchases)
      .where(and(inScope(cardPurchases, scope), eq(cardPurchases.status, "completed"))),
    db().select({ usd: total(sql`${refunds.usdMicro}`) }).from(refunds).where(inScope(refunds, scope)),
    db()
      .select({ usd: total(sql`${reversals.amountMicro}`) })
      .from(reversals)
      .where(and(inScope(reversals, scope), sql`${reversals.purchaseId} is not null`)),
    db().select({ count: count() }).from(moneyTrails).where(inScope(moneyTrails, scope)),
    db().select({ count: count(), published: sql<number>`count(*) filter (where ${receipts.status} = 'published')`.mapWith(Number) }).from(receipts).where(inScope(receipts, scope)),
    db()
      .select({
        held: total(sql`case when ${allocations.kind} = 'principal' then ${allocations.heldMicro} end`),
        heldUnattributed: total(sql`case when ${allocations.kind} = 'principal' and ${allocations.saleProceedsId} is null then ${allocations.heldMicro} end`),
        /** Credit that purchases with no USD figure may already have used. */
        setAside: total(sql`${allocations.setAsideMicro}`),
        /** Everything the provider holds without having credited the card, fees and USDC with no recorded sale included. */
        unresolved: total(sql`${allocations.unresolvedMicro}`),
        spentUnattributed: total(sql`case when ${allocations.kind} = 'principal' and ${allocations.saleProceedsId} is null then ${allocations.consumedMicro} end`),
      })
      .from(allocations)
      .where(inScope(allocations, scope)),
  ]);
  return {
    sales: sales!,
    fundings: fundings!,
    purchases: { ...purchases!, returnedUsd: refunded!.usd + reversed!.usd },
    trails: trails!.count,
    receipts: receiptCount!,
    card: split!,
  };
}
export type Summary = Awaited<ReturnType<typeof getSummary>>;

export type WalletCheck = {
  status: BalanceCheckStatus;
  reason: BalanceReason | null;
  /** The last balance that could be read, and when it was true. */
  balanceMicro: bigint | null;
  asOf: Date | null;
  checkedAt: Date;
  /** Unused proceeds the wallet still held at that check. Null when the check didn't establish that. */
  confirmedMicro: bigint | null;
  /** Old enough that the page should ask for a new one. */
  stale: boolean;
};
const CHECK_GOES_STALE_AFTER_MS = 5 * 60_000;

/** The outcome of the latest balance check, for display. A card funding never relies on it: it runs a check of its own. */
export async function getWalletCheck(scope: Scope, unusedMicro: bigint): Promise<WalletCheck | null> {
  const [m] = await db().select().from(walletMonitors).where(inScope(walletMonitors, scope));
  if (!m) return null;
  return {
    status: m.status,
    reason: m.reason as BalanceReason | null,
    balanceMicro: m.balanceMicro,
    asOf: m.asOf,
    checkedAt: m.checkedAt,
    // Something may have been reserved or spent since the check.
    confirmedMicro: m.status === "reconciled" ? minBig(m.attributableMicro, unusedMicro) : null,
    stale: Date.now() - m.checkedAt.getTime() > CHECK_GOES_STALE_AFTER_MS,
  };
}

export type Activity = {
  id: string;
  kind: "sale" | "buy" | "funding" | "purchase" | "refund" | "reversal";
  title: string;
  /** Micro-USDC, or null when no reliable USD figure exists. */
  usdMicro: bigint | null;
  original: { minor: bigint; currency: string } | null;
  direction: "in" | "out" | "neutral";
  status: string;
  at: Date;
  evidence: EvidenceStatus;
  href: string;
};

export async function getActivity(scope: Scope, limit = 50): Promise<Activity[]> {
  const [t, f, p, r, v] = await Promise.all([
    db()
      .select({ trade: trades, symbol: tokens.symbol })
      .from(trades)
      .innerJoin(tokens, eq(tokens.id, trades.tokenId))
      .where(and(inScope(trades, scope), inArray(trades.status, ["signed", "submitted", "confirmed", "finalized", "failed"])))
      .orderBy(desc(trades.createdAt))
      .limit(limit),
    db().select().from(cardFundings).where(inScope(cardFundings, scope)).orderBy(desc(cardFundings.initiatedAt)).limit(limit),
    db().select().from(cardPurchases).where(inScope(cardPurchases, scope)).orderBy(desc(cardPurchases.occurredAt)).limit(limit),
    db()
      .select({ refund: refunds, merchant: cardPurchases.merchant })
      .from(refunds)
      .innerJoin(cardPurchases, eq(cardPurchases.id, refunds.purchaseId))
      .where(inScope(refunds, scope))
      .orderBy(desc(refunds.occurredAt))
      .limit(limit),
    db()
      .select({ reversal: reversals, merchant: cardPurchases.merchant })
      .from(reversals)
      .leftJoin(cardPurchases, eq(cardPurchases.id, reversals.purchaseId))
      .where(inScope(reversals, scope))
      .orderBy(desc(reversals.occurredAt))
      .limit(limit),
  ]);
  const rows: Activity[] = [
    ...t.map(({ trade, symbol }): Activity => ({
      id: trade.id,
      kind: trade.side === "sell" ? "sale" : "buy",
      title: trade.side === "sell" ? `${trade.status === "finalized" ? "Sold" : "Sell"} ${symbol}` : `${trade.status === "finalized" ? "Bought" : "Buy"} ${symbol}`,
      usdMicro: trade.actualUsdcMicro ?? trade.quotedUsdcMicro,
      original: null,
      direction: trade.status === "failed" ? "neutral" : trade.side === "sell" ? "in" : "out",
      status: trade.status,
      at: trade.finalizedAt ?? trade.submittedAt ?? trade.createdAt,
      evidence: trade.evidence,
      href: `/trade/${trade.id}`,
    })),
    ...f.map((x): Activity => ({
      id: x.id,
      kind: "funding",
      title: x.status === "confirmed" ? "Added funds to card" : "Add funds to card",
      usdMicro: x.creditedMicro ?? x.requestedMicro,
      original: null,
      direction: "neutral",
      status: x.status,
      at: x.confirmedAt ?? x.initiatedAt,
      evidence: x.evidence,
      href: `/card/fundings/${x.id}`,
    })),
    ...p.map((x): Activity => ({
      id: x.id,
      kind: "purchase",
      title: x.merchant,
      usdMicro: x.usdMicro,
      original: { minor: x.amountMinor, currency: x.currency },
      direction: x.status === "declined" ? "neutral" : "out",
      status: x.status,
      at: x.occurredAt,
      evidence: x.evidence,
      href: `/card/purchases/${x.id}`,
    })),
    ...r.map(({ refund, merchant }): Activity => ({
      id: refund.id,
      kind: "refund",
      title: `Refund from ${merchant}`,
      usdMicro: refund.usdMicro,
      original: { minor: refund.amountMinor, currency: refund.currency },
      direction: "in",
      status: "completed",
      at: refund.occurredAt,
      evidence: refund.evidence,
      href: `/card/purchases/${refund.purchaseId}`,
    })),
    ...v.map(({ reversal, merchant }): Activity => ({
      id: reversal.id,
      kind: "reversal",
      title: merchant ? `Reversed: ${merchant}` : "Card funding reversed",
      usdMicro: reversal.amountMicro,
      original: null,
      direction: merchant ? "in" : "neutral",
      status: "completed",
      at: reversal.occurredAt,
      evidence: reversal.evidence,
      href: reversal.purchaseId ? `/card/purchases/${reversal.purchaseId}` : `/card/fundings/${reversal.fundingId}`,
    })),
  ];
  return rows.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
}

/* ---------- trails ---------- */

export type TrailLink = { saleId: string | null; fundingId: string; consumedMicro: bigint; restoredMicro: bigint };
export type Trail = {
  id: string;
  purchase: typeof cardPurchases.$inferSelect;
  attribution: AttributionStatus;
  /** Gross amounts at purchase time. */
  attributedMicro: bigint;
  /** Attributed amount after refunds and reversals. */
  netAttributedMicro: bigint;
  /** USD part of the purchase with no recorded sale behind it, or null when USD is unknown. */
  unattributedMicro: bigint | null;
  /** Card credit kept out of use because this purchase has no USD figure. */
  setAsideMicro: bigint;
  /** Set when the USD figure arrived after the purchase was recorded. */
  pricedLater: typeof purchaseConversions.$inferSelect | null;
  returnedUsdMicro: bigint;
  links: TrailLink[];
  sales: (typeof saleProceeds.$inferSelect)[];
  fundings: (typeof cardFundings.$inferSelect)[];
  refunds: (typeof refunds.$inferSelect)[];
  reversals: (typeof reversals.$inferSelect)[];
  receipt: { id: string; status: "draft" | "published" | "unpublished" } | null;
};

async function assemble(scope: Scope, rows: { trail: typeof moneyTrails.$inferSelect; purchase: typeof cardPurchases.$inferSelect }[]): Promise<Trail[]> {
  if (!rows.length) return [];
  const purchaseIds = rows.map((r) => r.purchase.id);
  const [allEntries, conversions, refundRows, reversalRows, receiptRows] = await Promise.all([
    db().select().from(ledgerEntries).where(and(inScope(ledgerEntries, scope), inArray(ledgerEntries.purchaseId, purchaseIds))).orderBy(asc(ledgerEntries.seq)),
    db().select().from(purchaseConversions).where(and(inScope(purchaseConversions, scope), inArray(purchaseConversions.purchaseId, purchaseIds))),
    db().select().from(refunds).where(and(inScope(refunds, scope), inArray(refunds.purchaseId, purchaseIds))).orderBy(asc(refunds.occurredAt)),
    db().select().from(reversals).where(and(inScope(reversals, scope), inArray(reversals.purchaseId, purchaseIds))),
    db()
      .select({ id: receipts.id, status: receipts.status, trailId: receipts.trailId })
      .from(receipts)
      .where(and(inScope(receipts, scope), inArray(receipts.trailId, rows.map((r) => r.trail.id))))
      .orderBy(asc(receipts.createdAt)),
  ]);
  const entries = allEntries.filter((e) => e.type === "consume" || e.type === "restore");
  const saleIds = [...new Set(entries.flatMap((e) => e.saleProceedsId ?? []))];
  const fundingIds = [...new Set(entries.flatMap((e) => e.fundingId ?? []))];
  const [saleRows, fundingRows] = await Promise.all([
    saleIds.length ? db().select().from(saleProceeds).where(and(inScope(saleProceeds, scope), inArray(saleProceeds.id, saleIds))).orderBy(asc(saleProceeds.soldAt), asc(saleProceeds.seq)) : [],
    fundingIds.length ? db().select().from(cardFundings).where(and(inScope(cardFundings, scope), inArray(cardFundings.id, fundingIds))).orderBy(asc(cardFundings.confirmedAt)) : [],
  ]);

  return rows.map(({ trail, purchase }) => {
    const mine = entries.filter((e) => e.purchaseId === purchase.id);
    const links = new Map<string, TrailLink>();
    for (const e of mine) {
      const key = `${e.saleProceedsId}:${e.fundingId}`;
      const link = links.get(key) ?? { saleId: e.saleProceedsId, fundingId: e.fundingId!, consumedMicro: 0n, restoredMicro: 0n };
      if (e.type === "consume") link.consumedMicro += e.amountMicro;
      else link.restoredMicro += e.amountMicro;
      links.set(key, link);
    }
    const list = [...links.values()];
    const backed = list.filter((l) => l.saleId);
    const attributedMicro = sumBig(backed.map((l) => l.consumedMicro));
    const myRefunds = refundRows.filter((r) => r.purchaseId === purchase.id);
    const myReversals = reversalRows.filter((r) => r.purchaseId === purchase.id);
    return {
      id: trail.id,
      purchase,
      attribution: purchase.attribution,
      attributedMicro,
      netAttributedMicro: attributedMicro - sumBig(backed.map((l) => l.restoredMicro)),
      unattributedMicro: purchase.usdMicro === null ? null : purchase.usdMicro - attributedMicro,
      setAsideMicro: sumBig(allEntries.filter((e) => e.purchaseId === purchase.id).map((e) => (e.type === "set_aside" ? e.amountMicro : e.type === "put_back" ? -e.amountMicro : 0n))),
      pricedLater: conversions.find((c) => c.purchaseId === purchase.id) ?? null,
      returnedUsdMicro: sumBig([...myRefunds.map((r) => r.usdMicro ?? 0n), ...myReversals.map((r) => r.amountMicro ?? 0n)]),
      links: list,
      sales: saleRows.filter((s) => backed.some((l) => l.saleId === s.id)),
      fundings: fundingRows.filter((f) => list.some((l) => l.fundingId === f.id)),
      refunds: myRefunds,
      reversals: myReversals,
      receipt: receiptRows.filter((r) => r.trailId === trail.id).at(-1) ?? null,
    };
  });
}

const trailRows = () => db().select({ trail: moneyTrails, purchase: cardPurchases }).from(moneyTrails).innerJoin(cardPurchases, eq(cardPurchases.id, moneyTrails.purchaseId));

export const listTrails = async (scope: Scope, limit = 50) =>
  assemble(scope, await trailRows().where(inScope(moneyTrails, scope)).orderBy(desc(cardPurchases.occurredAt)).limit(limit));

export async function getTrail(scope: Scope, id: string): Promise<Trail> {
  const [trail] = await assemble(scope, await trailRows().where(and(inScope(moneyTrails, scope), eq(moneyTrails.id, id))));
  if (!trail) throw notFound("Money Trail");
  return trail;
}

export async function findTrailByPurchase(scope: Scope, purchaseId: string): Promise<Trail | undefined> {
  return (await assemble(scope, await trailRows().where(and(inScope(moneyTrails, scope), eq(moneyTrails.purchaseId, purchaseId)))))[0];
}

/* ---------- lots, ledger and single records ---------- */

export const listSaleLots = (scope: Scope) =>
  db().select().from(saleProceeds).where(inScope(saleProceeds, scope)).orderBy(asc(saleProceeds.soldAt), asc(saleProceeds.seq));

export const listLedger = (scope: Scope, limit = 200) =>
  db()
    .select({ entry: ledgerEntries, symbol: saleProceeds.tokenSymbol, merchant: cardPurchases.merchant })
    .from(ledgerEntries)
    .leftJoin(saleProceeds, eq(saleProceeds.id, ledgerEntries.saleProceedsId))
    .leftJoin(cardPurchases, eq(cardPurchases.id, ledgerEntries.purchaseId))
    .where(inScope(ledgerEntries, scope))
    .orderBy(desc(ledgerEntries.seq))
    .limit(limit);

export async function getTrade(scope: Scope, id: string) {
  const [row] = await db()
    .select({ trade: trades, token: tokens, sale: saleProceeds })
    .from(trades)
    .innerJoin(tokens, eq(tokens.id, trades.tokenId))
    .leftJoin(saleProceeds, eq(saleProceeds.tradeId, trades.id))
    .where(and(inScope(trades, scope), eq(trades.id, id)));
  if (!row) throw notFound("trade");
  // Only live sales are looked up on Solana. The latest look is the one that counts.
  const [verification] = await db()
    .select()
    .from(saleVerifications)
    .where(and(inScope(saleVerifications, scope), eq(saleVerifications.tradeId, id)))
    .orderBy(desc(saleVerifications.seq))
    .limit(1);
  return { ...row, verification: verification ?? null };
}

export async function getFunding(scope: Scope, id: string) {
  const [funding] = await db().select().from(cardFundings).where(and(inScope(cardFundings, scope), eq(cardFundings.id, id)));
  if (!funding) throw notFound("card funding");
  const [slices, undone] = await Promise.all([
    db()
      .select({ slice: allocations, sale: saleProceeds })
      .from(allocations)
      .leftJoin(saleProceeds, eq(saleProceeds.id, allocations.saleProceedsId))
      .where(and(inScope(allocations, scope), eq(allocations.fundingId, id)))
      .orderBy(asc(allocations.position)),
    db().select().from(reversals).where(and(inScope(reversals, scope), eq(reversals.fundingId, id))).orderBy(asc(reversals.occurredAt)),
  ]);
  return { funding, slices, reversals: undone };
}

export async function getPurchase(scope: Scope, id: string) {
  const [purchase] = await db().select().from(cardPurchases).where(and(inScope(cardPurchases, scope), eq(cardPurchases.id, id)));
  if (!purchase) throw notFound("purchase");
  return purchase;
}

export const listFundings = (scope: Scope, limit = 50) =>
  db().select().from(cardFundings).where(inScope(cardFundings, scope)).orderBy(desc(cardFundings.initiatedAt)).limit(limit);
