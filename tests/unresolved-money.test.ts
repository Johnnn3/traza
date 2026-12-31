import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sumBig } from "@/lib/money";
import { closeDb, db, schema } from "@/server/db";
import { closeFunding, confirmFunding, markFundingInFlight, recordRefund, redeployProceeds, strandFunding } from "@/server/money-trail/engine";
import { reconcile } from "@/server/money-trail/ledger";
import { findTrailByPurchase, getSummary } from "@/server/money-trail/queries";
import { ingestPaymentEvent, type PaymentEvent } from "@/server/payments/events";
import { begin, bucket, buy, dbError, fund, lot, makeTrade, makeWallet, refundInput, sell, slices, t, usd, type TestWallet } from "./helpers/factory";

afterAll(closeDb);

let w: TestWallet;
beforeEach(async () => {
  w = await makeWallet();
  return async () => expect(await reconcile(w.scope)).toEqual([]);
});

const entries = (x = w) => db().select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.walletId, x.scope.walletId)).orderBy(asc(schema.ledgerEntries.seq));
const types = async (fundingId: string) => (await entries()).filter((e) => e.fundingId === fundingId).map((e) => [e.type, e.amountMicro]);
const funding = async (id: string) => (await db().select().from(schema.cardFundings).where(eq(schema.cardFundings.id, id)))[0]!;
const purchase = async (id: string) => (await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.id, id)))[0]!;
const REASON = "The card wasn't credited.";
const strand = (id: string, receivedMicro: bigint | null, at = t(20), x = w) => strandFunding(x.scope, id, { receivedMicro, reason: REASON, at });
const confirm = (id: string, creditedMicro: bigint, feeMicro: bigint, at = t(30), x = w) => confirmFunding(x.scope, id, { creditedMicro, feeMicro, evidence: "sample", confirmedAt: at });

describe("how a card payment can end", () => {
  /** Two sales, then a load of 110 with a fee of 5 that needs both. */
  async function paying() {
    const older = await sell(w, usd(100), t(0));
    const newer = await sell(w, usd(50), t(1));
    const { funding: f } = await begin(w, usd(110), t(10), { fee: usd(5) });
    return { older, newer, f };
  }

  it.each(["reserved", "processing", "unknown"] as const)("pending (%s): the money stays reserved and nothing is unresolved", async (status) => {
    const { older, newer, f } = await paying();
    if (status !== "reserved") await markFundingInFlight(w.scope, f.id, { status });
    expect(await lot(older.id)).toEqual(bucket({ reserved: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ reserved: usd(15), available: usd(35) }));
    expect((await getSummary(w.scope)).sales).toMatchObject({ unused: usd(35), reserved: usd(115), unresolved: 0n });
  });

  it("completed: the card is credited, with the same entries as before", async () => {
    const { older, newer, f } = await paying();
    await confirm(f.id, usd(110), usd(5));
    expect(await lot(older.id)).toEqual(bucket({ allocated: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ allocated: usd(10), fees: usd(5), available: usd(35) }));
    expect((await types(f.id)).map(([type]) => type)).toEqual(["reserve", "reserve", "reserve", "commit", "commit", "fee_spent"]);
    expect(await funding(f.id)).toMatchObject({ status: "confirmed", receivedMicro: null, unresolvedAt: null });
  });

  it("never paid: everything is released", async () => {
    const { older, newer, f } = await paying();
    await closeFunding(w.scope, f.id, { status: "failed", reason: "Not paid.", at: t(20) });
    expect(await lot(older.id)).toEqual(bucket({ available: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ available: usd(50) }));
  });

  it.each([["the provider reports the full amount", usd(115)], ["the provider doesn't say how much it received", null]])("failed after payment, when %s: all of it is unresolved", async (_, received) => {
    const { older, newer, f } = await paying();
    await strand(f.id, received);
    expect(await lot(older.id)).toEqual(bucket({ unresolved: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ unresolved: usd(15), available: usd(35) }));
    expect(await funding(f.id)).toMatchObject({ status: "unresolved", receivedMicro: received, unresolvedAt: t(20), failureReason: REASON, creditedMicro: null, confirmedAt: null, evidence: "pending" });
    expect((await types(f.id)).slice(3)).toEqual([["strand", usd(100)], ["strand", usd(10)], ["strand", usd(5)]]);
  });

  it("underpaid: only what arrived is unresolved, card credit and oldest sale first, and the rest is released", async () => {
    const { older, newer, f } = await paying();
    await strand(f.id, usd(104));
    expect(await lot(older.id)).toEqual(bucket({ unresolved: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ unresolved: usd(4), available: usd(46) }));
    expect((await types(f.id)).slice(3)).toEqual([["strand", usd(100)], ["strand", usd(4)], ["release", usd(6)], ["release", usd(5)]]);
    // The next load starts with the oldest proceeds that are left, exactly as after any other release.
    const { funding: next } = await begin(w, usd(46), t(40));
    expect((await slices(next.id)).map((s) => [s.saleProceedsId, s.amountMicro])).toEqual([[newer.id, usd(46)]]);
  });

  it("received more than was reserved: the extra isn't pinned on any sale", async () => {
    const { older, newer, f } = await paying();
    await strand(f.id, usd(120));
    expect(await lot(older.id)).toEqual(bucket({ unresolved: usd(100) }));
    expect(await lot(newer.id)).toEqual(bucket({ unresolved: usd(15), available: usd(35) }));
    expect((await slices(f.id)).at(-1)).toMatchObject({ saleProceedsId: null, unresolvedMicro: usd(5) });
    expect((await getSummary(w.scope)).card.unresolved).toBe(usd(120));
  });

  it("refuses to call nothing unresolved", async () => {
    const { f } = await paying();
    await expect(strand(f.id, 0n)).rejects.toThrow(/greater than zero/);
  });
});

describe("unresolved money", () => {
  /** One sale of 100, all of it held by the provider. */
  async function held() {
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(98), t(10), { fee: usd(2) });
    await strand(f.id, usd(100));
    return { sale, f };
  }

  it("isn't counted as unused, card credit or spending, and every total still adds up", async () => {
    await held();
    const { sales: s, card, fundings } = await getSummary(w.scope);
    expect(s).toMatchObject({ unused: 0n, reserved: 0n, allocated: 0n, consumed: 0n, fees: 0n, unresolved: usd(100) });
    expect(s.unused + s.unverified + s.reserved + s.allocated + s.consumed + s.fees + s.redeployed + s.withdrawn + s.setAside + s.unresolved).toBe(s.net);
    expect(card).toMatchObject({ held: 0n, unresolved: usd(100) });
    expect(fundings).toEqual({ count: 0, net: 0n });
  });

  it("can't pay for another load, a trade or a purchase", async () => {
    const { sale } = await held();
    const { funding: again } = await begin(w, usd(10), t(30));
    expect((await slices(again.id)).map((s) => s.saleProceedsId)).toEqual([null]);
    await closeFunding(w.scope, again.id, { status: "cancelled", reason: "Test", at: t(31) });
    const trade = await makeTrade(w, usd(30), t(32), { side: "buy" });
    await redeployProceeds(w.scope, { tradeId: trade.id, usdcMicro: usd(30), at: t(32) });
    const p = await buy(w, usd(10), t(33));
    expect(p.attribution).toBe("unattributed");
    expect((await findTrailByPurchase(w.scope, p.id))!.links).toEqual([]);
    expect(await lot(sale.id)).toEqual(bucket({ unresolved: usd(100) }));
  });

  it("isn't set aside for a purchase with no USD figure", async () => {
    const { sale } = await held();
    await buy(w, null, t(33), { currency: "NGN" });
    expect(await lot(sale.id)).toEqual(bucket({ unresolved: usd(100) }));
  });

  it("can't be released by a failure or a cancellation that is reported afterwards", async () => {
    const { sale, f } = await held();
    for (const status of ["failed", "cancelled"] as const) {
      await expect(closeFunding(w.scope, f.id, { status, reason: "x", at: t(40) })).rejects.toThrow(/can't be released/);
    }
    expect((await markFundingInFlight(w.scope, f.id, { status: "processing" })).status).toBe("unresolved");
    expect(await lot(sale.id)).toEqual(bucket({ unresolved: usd(100) }));
  });

  it("is recorded once however often it is reported, and a different amount is refused", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(98), t(10), { fee: usd(2) });
    await Promise.all([1, 2, 3].map(() => strand(f.id, usd(40))));
    const count = (await entries()).length;
    await strand(f.id, usd(40), t(99));
    expect(await entries()).toHaveLength(count);
    expect((await funding(f.id)).unresolvedAt).toEqual(t(20));
    await expect(strand(f.id, usd(41))).rejects.toThrow(/different amount/);
    expect(await lot(sale.id)).toEqual(bucket({ unresolved: usd(40), available: usd(60) }));
  });

  it("can't be created from a load that already has another outcome", async () => {
    await sell(w, usd(100), t(0));
    const confirmed = await fund(w, usd(10), t(5));
    const { funding: failed } = await begin(w, usd(10), t(6));
    await closeFunding(w.scope, failed.id, { status: "failed", reason: "x", at: t(7) });
    await expect(strand(confirmed.id, usd(10))).rejects.toThrow(/already confirmed/);
    await expect(strand(failed.id, usd(10))).rejects.toThrow(/already failed/);
  });

  it("no longer holds up purchases, which then use the next load that works", async () => {
    await sell(w, usd(100), t(0));
    const newer = await sell(w, usd(100), t(1));
    const { funding: f } = await begin(w, usd(100), t(10));
    const waiting = await buy(w, usd(10), t(15));
    expect(waiting.attribution).toBe("pending");
    await strand(f.id, usd(100));
    expect((await purchase(waiting.id)).attribution).toBe("unattributed");
    const next = await fund(w, usd(50), t(25));
    const p = await buy(w, usd(20), t(26));
    expect(p.attribution).toBe("attributed");
    expect((await findTrailByPurchase(w.scope, p.id))!.links).toMatchObject([{ fundingId: next.id, saleId: newer.id, consumedMicro: usd(20) }]);
  });
});

describe("a card that is credited after all", () => {
  it("gets the original sale's money, without touching what is already on record", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(98), t(10), { fee: usd(2) });
    await strand(f.id, usd(100));
    const tooEarly = await buy(w, usd(5), t(25));
    const before = await entries();

    await confirm(f.id, usd(98), usd(2), t(30));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(98), fees: usd(2) }));
    expect(await funding(f.id)).toMatchObject({ status: "confirmed", creditedMicro: usd(98), actualFeeMicro: usd(2), receivedMicro: usd(100), unresolvedAt: t(20), evidence: "sample" });
    const after = await entries();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => [e.type, e.amountMicro])).toEqual([["unstrand", usd(98)], ["commit", usd(98)], ["unstrand", usd(2)], ["fee_spent", usd(2)]]);
    for (const e of after.filter((x) => x.type === "unstrand")) expect(before.find((x) => x.id === e.reversesId)).toMatchObject({ type: "strand", allocationId: e.allocationId });

    // The credit counts from when it reached the card, like any other.
    expect((await purchase(tooEarly.id)).attribution).toBe("unattributed");
    const p = await buy(w, usd(30), t(31));
    expect(p.attribution).toBe("attributed");
    await recordRefund(w.scope, refundInput(p.id, usd(30), t(32)));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(98), fees: usd(2) }));
    const count = (await entries()).length;
    await confirm(f.id, usd(98), usd(2), t(30));
    expect(await entries()).toHaveLength(count);
  });

  it("for part of the amount leaves the rest unresolved and releases none of it", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(98), t(10), { fee: usd(2) });
    await strand(f.id, usd(100));
    await confirm(f.id, usd(50), usd(2));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(50), fees: usd(2), unresolved: usd(48) }));
    expect((await types(f.id)).some(([type]) => type === "release")).toBe(false);
  });

  it("for more than was held doesn't guess which sale paid for the difference", async () => {
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(98), t(10), { fee: usd(2) });
    await strand(f.id, usd(60));
    await confirm(f.id, usd(98), usd(2));
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(60), available: usd(40) }));
    expect((await slices(f.id)).filter((s) => !s.saleProceedsId).map((s) => [s.kind, s.amountMicro])).toEqual([["principal", usd(38)], ["fee", usd(2)]]);
  });
});

describe("provider events about an unresolved load", () => {
  const event = (over: object): PaymentEvent =>
    ({ eventId: randomUUID(), provider: "test", environment: "demo", occurredAt: t(50).toISOString(), ...over }) as PaymentEvent;

  it("keep a later failure on record without applying it, and put a later success on the card", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const sale = await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(100), t(10));
    await markFundingInFlight(w.scope, f.id, { status: "processing", providerRef: "load-1" });
    await strand(f.id, usd(100));
    const [card] = await db().select().from(schema.cards).where(eq(schema.cards.id, w.cardId));
    const target = { fundingRef: "load-1" };
    const failed = await ingestPaymentEvent(event({ type: "funding.failed", cardRef: card!.providerRef, funding: { ...target, reason: "Declined" } }));
    expect(failed.ignored).toMatch(/has the money/);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ kind: "event_ignored" });
    expect(await lot(sale.id)).toEqual(bucket({ unresolved: usd(100) }));

    const confirmed = await ingestPaymentEvent(event({ type: "funding.confirmed", cardRef: card!.providerRef, funding: { ...target, creditedMicro: `${usd(100)}`, feeMicro: "0" } }));
    expect(confirmed.ignored).toBeUndefined();
    expect(await lot(sale.id)).toEqual(bucket({ allocated: usd(100) }));
    log.mockRestore();
  });
});

describe("FIFO", () => {
  /** What a load took, naming sales by their order so that two wallets can be compared. */
  const took = async (fundingId: string, sales: { id: string }[]) => (await slices(fundingId)).map((s) => [s.kind, sales.findIndex((x) => x.id === s.saleProceedsId), s.amountMicro]);

  it("gives every other load the same sales whether an earlier one is pending, completed or unresolved", async () => {
    const results: unknown[] = [];
    for (const outcome of ["pending", "completed", "unresolved"] as const) {
      const x = await makeWallet();
      const sales = [await sell(x, usd(30), t(0)), await sell(x, usd(50), t(1)), await sell(x, usd(40), t(2))];
      const { funding: first } = await begin(x, usd(45), t(5), { fee: usd(1) });
      if (outcome === "completed") await confirm(first.id, usd(45), usd(1), t(6), x);
      if (outcome === "unresolved") await strand(first.id, usd(46), t(6), x);
      const { funding: second } = await begin(x, usd(20), t(7), { fee: usd(1) });
      sales.push(await sell(x, usd(10), t(8)));
      const { funding: third } = await begin(x, usd(60), t(9), { fee: usd(2) });
      results.push([await took(second.id, sales), await took(third.id, sales)]);
      expect(await reconcile(x.scope)).toEqual([]);
    }
    expect(results[0]).toEqual([
      [["principal", 1, usd(20)], ["fee", 1, usd(1)]],
      [["principal", 1, usd(13)], ["principal", 2, usd(40)], ["principal", 3, usd(7)], ["fee", 3, usd(2)]],
    ]);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it("isn't affected at all by an unresolved load that used no recorded sale", async () => {
    const results: unknown[] = [];
    for (const beside of [false, true]) {
      const x = await makeWallet();
      const sales = [await sell(x, usd(30), t(0)), await sell(x, usd(50), t(1))];
      const loads: string[] = [];
      const load = async (micro: bigint, at: Date) => loads.push((await fund(x, micro, at, usd(1))).id);
      await load(usd(20), t(5));
      if (beside) await strand((await begin(x, usd(25), t(6), { attributable: 0n })).funding.id, usd(25), t(7), x);
      await load(usd(35), t(10));
      const bought = [await buy(x, usd(25), t(11)), await buy(x, usd(12), t(12)), await buy(x, usd(40), t(13))];
      await recordRefund(x.scope, refundInput(bought[0]!.id, usd(9), t(14)));
      const links = [];
      for (const p of bought) links.push((await findTrailByPurchase(x.scope, p.id))!.links.map((l) => [loads.indexOf(l.fundingId), sales.findIndex((s) => s.id === l.saleId), l.consumedMicro, l.restoredMicro]));
      results.push({ links, attribution: bought.map((p) => p.attribution), loads: [await took(loads[0]!, sales), await took(loads[1]!, sales)], lots: [await lot(sales[0]!.id), await lot(sales[1]!.id)] });
    }
    expect(results[1]).toEqual(results[0]);
  });
});

describe("the database", () => {
  it("refuses to release stranded money even if the engine is bypassed", async () => {
    await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(100), t(10));
    await strand(f.id, usd(70));
    const all = await entries();
    const pick = (type: string) => all.find((e) => e.fundingId === f.id && e.type === type)!;
    const forge = (from: typeof all[number], over: object) => ({ ...from, id: randomUUID(), seq: undefined, idempotencyKey: randomUUID(), ...over }) as typeof schema.ledgerEntries.$inferInsert;
    const insert = (row: typeof schema.ledgerEntries.$inferInsert) => db().insert(schema.ledgerEntries).values(row);

    // 30 was released and 70 stranded, so nothing of the 100 is left to release.
    const release = forge(pick("reserve"), { type: "release", amountMicro: 1n, reversesId: pick("reserve").id });
    expect(await dbError(insert(release))).toMatch(/exceeds/);
    // Not even once it has left the unresolved bucket.
    await expect(
      db().transaction(async (tx) => {
        await tx.insert(schema.ledgerEntries).values(forge(pick("strand"), { type: "unstrand", amountMicro: usd(70), reversesId: pick("strand").id }));
        expect(await dbError(tx.transaction((inner) => inner.insert(schema.ledgerEntries).values(release)))).toMatch(/exceeds/);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");

    expect(await dbError(insert(forge(pick("strand"), { type: "unstrand", amountMicro: usd(71), reversesId: pick("strand").id })))).toMatch(/exceeds/);
    expect(await dbError(insert(forge(pick("strand"), { type: "unstrand", amountMicro: 1n, reversesId: pick("reserve").id })))).toMatch(/does not match/);
    expect(await dbError(insert(forge(pick("strand"), { type: "unstrand", amountMicro: 1n, reversesId: null })))).toMatch(/ledger_reversal_link/);
  });

  it("refuses an unresolved load without a date, or an amount received on any other", async () => {
    await sell(w, usd(100), t(0));
    const { funding: f } = await begin(w, usd(10), t(10));
    const set = (values: Partial<typeof schema.cardFundings.$inferInsert>) => dbError(db().update(schema.cardFundings).set(values).where(eq(schema.cardFundings.id, f.id)));
    expect(await set({ status: "unresolved" })).toMatch(/card_fundings_unresolved/);
    expect(await set({ receivedMicro: usd(10) })).toMatch(/card_fundings_unresolved/);
    expect(await set({ unresolvedAt: t(11) })).toMatch(/card_fundings_unresolved/);
  });
});

describe("any mix of operations", () => {
  /** A small deterministic generator, so that a failure can be repeated. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };

  it.each([1, 2, 3])("keeps FIFO, the totals and the history intact (seed %i)", async (seed) => {
    const next = random(seed);
    const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    const pick = <T>(list: T[]) => list[int(0, list.length - 1)];
    const lots = async () => db().select().from(schema.saleProceeds).where(eq(schema.saleProceeds.walletId, w.scope.walletId)).orderBy(asc(schema.saleProceeds.soldAt), asc(schema.saleProceeds.seq));
    const available = async () => sumBig((await lots()).map((s) => s.availableMicro));
    const fundings = async (...status: string[]) => (await db().select().from(schema.cardFundings).where(eq(schema.cardFundings.walletId, w.scope.walletId)).orderBy(asc(schema.cardFundings.seq))).filter((f) => status.includes(f.status));
    let history: Awaited<ReturnType<typeof entries>> = [];

    for (let step = 1; step <= 70; step++) {
      const at = t(step);
      const before = await available();
      const f = pick(await fundings("reserved"));
      const heldLoad = pick(await fundings("unresolved"));
      const action = step <= 3 ? "sell" : pick(["sell", "begin", "begin", "confirm", "close", "strand", "strand", "resolve", "buy", "redeploy"] as const)!;
      if (action === "sell") {
        await sell(w, usd(int(5, 60)), at);
      } else if (action === "begin") {
        const pool = await lots();
        const { funding: made } = await begin(w, usd(int(5, 70)), at, { fee: usd(int(0, 3)) });
        // Worked out here from scratch: the oldest available proceeds first, the credit before the fee, the rest from nowhere.
        const expected: [string, string | null, bigint][] = [];
        for (const [kind, amount] of [["principal", made.requestedMicro], ["fee", made.estimatedFeeMicro]] as const) {
          let left = amount;
          for (const s of pool) {
            const take = s.availableMicro < left ? s.availableMicro : left;
            if (take === 0n) continue;
            s.availableMicro -= take;
            left -= take;
            expected.push([kind, s.id, take]);
          }
          if (left > 0n) expected.push([kind, null, left]);
        }
        expect((await slices(made.id)).map((s) => [s.kind, s.saleProceedsId, s.amountMicro])).toEqual(expected);
      } else if (action === "confirm" && f) {
        await confirm(f.id, f.requestedMicro + usd(int(-3, 3)), f.estimatedFeeMicro, at);
      } else if (action === "close" && f) {
        await closeFunding(w.scope, f.id, { status: "failed", reason: "x", at });
      } else if (action === "strand" && f) {
        const own = await slices(f.id);
        const due = f.requestedMicro + f.estimatedFeeMicro;
        const received = int(0, 2) === 0 ? null : usd(int(1, Number(due / usd(1)) + 4));
        await strand(f.id, received, at);
        // Only what the provider didn't receive comes back, and only to the sales it was reserved from.
        let left = received ?? due;
        let unsent = 0n;
        for (const s of own) {
          const arrived = s.amountMicro < left ? s.amountMicro : left;
          left -= arrived;
          if (s.saleProceedsId) unsent += s.amountMicro - arrived;
        }
        expect(await available()).toBe(before + unsent);
      } else if (action === "resolve" && heldLoad) {
        await confirm(heldLoad.id, usd(int(1, Number((heldLoad.receivedMicro ?? heldLoad.requestedMicro) / usd(1)))), 0n, at);
        expect(await available()).toBe(before);
      } else if (action === "buy") {
        await buy(w, usd(int(1, 40)), at);
        expect(await available()).toBe(before);
      } else if (action === "redeploy") {
        const trade = await makeTrade(w, usd(5), at, { side: "buy" });
        await redeployProceeds(w.scope, { tradeId: trade.id, usdcMicro: usd(5), at });
      }

      expect(await reconcile(w.scope)).toEqual([]);
      const now = await entries();
      expect(now.slice(0, history.length)).toEqual(history);
      history = now;
      const sum = (type: string) => sumBig(now.filter((e) => e.type === type).map((e) => e.amountMicro));
      expect((await getSummary(w.scope)).card.unresolved).toBe(sum("strand") - sum("unstrand"));
    }
    // Otherwise the run didn't exercise what it is here for.
    expect([...new Set(history.map((e) => e.type))].sort()).toEqual(["commit", "consume", "fee_spent", "proceeds_recorded", "redeploy", "release", "reserve", "strand", "unstrand"]);
  });
});
