import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, db, schema } from "@/server/db";
import { closeFunding, confirmFunding, pricePurchase, recordPurchase, recordRefund, reverseFunding, reversePurchase, type RecordPurchase } from "@/server/money-trail/engine";
import { heldChange, reconcile } from "@/server/money-trail/ledger";
import { findTrailByPurchase, getSummary } from "@/server/money-trail/queries";
import { ingestPaymentEvent, type PaymentEvent } from "@/server/payments/events";
import { begin, bucket, buy, dbError, fund, lot, makeWallet, refundInput, sell, slices, t, usd, type TestWallet } from "./helpers/factory";

type Started = { micro: bigint; at: Date; id: string };

afterAll(closeDb);

let w: TestWallet;
beforeEach(async () => {
  w = await makeWallet();
  return async () => expect(await reconcile(w.scope)).toEqual([]);
});

const confirm = (id: string, micro: bigint, at: Date, feeMicro = 0n) => confirmFunding(w.scope, id, { creditedMicro: micro, feeMicro, evidence: "sample", confirmedAt: at });
const purchase = async (id: string) => (await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.id, id)))[0]!;
const entries = () => db().select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.walletId, w.scope.walletId)).orderBy(asc(schema.ledgerEntries.seq));
const settlements = async (id: string) =>
  (await db().select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, id)))
    .filter((a) => a.action === "purchase.attribution_settled")
    .map((a) => a.detail as { trigger: string; from: string | null; to: string });
/** What a purchase used, as [funding, amount] in the order it was matched. */
const used = async (id: string) => (await findTrailByPurchase(w.scope, id))!.links.map((l) => [l.fundingId, l.consumedMicro - l.restoredMicro]);

describe("a purchase reported before the card funding behind it is confirmed", () => {
  it("is recorded as pending, claims nothing, and is attributed when the confirmation arrives", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(10));
    const p = await buy(w, usd(30), t(20));
    expect(p).toMatchObject({ status: "completed", attribution: "pending", evidence: "sample" });
    expect(await findTrailByPurchase(w.scope, p.id)).toMatchObject({ attributedMicro: 0n, links: [] });
    const before = await entries();

    await confirm(funding.id, usd(100), t(15));
    expect(await purchase(p.id)).toEqual({ ...p, attribution: "attributed" });
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(70), consumed: usd(30) }));
    const after = await entries();
    expect(after.slice(0, before.length)).toEqual(before);
    // The spend carries the purchase's own time, not the time it was worked out.
    expect(after.find((e) => e.type === "consume")).toMatchObject({ purchaseId: p.id, occurredAt: t(20), amountMicro: usd(30) });
    expect(await settlements(p.id)).toMatchObject([
      { trigger: "purchase_recorded", from: null, to: "pending" },
      { trigger: "funding_confirmed", from: "pending", to: "attributed" },
    ]);
  });
  it("ends up unattributed when that funding fails", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(10));
    const p = await buy(w, usd(30), t(20));
    await closeFunding(w.scope, funding.id, { status: "failed", reason: "Declined", at: t(25) });
    expect((await purchase(p.id)).attribution).toBe("unattributed");
    expect(await settlements(p.id)).toMatchObject([{ to: "pending" }, { trigger: "funding_closed", to: "unattributed" }]);
  });
  it("isn't given credit that reached the card after it", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(10));
    const p = await buy(w, usd(30), t(20));
    await confirm(funding.id, usd(100), t(21));
    expect((await purchase(p.id)).attribution).toBe("unattributed");
    expect((await slices(funding.id))[0]!.heldMicro).toBe(usd(100));
  });
  it("uses older credit straight away and waits only for the rest", async () => {
    await sell(w, usd(200), t(0));
    const first = await fund(w, usd(20), t(5));
    const { funding: second } = await begin(w, usd(100), t(10));
    const p = await buy(w, usd(50), t(20));
    expect(p.attribution).toBe("pending");
    expect(await used(p.id)).toEqual([[first.id, usd(20)]]);
    await confirm(second.id, usd(100), t(12));
    expect((await purchase(p.id)).attribution).toBe("attributed");
    expect(await used(p.id)).toEqual([[first.id, usd(20)], [second.id, usd(30)]]);
  });
  it("gives the same result whichever order several confirmations arrive in", async () => {
    const results: unknown[] = [];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const x = await makeWallet();
      await sell(x, usd(300), t(0));
      const started: Started[] = [];
      for (const [i, micro] of [usd(20), usd(30), usd(100)].entries()) started.push({ micro, at: t(20 + i), id: (await begin(x, micro, t(10 + i))).funding.id });
      const bought = [await buy(x, usd(45), t(40)), await buy(x, usd(25), t(41))];
      expect(bought.map((p) => p.attribution)).toEqual(["pending", "pending"]);
      for (const i of order) await confirmFunding(x.scope, started[i]!.id, { creditedMicro: started[i]!.micro, feeMicro: 0n, evidence: "sample", confirmedAt: started[i]!.at });
      const links = [];
      for (const p of bought) links.push((await findTrailByPurchase(x.scope, p.id))!.links.map((l) => [started.findIndex((s) => s.id === l.fundingId), l.consumedMicro]));
      results.push(links);
      expect(await reconcile(x.scope)).toEqual([]);
    }
    expect(results[0]).toEqual([[[0, usd(20)], [1, usd(25)]], [[1, usd(5)], [2, usd(20)]]]);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });
  it("doesn't use anything twice when confirmations are repeated or arrive together", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(10));
    const bought = await Promise.all([1, 2, 3].map((i) => buy(w, usd(40), t(20 + i))));
    await Promise.all([1, 2, 3, 4].map(() => confirm(funding.id, usd(100), t(15))));
    const trails = await Promise.all(bought.map((p) => findTrailByPurchase(w.scope, p.id)));
    expect(trails.reduce((n, x) => n + x!.attributedMicro, 0n)).toBe(usd(100));
    expect(trails.map((x) => x!.attribution).sort()).toEqual(["attributed", "attributed", "partial"]);
    const count = (await entries()).length;
    await confirm(funding.id, usd(100), t(15));
    expect(await entries()).toHaveLength(count);
  });
  it("gives a refund back to credit that was matched after the refund was reported", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(100), t(10));
    const p = await buy(w, usd(60), t(20));
    const { refund } = await recordRefund(w.scope, refundInput(p.id, usd(25), t(30)));
    expect(refund.restoredMicro).toBe(0n);
    await confirm(funding.id, usd(100), t(12));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(65), consumed: usd(35) }));
    expect((await entries()).find((e) => e.type === "restore")).toMatchObject({ refundId: refund.id, amountMicro: usd(25), occurredAt: t(30) });
  });
  it("doesn't let an old purchase that is reported late take credit a newer one already used", async () => {
    await sell(w, usd(100), t(0));
    const funding = await fund(w, usd(50), t(5));
    const newer = await buy(w, usd(40), t(30));
    const older = await buy(w, usd(20), t(20));
    expect(await used(newer.id)).toEqual([[funding.id, usd(40)]]);
    expect(await used(older.id)).toEqual([[funding.id, usd(10)]]);
    expect(older.attribution).toBe("partial");
  });
});

describe("a purchase without a USD figure", () => {
  const foreign = (at: Date, over: Partial<RecordPurchase> = {}) => buy(w, null, at, { currency: "NGN", amountMinor: 1_850_000n, ...over });
  const price = (purchaseId: string, usdMicro: bigint, over: Partial<Parameters<typeof pricePurchase>[1]> = {}) =>
    pricePurchase(w.scope, { purchaseId, usdMicro, provider: "test", eventId: randomUUID(), exchangeRate: "0.0006", conversionSource: "Test rate", evidence: "sample", occurredAt: t(60), ...over });

  it("sets aside the credit it may have used, and says that it can't be attributed", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    expect(p).toMatchObject({ attribution: "unable_to_verify", usdMicro: null, exchangeRate: null });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), setAside: usd(80) }));
    expect(await findTrailByPurchase(w.scope, p.id)).toMatchObject({ attributedMicro: 0n, unattributedMicro: null, setAsideMicro: usd(80), pricedLater: null });
    expect((await getSummary(w.scope)).card).toMatchObject({ held: 0n, setAside: usd(80) });
    // A US dollar purchase whose provider left the figure out is treated the same way.
    expect((await buy(w, null, t(11), { amountMinor: 500n })).attribution).toBe("unable_to_verify");
  });
  it("leaves a later top-up out of it, and never attributes that to the older purchase", async () => {
    await sell(w, usd(200), t(0));
    await fund(w, usd(80), t(5));
    const old = await foreign(t(10));
    const topUp = await fund(w, usd(50), t(20));
    const next = await buy(w, usd(30), t(30));
    // The next purchase uses only the top-up: the first $80 may be gone.
    expect(await used(next.id)).toEqual([[topUp.id, usd(30)]]);
    expect((await purchase(old.id)).attribution).toBe("unable_to_verify");
    const more = await buy(w, usd(30), t(31));
    expect(more.attribution).toBe("partial");

    // Priced later at more than the card held then: the shortfall isn't taken from the top-up.
    const { purchase: priced } = await price(old.id, usd(90));
    expect(priced).toMatchObject({ attribution: "partial", usdMicro: usd(90) });
    expect((await used(old.id)).map(([, amount]) => amount)).toEqual([usd(80)]);
  });
  it("is attributed once a USD figure arrives, and the unused credit becomes usable again", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    const waiting = await buy(w, usd(20), t(30));
    expect(waiting.attribution).toBe("unattributed");
    const before = await entries();

    const { purchase: priced } = await price(p.id, 11_100_000n, { conversionFeeMicro: 100_000n });
    expect(priced).toMatchObject({ attribution: "attributed", usdMicro: 11_100_000n, exchangeRate: "0.0006", conversionSource: "Test rate" });
    // The later purchase could always have used the rest, so now it does.
    expect((await purchase(waiting.id)).attribution).toBe("attributed");
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), allocated: usd(80) - 31_100_000n, consumed: 31_100_000n }));
    expect(await findTrailByPurchase(w.scope, p.id)).toMatchObject({ setAsideMicro: 0n, attributedMicro: 11_100_000n, pricedLater: { usdMicro: 11_100_000n, source: "Test rate" } });
    const after = await entries();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => [e.type, e.amountMicro, e.occurredAt])).toEqual([
      ["put_back", usd(80), t(10)],
      ["consume", 11_100_000n, t(10)],
      ["consume", usd(20), t(30)],
    ]);
    expect(await settlements(p.id)).toMatchObject([{ to: "unable_to_verify" }, { trigger: "purchase_priced", to: "attributed" }]);
  });
  it("accepts one figure only, and the database keeps it", async () => {
    await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    await price(p.id, usd(11));
    const count = (await entries()).length;
    expect(await price(p.id, usd(11))).not.toHaveProperty("conflict");
    expect((await price(p.id, usd(12))).conflict).toMatch(/different USD figure/);
    await expect(price(p.id, 0n)).rejects.toThrow(/greater than zero/);
    expect(await entries()).toHaveLength(count);
    expect((await purchase(p.id)).usdMicro).toBe(usd(11));
    const { purchaseConversions, cardPurchases } = schema;
    expect(await db().select().from(purchaseConversions).where(eq(purchaseConversions.purchaseId, p.id))).toHaveLength(1);
    expect(await dbError(db().update(cardPurchases).set({ usdMicro: usd(12) }).where(eq(cardPurchases.id, p.id)))).toMatch(/./);
    expect(await dbError(db().delete(purchaseConversions).where(eq(purchaseConversions.purchaseId, p.id)))).toMatch(/./);
  });
  it("applies a figure once when several copies of it arrive together", async () => {
    await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    const eventId = randomUUID();
    await Promise.all([1, 2, 3].map(() => price(p.id, usd(11), { eventId })));
    expect((await entries()).filter((e) => e.type === "consume")).toHaveLength(1);
  });
  it("gives a refund with no USD figure nothing to restore, and never estimates one", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    const blank = { ...refundInput(p.id, usd(1), t(12)), currency: "NGN", amountMinor: 400_000n, usdMicro: null };
    expect((await recordRefund(w.scope, blank)).refund).toMatchObject({ usdMicro: null, restoredMicro: 0n });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), setAside: usd(80) }));
    // Pricing the purchase says nothing about what the refund was worth.
    await price(p.id, usd(11));
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), allocated: usd(69), consumed: usd(11) }));
    // A priced purchase with a refund that isn't: the same.
    const q = await buy(w, usd(20), t(20));
    await recordRefund(w.scope, { ...refundInput(q.id, usd(5), t(21)), usdMicro: null });
    expect((await lot(sale.id)).consumed).toBe(usd(31));
  });
  it("applies a refund that came with a USD figure once the purchase has one too", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    await recordRefund(w.scope, { ...refundInput(p.id, usd(4), t(12)), currency: "NGN", amountMinor: 600_000n });
    expect((await lot(sale.id)).setAside).toBe(usd(80));
    await price(p.id, usd(11));
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), allocated: usd(73), consumed: usd(7) }));
  });
  it("releases the credit when the purchase is reversed", async () => {
    const sale = await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    const p = await foreign(t(10));
    const undo = { purchaseId: p.id, provider: "test", providerRef: randomUUID(), reason: "Voided", evidence: "sample" as const, occurredAt: t(15) };
    await reversePurchase(w.scope, undo);
    await reversePurchase(w.scope, undo);
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), allocated: usd(80) }));
    expect((await buy(w, usd(80), t(20))).attribution).toBe("attributed");
  });
  it("lets returned card credit come out of what was set aside", async () => {
    const sale = await sell(w, usd(100), t(0));
    const funding = await fund(w, usd(80), t(5));
    await foreign(t(10));
    await reverseFunding(w.scope, { fundingId: funding.id, amountMicro: usd(70), provider: "test", providerRef: randomUUID(), reason: "Returned", evidence: "sample", occurredAt: t(12) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(90), setAside: usd(10) }));
  });
  it("waits for a funding in progress once its price is known", async () => {
    await sell(w, usd(200), t(0));
    const { funding } = await begin(w, usd(100), t(5));
    const p = await foreign(t(10));
    expect((await price(p.id, usd(11))).purchase.attribution).toBe("pending");
    await confirm(funding.id, usd(100), t(8));
    expect((await purchase(p.id)).attribution).toBe("attributed");
  });
});

describe("repeated and contradictory purchase reports", () => {
  const event = async (over: object = {}, purchaseOver: object = {}): Promise<PaymentEvent> => {
    const [card] = await db().select().from(schema.cards).where(eq(schema.cards.id, w.cardId));
    return {
      eventId: randomUUID(),
      provider: "test",
      environment: "demo",
      cardRef: card!.providerRef,
      occurredAt: t(10).toISOString(),
      type: "purchase.completed",
      purchase: { ref: "shop-1", merchant: "Shop", amountMinor: "1850000", currency: "NGN", usdMicro: null, ...purchaseOver },
      ...over,
    } as PaymentEvent;
  };
  beforeEach(async () => {
    await sell(w, usd(100), t(0));
    await fund(w, usd(80), t(5));
    await db().update(schema.cards).set({ providerRef: `card-${w.cardId}` }).where(eq(schema.cards.id, w.cardId));
  });
  const quiet = async <T>(fn: () => Promise<T>) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      return { result: await fn(), lines: log.mock.calls.map(([l]) => String(l)) };
    } finally {
      log.mockRestore();
    }
  };
  /** Each test uses its own purchase reference: they are unique per provider and environment. */
  const shop = () => ({ ref: `shop-${randomUUID()}` });

  it("ignores the same event and the same purchase under a new event id", async () => {
    const s = shop();
    const first = await event({}, s);
    const { entityId } = await ingestPaymentEvent(first);
    const count = (await entries()).length;
    expect(await ingestPaymentEvent(first)).toMatchObject({ duplicate: true });
    expect(await ingestPaymentEvent(await event({}, s))).toEqual({ duplicate: false, entityId, ignored: undefined });
    expect(await entries()).toHaveLength(count);
  });
  it("prices the purchase when a repeat brings the figure, or when a price event does", async () => {
    const s = shop();
    const { entityId } = await ingestPaymentEvent(await event({}, s));
    await ingestPaymentEvent(await event({}, { ...s, usdMicro: "11100000", exchangeRate: "0.0006" }));
    expect(await purchase(entityId!)).toMatchObject({ usdMicro: 11_100_000n, attribution: "attributed" });

    const other = shop();
    const { entityId: second } = await ingestPaymentEvent(await event({}, other));
    const late: PaymentEvent & { purchase?: unknown } = await event({ type: "purchase.priced", price: { purchaseRef: other.ref, usdMicro: "5000000" } });
    delete late.purchase;
    await ingestPaymentEvent(late);
    expect(await purchase(second!)).toMatchObject({ usdMicro: 5_000_000n, attribution: "attributed" });
  });
  it.each([
    ["another amount", { amountMinor: "999" }, {}, /different amount/],
    ["another currency", { currency: "GHS" }, {}, /different amount/],
    ["another outcome", {}, { type: "purchase.declined" }, /declined after it was completed/],
    ["another USD figure", { usdMicro: "9000000" }, {}, /different USD figure/],
  ])("keeps %s on record without applying it, and tells an operator", async (_, purchaseOver, over, reason) => {
    const s = { ...shop(), usdMicro: "11100000" };
    const { entityId } = await ingestPaymentEvent(await event({}, s));
    const [before, count] = [await purchase(entityId!), (await entries()).length];
    const contradiction = await event(over, { ...s, ...purchaseOver });
    const { result, lines } = await quiet(() => ingestPaymentEvent(contradiction));
    expect(result.ignored).toMatch(reason);
    expect(await purchase(entityId!)).toEqual(before);
    expect(await entries()).toHaveLength(count);
    const [row] = await db().select().from(schema.providerEvents).where(eq(schema.providerEvents.eventId, contradiction.eventId));
    expect(row).toMatchObject({ status: "ignored", ignoredReason: expect.stringMatching(reason) });
    expect(lines.filter((l) => l.includes("event_ignored"))).toHaveLength(1);
    expect(lines.join()).not.toContain("Shop");
  });
});

describe("card funding results that arrive as events", () => {
  const event = async (type: string, funding: object, eventId: string = randomUUID()) => {
    const [card] = await db().select().from(schema.cards).where(eq(schema.cards.id, w.cardId));
    return { eventId, provider: "test", environment: "demo", cardRef: card!.providerRef, occurredAt: t(12).toISOString(), type, funding } as PaymentEvent;
  };
  it("confirm a funding whose reference was lost, and settle the purchases waiting for it", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(50), t(10), { fee: usd(1) });
    const p = await buy(w, usd(20), t(15));
    const confirmed = await event("funding.confirmed", { fundingRef: "load-9", fundingId: funding.id, creditedMicro: `${usd(50)}`, feeMicro: `${usd(1)}` });
    await expect(ingestPaymentEvent(await event("funding.confirmed", { fundingRef: "load-9", creditedMicro: "1", feeMicro: "0" }))).rejects.toThrow(/couldn't find/);
    const results = await Promise.all([ingestPaymentEvent(confirmed), ingestPaymentEvent(confirmed)]);
    expect(results.map((r) => r.duplicate).sort()).toEqual([false, true]);
    const [row] = await db().select().from(schema.cardFundings).where(eq(schema.cardFundings.id, funding.id));
    expect(row).toMatchObject({ status: "confirmed", providerRef: "load-9", evidence: "sample", confirmedAt: t(12) });
    expect((await purchase(p.id)).attribution).toBe("attributed");
  });
  it("don't undo a confirmed funding, or change its amounts", async () => {
    await sell(w, usd(100), t(0));
    const { funding } = await begin(w, usd(50), t(10));
    const target = { fundingRef: `load-${randomUUID()}`, fundingId: funding.id };
    await ingestPaymentEvent(await event("funding.confirmed", { ...target, creditedMicro: `${usd(50)}`, feeMicro: "0" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ingestPaymentEvent(await event("funding.failed", { ...target, reason: "Declined" }))).ignored).toMatch(/failed after it was confirmed/);
    expect((await ingestPaymentEvent(await event("funding.confirmed", { ...target, creditedMicro: `${usd(49)}`, feeMicro: "0" }))).ignored).toMatch(/different amounts/);
    log.mockRestore();
    expect((await slices(funding.id))[0]!.heldMicro).toBe(usd(50));
  });
});

/* ---------- the same rules over random histories ---------- */

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

describe("random histories", () => {
  const shuffled = <T>(items: T[], rnd: () => number) => items.map((v) => [rnd(), v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

  /** Whatever the order of reports, no slice may ever have held less than nothing at any moment. */
  async function assertSound(x: TestWallet) {
    expect(await reconcile(x.scope)).toEqual([]);
    const all = await db().select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.walletId, x.scope.walletId));
    for (const id of new Set(all.flatMap((e) => e.allocationId ?? []))) {
      let held = 0n;
      const changes = all.filter((e) => e.allocationId === id).map((e) => ({ at: e.occurredAt.getTime(), delta: heldChange(e.type) * e.amountMicro }));
      for (const at of [...new Set(changes.map((c) => c.at))].sort((a, b) => a - b)) {
        held += changes.filter((c) => c.at === at).reduce((n, c) => n + c.delta, 0n);
        expect(held).toBeGreaterThanOrEqual(0n);
      }
    }
    const bought = await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.walletId, x.scope.walletId));
    for (const p of bought) {
      const spent = all.filter((e) => e.purchaseId === p.id && e.type === "consume").reduce((n, e) => n + e.amountMicro, 0n);
      if (p.usdMicro === null) expect(spent).toBe(0n);
      else expect(spent).toBeLessThanOrEqual(p.usdMicro);
    }
  }

  /** Runs one random history twice: with every result reported on time, and with all of them reported last, in any order. */
  async function onTimeAndLate(seed: number, failureRate: number) {
    const rnd = random(seed);
    const pick = (max: number) => 1 + Math.floor(rnd() * max);
    /** Fundings start in order. Each is confirmed or fails some minutes later. */
    const plan = Array.from({ length: 4 }, (_, i) => ({ start: 10 + i * 10, wait: pick(25), micro: usd(pick(60)), fails: rnd() < failureRate }));
    const spends = Array.from({ length: 6 }, () => ({ at: 12 + pick(60), micro: usd(pick(40)) })).sort((a, b) => a.at - b.at);
    const run = async (late: boolean) => {
      const x = await makeWallet();
      await sell(x, usd(90), t(0));
      await sell(x, usd(90), t(1));
      type Step = { at: number; run: () => Promise<unknown> };
      const ids: string[] = [];
      const fundings: string[] = [];
      const outcomes = plan.map((f, i): Step => ({
        at: f.start + f.wait,
        run: () =>
          f.fails
            ? closeFunding(x.scope, fundings[i]!, { status: "failed", reason: "Declined", at: t(f.start + f.wait) })
            : confirmFunding(x.scope, fundings[i]!, { creditedMicro: f.micro, feeMicro: 0n, evidence: "sample", confirmedAt: t(f.start + f.wait) }),
      }));
      const others: Step[] = [
        ...plan.map((f, i): Step => ({ at: f.start, run: async () => { fundings[i] = (await begin(x, f.micro, t(f.start))).funding.id; } })),
        ...spends.map((s, i): Step => ({ at: s.at + 0.5, run: async () => { ids[i] = (await buy(x, s.micro, new Date(t(s.at).getTime() + 30_000))).id; } })),
      ];
      // On time, everything runs as it happened. Late, the outcomes come after everything else, in any order.
      const steps = late ? [...others.sort((a, b) => a.at - b.at), ...shuffled(outcomes, rnd)] : [...others, ...outcomes].sort((a, b) => a.at - b.at);
      for (const s of steps) await s.run();
      await assertSound(x);
      const lots = await db().select().from(schema.saleProceeds).where(eq(schema.saleProceeds.walletId, x.scope.walletId)).orderBy(asc(schema.saleProceeds.soldAt));
      const result = [];
      for (const id of ids) {
        const trail = (await findTrailByPurchase(x.scope, id))!;
        expect(trail.attribution).not.toBe("pending");
        const byFunding = fundings.map((f) => trail.links.filter((l) => l.fundingId === f).reduce((n, l) => n + l.consumedMicro, 0n));
        result.push({
          attribution: trail.attribution,
          attributedMicro: trail.attributedMicro,
          byFunding,
          links: trail.links.map((l) => [fundings.indexOf(l.fundingId), lots.findIndex((s) => s.id === l.saleId), l.consumedMicro]).sort(),
        });
      }
      return result;
    };
    return { onTime: await run(false), late: await run(true) };
  }

  it.each(Array.from({ length: 10 }, (_, i) => i + 1))("late confirmations change nothing about the result (seed %i)", async (seed) => {
    const { onTime, late } = await onTimeAndLate(seed, 0);
    expect(late).toEqual(onTime);
  });
  // Which sale pays for a funding is fixed when it starts. Until an earlier
  // funding is known to have failed, the proceeds held for it can't be used.
  it.each(Array.from({ length: 10 }, (_, i) => i + 51))("late failures change no amounts, and never attribute more (seed %i)", async (seed) => {
    const { onTime, late } = await onTimeAndLate(seed, 0.4);
    expect(late.map((p) => p.byFunding)).toEqual(onTime.map((p) => p.byFunding));
    late.forEach((p, i) => expect(p.attributedMicro).toBeLessThanOrEqual(onTime[i]!.attributedMicro));
  });

  it.each(Array.from({ length: 10 }, (_, i) => i + 101))("reports in any order never overdraw credit (seed %i)", async (seed) => {
    const rnd = random(seed);
    const pick = (max: number) => 1 + Math.floor(rnd() * max);
    const x = await makeWallet();
    await sell(x, usd(150), t(0));
    const fundings: Started[] = [];
    for (let i = 0; i < 3; i++) fundings.push({ micro: usd(20 + pick(40)), at: t(20 + pick(40)), id: (await begin(x, usd(60), t(10 + i))).funding.id });
    const bought: { id: string; micro: bigint; at: number; unpriced: boolean }[] = [];
    const steps: (() => Promise<unknown>)[] = [
      ...fundings.map((f) => () => confirmFunding(x.scope, f.id, { creditedMicro: f.micro, feeMicro: 0n, evidence: "sample", confirmedAt: f.at })),
      ...Array.from({ length: 6 }, () => async () => {
        const [micro, at, unpriced] = [usd(pick(30)), 15 + pick(80), rnd() < 0.3];
        const p = await buy(x, unpriced ? null : micro, t(at), { amountMinor: micro / 10_000n });
        bought.push({ id: p.id, micro, at, unpriced });
      }),
    ];
    for (const step of shuffled(steps, rnd)) await step();
    await assertSound(x);
    const later = shuffled(bought, rnd).flatMap((p) => {
      const refund = () => recordRefund(x.scope, refundInput(p.id, p.micro / 2n, t(p.at + 100)));
      const price = () => pricePurchase(x.scope, { purchaseId: p.id, usdMicro: p.micro, provider: "test", eventId: randomUUID(), evidence: "sample", occurredAt: t(200) });
      return shuffled([...(rnd() < 0.5 ? [refund] : []), ...(p.unpriced ? [price] : [])], rnd);
    });
    for (const step of later) {
      await step();
      await assertSound(x);
    }
    const rows = await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.walletId, x.scope.walletId));
    expect(rows.some((p) => p.attribution === "pending")).toBe(false);
  });
});

it("keeps a declined purchase away from credit even if a later report says otherwise", async () => {
  await sell(w, usd(100), t(0));
  await fund(w, usd(80), t(5));
  const declined = await buy(w, usd(10), t(10), { status: "declined", providerRef: "declined-1" });
  expect(declined.attribution).toBe("unattributed");
  const again = await recordPurchase(w.scope, { cardId: w.cardId, provider: "test", providerRef: "declined-1", merchant: "Test merchant", status: "completed", amountMinor: 1000n, currency: "USD", usdMicro: usd(10), evidence: "sample", occurredAt: t(10) });
  expect(again.conflict).toMatch(/completed after it was declined/);
  expect((await entries()).some((e) => e.type === "consume")).toBe(false);
});
