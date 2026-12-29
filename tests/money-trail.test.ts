import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb, db, schema } from "@/server/db";
import {
  closeFunding,
  confirmFunding,
  markFundingInFlight,
  recordPurchase,
  recordRefund,
  recordSaleProceeds,
  redeployProceeds,
  reverseFunding,
  reversePurchase,
} from "@/server/money-trail/engine";
import { reconcile } from "@/server/money-trail/ledger";
import { begin, bucket, buy, dbError, fund, lot, makeTrade, makeWallet, refundInput, sell, slices, t, usd, type TestWallet } from "./helpers/factory";

afterAll(closeDb);

let w: TestWallet;
beforeEach(async () => {
  w = await makeWallet();
  return async () => expect(await reconcile(w.scope)).toEqual([]);
});

const reversal = (over: object = {}) => ({ provider: "test", providerRef: randomUUID(), reason: "void", evidence: "sample" as const, occurredAt: t(50), ...over });

describe("sale proceeds", () => {
  it("records actual net USDC, not the quote", async () => {
    const sale = await sell(w, usd(100), t(0));
    expect(sale.netUsdcMicro).toBe(usd(100));
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(100) }));
  });
  it.each(["quoted", "signed", "submitted", "confirmed", "failed"] as const)("refuses a %s trade", async (status) => {
    const trade = await makeTrade(w, usd(100), t(0), { status });
    await expect(recordSaleProceeds(w.scope, trade.id)).rejects.toThrow(/finalized/);
  });
  it("records a trade once", async () => {
    const trade = await makeTrade(w, usd(100), t(0));
    const [a, b] = await Promise.all([recordSaleProceeds(w.scope, trade.id), recordSaleProceeds(w.scope, trade.id)]);
    expect(a.id).toBe(b.id);
  });
  it("moves proceeds spent on tokens out of reach", async () => {
    const sale = await sell(w, usd(100), t(0));
    const trade = await makeTrade(w, usd(30), t(1), { side: "buy" });
    await redeployProceeds(w.scope, { tradeId: trade.id, usdcMicro: usd(30), at: t(1) });
    await redeployProceeds(w.scope, { tradeId: trade.id, usdcMicro: usd(30), at: t(1) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(70), redeployed: usd(30) }));
  });
});

describe("FIFO allocation and reservations", () => {
  it("uses the earliest sale first, regardless of insertion order", async () => {
    const later = await sell(w, usd(50), t(2));
    const earlier = await sell(w, usd(30), t(1));
    const { funding } = await begin(w, usd(60), t(5));
    expect((await slices(funding.id)).map((s) => [s.saleProceedsId, s.amountMicro])).toEqual([[earlier.id, usd(30)], [later.id, usd(30)]]);
    expect(await lot(earlier.id)).toEqual(bucket({ reserved: usd(30) }));
    expect(await lot(later.id)).toEqual(bucket({ reserved: usd(30), available: usd(20) }));
  });
  it("marks a shortfall as unattributed instead of inventing a source", async () => {
    const sale = await sell(w, usd(40), t(0));
    const { funding } = await begin(w, usd(100), t(1));
    expect((await slices(funding.id)).map((s) => [s.saleProceedsId, s.amountMicro])).toEqual([[sale.id, usd(40)], [null, usd(60)]]);
  });
  it("covers the card credit before the fee", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(1), { fee: usd(2) });
    expect((await slices(funding.id)).map((s) => [s.kind, s.saleProceedsId === null])).toEqual([["principal", false], ["fee", true]]);
  });
  it("ignores sales at or after the funding time", async () => {
    await sell(w, usd(100), t(5));
    await sell(w, usd(100), t(6));
    const { funding } = await begin(w, usd(10), t(5));
    expect((await slices(funding.id)).map((s) => s.saleProceedsId)).toEqual([null]);
  });
  it("keeps wallets separate", async () => {
    const other = await makeWallet();
    const sale = await sell(other, usd(100), t(0));
    const { funding } = await begin(w, usd(10), t(5));
    expect((await slices(funding.id))[0]!.saleProceedsId).toBeNull();
    expect((await lot(sale.id)).available).toBe(usd(100));
    await expect(confirmFunding(other.scope, funding.id, { creditedMicro: 1n, feeMicro: 0n, evidence: "sample", confirmedAt: t(6) })).rejects.toThrow(/couldn't find/);
  });
  it("ignores live proceeds that weren't verified on Solana", async () => {
    const live = await makeWallet("live");
    await sell(live, usd(100), t(0), { evidence: "unable_to_verify" });
    const verified = await sell(live, usd(5), t(1));
    const { funding } = await begin(live, usd(10), t(5));
    expect((await slices(funding.id)).map((s) => s.saleProceedsId)).toEqual([verified.id, null]);
  });
  it("returns the same funding for a repeated request", async () => {
    const sale = await sell(w, usd(100), t(0));
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3].map(() => begin(w, usd(40), t(1), { key })));
    expect(new Set(results.map((r) => r.funding.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect((await lot(sale.id)).reserved).toBe(usd(40));
    await expect(begin(w, usd(41), t(1), { key })).rejects.toThrow(/already used/);
  });
  it("never allocates the same proceeds twice under concurrency", async () => {
    const sale = await sell(w, usd(100), t(0));
    const results = await Promise.all(Array.from({ length: 8 }, () => begin(w, usd(30), t(1))));
    const backed = (await Promise.all(results.map((r) => slices(r.funding.id)))).flat().filter((s) => s.saleProceedsId);
    expect(backed.reduce((n, s) => n + s.amountMicro, 0n)).toBe(usd(100));
    expect(await lot(sale.id)).toEqual(bucket({ reserved: usd(100) }));
  });
});

describe("funding outcomes", () => {
  it("releases on definitive failure, once", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(60), t(1), { fee: usd(1) });
    const fail = () => closeFunding(w.scope, funding.id, { status: "failed", reason: "Declined", at: t(2) });
    await Promise.all([fail(), fail()]);
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(100) }));
    await expect(confirmFunding(w.scope, funding.id, { creditedMicro: usd(60), feeMicro: 0n, evidence: "sample", confirmedAt: t(3) })).rejects.toThrow(/closed/);
  });
  it("keeps the reservation while the outcome is unknown, then settles", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(60), t(1));
    await markFundingInFlight(w.scope, funding.id, { status: "unknown" });
    expect((await lot(sale.id)).reserved).toBe(usd(60));
    await expect(closeFunding(w.scope, funding.id, { status: "cancelled", reason: "x", at: t(2) })).rejects.toThrow(/already sent/);
    await confirmFunding(w.scope, funding.id, { creditedMicro: usd(60), feeMicro: 0n, evidence: "sample", confirmedAt: t(3) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(40), allocated: usd(60) }));
  });
  it("settles to the confirmed amounts, not the estimate", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(60), t(1), { fee: usd(2) });
    await confirmFunding(w.scope, funding.id, { creditedMicro: usd(59), feeMicro: usd(3), evidence: "sample", confirmedAt: t(2) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(39), allocated: usd(59), fees: usd(2) }));
    expect((await slices(funding.id)).at(-1)).toMatchObject({ kind: "fee", saleProceedsId: null, amountMicro: usd(1) });
  });
});

describe("purchases", () => {
  it("consumes the oldest card credit first and links back to each sale", async () => {
    const a = await sell(w, usd(30), t(0));
    const b = await sell(w, usd(50), t(1));
    await fund(w, usd(60), t(5));
    const p = await buy(w, usd(45), t(6));
    expect(p.attribution).toBe("attributed");
    expect(await lot(a.id)).toEqual(bucket({ consumed: usd(30) }));
    expect(await lot(b.id)).toEqual(bucket({ consumed: usd(15), allocated: usd(15), available: usd(20) }));
  });
  it("never consumes more than the card credit", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(20), t(1));
    expect((await buy(w, usd(50), t(2))).attribution).toBe("partial");
    expect(await lot(sale.id)).toEqual(bucket({ consumed: usd(20), available: usd(80) }));
    expect((await buy(w, usd(5), t(3))).attribution).toBe("unattributed");
  });
  it("doesn't use credit confirmed after the purchase", async () => {
    await sell(w, usd(100), t(0));
    await fund(w, usd(20), t(5));
    expect((await buy(w, usd(10), t(4))).attribution).toBe("unattributed");
  });
  it("uses no proceeds when the USD equivalent is missing", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(50), t(1));
    const p = await buy(w, null, t(2), { currency: "NGN", amountMinor: 1_500_000n });
    expect(p).toMatchObject({ attribution: "unable_to_verify", usdMicro: null, currency: "NGN" });
    expect((await lot(sale.id)).consumed).toBe(0n);
  });
  it("records a duplicate event once", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(50), t(1));
    const providerRef = randomUUID();
    const [a, b] = await Promise.all([buy(w, usd(10), t(2), { providerRef }), buy(w, usd(10), t(2), { providerRef })]);
    expect(a.id).toBe(b.id);
    expect((await lot(sale.id)).consumed).toBe(usd(10));
  });
  it("waits for a pending purchase to settle, and ignores a declined one", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(50), t(1));
    const providerRef = randomUUID();
    expect((await buy(w, usd(10), t(2), { providerRef, status: "pending" })).attribution).toBe("pending");
    await buy(w, usd(10), t(2), { status: "declined" });
    expect((await lot(sale.id)).consumed).toBe(0n);
    await buy(w, usd(12), t(2), { providerRef });
    expect((await lot(sale.id)).consumed).toBe(usd(12));
  });
  it("serialises concurrent purchases against the same credit", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(50), t(1));
    await Promise.all(Array.from({ length: 6 }, () => buy(w, usd(15), t(2))));
    expect((await lot(sale.id)).consumed).toBe(usd(50));
  });
});

describe("refunds", () => {
  const twoLots = async () => {
    const a = await sell(w, usd(30), t(0));
    const b = await sell(w, usd(50), t(1));
    await fund(w, usd(60), t(5));
    return { a, b, p: await buy(w, usd(45), t(6)) };
  };
  it("restores a partial refund in consumption order", async () => {
    const { a, b, p } = await twoLots();
    await recordRefund(w.scope, refundInput(p.id, usd(20), t(7)));
    expect(await lot(a.id)).toEqual(bucket({ consumed: usd(10), allocated: usd(20) }));
    expect((await lot(b.id)).consumed).toBe(usd(15));
    await recordRefund(w.scope, refundInput(p.id, usd(15), t(8)));
    expect((await lot(a.id)).consumed).toBe(0n);
    expect((await lot(b.id)).consumed).toBe(usd(10));
  });
  it("restores a full refund to the original sales, never to a newer one", async () => {
    const { a, b, p } = await twoLots();
    const newer = await sell(w, usd(500), t(6));
    const { refund } = await recordRefund(w.scope, refundInput(p.id, usd(45), t(7)));
    expect(refund.restoredMicro).toBe(usd(45));
    expect(await lot(a.id)).toEqual(bucket({ allocated: usd(30) }));
    expect(await lot(b.id)).toEqual(bucket({ allocated: usd(30), available: usd(20) }));
    expect(await lot(newer.id)).toEqual(bucket({ available: usd(500) }));
  });
  it("keeps the original entry and links the reversal to it", async () => {
    const { p } = await twoLots();
    await recordRefund(w.scope, refundInput(p.id, usd(20), t(7)));
    const entries = await db().select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.purchaseId, p.id)).orderBy(schema.ledgerEntries.seq);
    expect(entries.map((e) => [e.type, e.amountMicro])).toEqual([["consume", usd(30)], ["consume", usd(15)], ["restore", usd(20)]]);
    expect(entries[2]!.reversesId).toBe(entries[0]!.id);
  });
  it("processes a duplicate refund once", async () => {
    const { a, p } = await twoLots();
    const input = refundInput(p.id, usd(20), t(7), randomUUID());
    const results = await Promise.all([recordRefund(w.scope, input), recordRefund(w.scope, input)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect((await lot(a.id)).consumed).toBe(usd(10));
  });
  it("refuses to refund more than the purchase, including concurrently", async () => {
    const { p } = await twoLots();
    await expect(recordRefund(w.scope, refundInput(p.id, usd(46), t(7)))).rejects.toThrow(/more than/);
    const results = await Promise.allSettled([1, 2, 3].map(() => recordRefund(w.scope, refundInput(p.id, usd(20), t(7)))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  });
  it("restores only what was consumed when a purchase was partly matched", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(20), t(1));
    const p = await buy(w, usd(50), t(2));
    const { refund } = await recordRefund(w.scope, refundInput(p.id, usd(50), t(3)));
    expect(refund.restoredMicro).toBe(usd(20));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(20), available: usd(80) }));
  });
  it("restores nothing when the refund has no USD equivalent", async () => {
    const { a, p } = await twoLots();
    const { refund } = await recordRefund(w.scope, { ...refundInput(p.id, usd(10), t(7)), usdMicro: null });
    expect(refund.restoredMicro).toBe(0n);
    expect((await lot(a.id)).consumed).toBe(usd(30));
  });
});

describe("reversals", () => {
  it("reverses what refunds left, once", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(50), t(1));
    const p = await buy(w, usd(40), t(2));
    await recordRefund(w.scope, refundInput(p.id, usd(10), t(3)));
    const input = { ...reversal(), purchaseId: p.id };
    const first = await reversePurchase(w.scope, input);
    expect(first.reversal.restoredMicro).toBe(usd(30));
    expect((await reversePurchase(w.scope, input)).created).toBe(false);
    await expect(reversePurchase(w.scope, { ...reversal(), purchaseId: p.id })).rejects.toThrow(/already reversed/);
    await expect(recordRefund(w.scope, refundInput(p.id, usd(1), t(9)))).rejects.toThrow(/reversed/);
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(50), available: usd(50) }));
  });
  it("returns only unspent credit when a funding is reversed", async () => {
    const sale = await sell(w, usd(100), t(0));
    const f = await fund(w, usd(50), t(1), usd(1));
    await buy(w, usd(20), t(2));
    await expect(reverseFunding(w.scope, { ...reversal(), fundingId: f.id, amountMicro: usd(31) })).rejects.toThrow(/unspent/);
    const input = { ...reversal(), fundingId: f.id, amountMicro: usd(30) };
    await reverseFunding(w.scope, input);
    expect((await reverseFunding(w.scope, input)).created).toBe(false);
    expect(await lot(sale.id)).toEqual(bucket({ consumed: usd(20), fees: usd(1), available: usd(79) }));
  });
});

describe("database guarantees", () => {
  it("refuses to change or delete ledger entries", async () => {
    const sale = await sell(w, usd(10), t(0));
    const mine = eq(schema.ledgerEntries.saleProceedsId, sale.id);
    expect(await dbError(db().update(schema.ledgerEntries).set({ amountMicro: 1n }).where(mine))).toMatch(/append-only/);
    expect(await dbError(db().delete(schema.ledgerEntries).where(mine))).toMatch(/append-only/);
  });
  it("refuses a reversal larger than its original even if the engine is bypassed", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(10), t(1));
    const [entry] = await db()
      .select()
      .from(schema.ledgerEntries)
      .where(and(eq(schema.ledgerEntries.fundingId, funding.id), eq(schema.ledgerEntries.type, "reserve")));
    const { id, ...rest } = entry!;
    const forged = { ...rest, seq: undefined, type: "release" as const, amountMicro: usd(11), reversesId: id, idempotencyKey: randomUUID() };
    expect(await dbError(db().insert(schema.ledgerEntries).values(forged))).toMatch(/exceeds/);
  });
  it("refuses buckets that don't add up", async () => {
    const sale = await sell(w, usd(10), t(0));
    expect(await dbError(db().update(schema.saleProceeds).set({ availableMicro: usd(11) }).where(eq(schema.saleProceeds.id, sale.id)))).toMatch(/buckets_balance/);
  });
  it("refuses links across environments and wallets", async () => {
    const live = await makeWallet("live", w.userId);
    const sale = await sell(live, usd(100), t(0));
    const { funding } = await begin(w, usd(10), t(1));
    const row = { fundingId: funding.id, saleProceedsId: sale.id, kind: "principal" as const, position: 9, amountMicro: 1n, reservedMicro: 1n, heldMicro: 0n, consumedMicro: 0n, releasedMicro: 0n };
    expect(await dbError(db().insert(schema.allocations).values({ ...w.scope, ...row }))).toMatch(/foreign key/);
    expect(await dbError(db().insert(schema.allocations).values({ ...live.scope, ...row }))).toMatch(/foreign key/);
  });
  it("refuses sample evidence on live rows and live evidence on demo rows", async () => {
    const live = await makeWallet("live");
    expect(await dbError(makeTrade(live, usd(1), t(0), { evidence: "sample" }))).toMatch(/evidence_environment/);
    expect(await dbError(makeTrade(w, usd(1), t(0), { evidence: "verified_solana" }))).toMatch(/evidence_environment/);
  });
  it("won't run the engine for a wallet under another environment", async () => {
    await expect(recordPurchase({ ...w.scope, environment: "live" }, {} as never)).rejects.toThrow(/in this environment/);
  });
});
