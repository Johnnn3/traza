import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { POST as startDemo } from "@/app/api/auth/demo/route";
import { POST as startFunding } from "@/app/api/card/fundings/route";
import { POST as syncFundingRoute } from "@/app/api/card/fundings/[id]/sync/route";
import { POST as freeze } from "@/app/api/card/freeze/route";
import { POST as purchase } from "@/app/api/demo/purchases/route";
import { POST as refund } from "@/app/api/demo/purchases/[id]/refund/route";
import { POST as reset } from "@/app/api/demo/reset/route";
import { GET as publicReceipt } from "@/app/api/public/receipts/[publicId]/route";
import { POST as createReceipt } from "@/app/api/receipts/route";
import { GET as ownReceipt, PATCH as editReceipt } from "@/app/api/receipts/[id]/route";
import { POST as publish } from "@/app/api/receipts/[id]/publish/route";
import { POST as unpublish } from "@/app/api/receipts/[id]/unpublish/route";
import { POST as quote } from "@/app/api/trades/route";
import { POST as confirm } from "@/app/api/trades/[id]/confirm/route";
import { POST as syncTradeRoute } from "@/app/api/trades/[id]/sync/route";
import { getSession, type Session } from "@/server/auth/service";
import { findCard } from "@/server/cards/service";
import { closeDb, db, schema } from "@/server/db";
import { reconcile, scopeOf, type Scope } from "@/server/money-trail/ledger";
import { findTrailByPurchase, getActivity, getSummary, listSaleLots, listTrails } from "@/server/money-trail/queries";
import { ingestPaymentEvent, type PaymentEvent } from "@/server/payments/events";
import { Browser } from "./helpers/http";

afterAll(closeDb);

const demo = async (withHistory = false) => {
  const browser = new Browser();
  expect((await browser.call(startDemo, { withHistory })).status).toBe(200);
  const session = (await getSession(browser.cookies.get("traza_session")))!;
  return { browser, session, scope: scopeOf(session) };
};
const settle = async (browser: Browser, handler: Parameters<Browser["call"]>[0], id: string, key: "trade" | "funding", until: string[]) => {
  for (let i = 0; i < 60; i++) {
    const { data } = await browser.call(handler, undefined, { params: { id } });
    if (until.includes(data[key].status)) return data[key];
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Operation didn't settle");
};
const sellSol = async (browser: Browser, simulate = "success") => {
  const { data } = await browser.call(quote, { side: "sell", mint: "demo-mint-sol", tokenAmount: "1000000000" });
  const id = data.trade.id as string;
  const clicks = await Promise.all([1, 2].map(() => browser.call(confirm, { simulate }, { params: { id } })));
  return { id, clicks, quoted: BigInt(data.trade.quotedUsdcMicro) };
};
const fund = (browser: Browser, amountMicro: string, expectedFeeMicro: string, simulate = "success") =>
  browser.call(startFunding, { amountMicro, expectedFeeMicro, idempotencyKey: randomUUID(), simulate });

describe("demo journey", () => {
  it("goes from a sale to a public receipt, then takes it down", async () => {
    const { browser, scope } = await demo();
    expect((await getSummary(scope)).sales.net).toBe(0n);

    // Sale: confirming isn't completing.
    const { id, clicks, quoted } = await sellSol(browser);
    expect(clicks[0]!.data.trade.status).not.toBe("finalized");
    expect(await listSaleLots(scope)).toHaveLength(0);
    const trade = await settle(browser, syncTradeRoute, id, "trade", ["finalized", "failed"]);
    expect(trade).toMatchObject({ status: "finalized", evidence: "sample" });
    expect(BigInt(trade.actualUsdcMicro)).toBeLessThan(quoted);
    const lots = await listSaleLots(scope);
    expect(lots.map((l) => `${l.netUsdcMicro}`)).toEqual([trade.actualUsdcMicro]);

    // Funding.
    const f = await fund(browser, "100000000", "1500000");
    expect(f.data.funding.status).toBe("processing");
    await settle(browser, syncFundingRoute, f.data.funding.id, "funding", ["confirmed"]);
    expect((await findCard(scope))!.balanceMicro).toBe(100_000_000n);

    // Purchase.
    const p = await browser.call(purchase, { merchantId: "harbor", amountMinor: "8600" });
    expect(p.data.approved).toBe(true);
    const trail = (await findTrailByPurchase(scope, p.data.purchaseId))!;
    expect(trail).toMatchObject({ attribution: "attributed", attributedMicro: 86_000_000n });
    expect(trail.sales[0]!.id).toBe(lots[0]!.id);
    for (const a of await getActivity(scope)) expect(a.evidence).toBe("sample");

    // Private draft.
    const created = await browser.call(createReceipt, { trailId: trail.id });
    const params = { id: created.data.id as string };
    const draft = (await browser.call(ownReceipt, undefined, { method: "GET", params })).data.receipt;
    expect(draft).toMatchObject({ status: "draft", publicUrl: null });

    // Published: visitors get only what was disclosed.
    await browser.call(publish, undefined, { params });
    const url = (await browser.call(ownReceipt, undefined, { method: "GET", params })).data.receipt.publicUrl as string;
    const publicId = url.split("/").at(-1)!;
    const visit = () => new Browser().call(publicReceipt, undefined, { method: "GET", params: { publicId } });
    const seen = await visit();
    expect(seen.status).toBe(200);
    expect(seen.headers.get("cache-control")).toContain("no-store");
    expect(seen.data.receipt.purchase).toMatchObject({ merchant: "Harbor & Pine Outfitters", evidence: "sample" });
    const [wallet] = await db().select().from(schema.wallets).where(eq(schema.wallets.id, scope.walletId));
    for (const secret of [wallet!.address, trade.signature, "SAMPLE-", scope.walletId, trail.id, params.id, lots[0]!.id, "tokenAmount", "feeMicro", "last4"]) {
      expect(seen.text).not.toContain(secret);
    }
    expect(seen.data.receipt.withheld).toEqual(["showTokenAmount", "showExactTimes", "showFees", "showWalletAddress", "showSignatures"]);

    // The owner changes what is shared.
    await browser.call(editReceipt, { note: "New jacket", privacy: { showAmounts: false, showMerchant: false, showSignatures: true } }, { method: "PATCH", params });
    const changed = await visit();
    expect(changed.text).not.toMatch(/Harbor|Micro|amountMinor|currency/);
    expect(changed.data.receipt.sales[0].signature).toBe(trade.signature);
    expect(changed.data.receipt.sales[0].explorerUrl).toBeUndefined();

    // Unpublished: gone at once, and republishing doesn't revive the old link.
    await browser.call(unpublish, undefined, { params });
    const gone = await visit();
    expect(gone.status).toBe(410);
    expect(gone.data.receipt).toBeUndefined();
    await browser.call(publish, undefined, { params });
    expect((await visit()).status).toBe(404);
    expect(await reconcile(scope)).toEqual([]);
  });

  it("records nothing for a failed sale", async () => {
    const { browser, scope } = await demo();
    const { id } = await sellSol(browser, "fail");
    expect((await settle(browser, syncTradeRoute, id, "trade", ["finalized", "failed"])).status).toBe("failed");
    expect(await listSaleLots(scope)).toHaveLength(0);
  });

  it("releases a declined funding and holds an uncertain one", async () => {
    const { browser, scope } = await demo(true);
    const before = await getSummary(scope);
    const failed = await fund(browser, "10000000", "600000", "fail");
    expect((await getSummary(scope)).sales.reserved).toBe(10_600_000n);
    await settle(browser, syncFundingRoute, failed.data.funding.id, "funding", ["failed"]);
    expect((await getSummary(scope)).sales).toEqual(before.sales);

    const unsure = await fund(browser, "10000000", "600000", "uncertain");
    expect(unsure.data.funding.status).toBe("unknown");
    expect((await getSummary(scope)).sales.reserved).toBe(10_600_000n);
    await settle(browser, syncFundingRoute, unsure.data.funding.id, "funding", ["confirmed"]);
    expect((await getSummary(scope)).sales.reserved).toBe(0n);
    expect(await reconcile(scope)).toEqual([]);
  });

  it("rejects a stale fee and an unaffordable amount without reserving anything", async () => {
    const { browser, scope } = await demo(true);
    expect((await fund(browser, "10000000", "1")).status).toBe(409);
    expect((await fund(browser, "900000000000", "9000500000")).status).toBe(422);
    expect((await getSummary(scope)).sales.reserved).toBe(0n);
  });

  it("declines purchases when frozen or short of funds, and uses no proceeds", async () => {
    const { browser, scope } = await demo(true);
    const spent = (await getSummary(scope)).sales.consumed;
    expect((await browser.call(purchase, { merchantId: "lumen", amountMinor: "99999999" })).data.approved).toBe(false);
    await browser.call(freeze, { frozen: true });
    expect((await browser.call(purchase, { merchantId: "kettle", amountMinor: "100" })).data).toMatchObject({ approved: false, reason: "The card is frozen." });
    expect((await getSummary(scope)).sales.consumed).toBe(spent);
  });

  it("builds a consistent sample history", async () => {
    const { scope, browser } = await demo(true);
    expect(await reconcile(scope)).toEqual([]);
    const trails = await listTrails(scope);
    expect(trails.map((t) => t.purchase.merchant)).toEqual(["Lumen Audio", "Adunni Fabrics", "Atelier Nord", "Harbor & Pine Outfitters", "Copper Kettle Coffee"]);
    expect(trails.find((t) => t.purchase.merchant === "Adunni Fabrics")).toMatchObject({ attribution: "unable_to_verify", attributedMicro: 0n, links: [] });
    const s = (await getSummary(scope)).sales;
    expect(s.available + s.reserved + s.allocated + s.consumed + s.fees + s.redeployed).toBe(s.net);
    const adunni = trails.find((t) => t.purchase.merchant === "Adunni Fabrics")!;
    expect((await browser.call(createReceipt, { trailId: adunni.id })).status).toBe(409);
  });

  it("resets to a fresh workspace and takes down its receipts", async () => {
    const { browser, session, scope } = await demo(true);
    const [trail] = await listTrails(scope);
    const params = { id: (await browser.call(createReceipt, { trailId: trail!.id })).data.id as string };
    await browser.call(publish, undefined, { params });
    const [row] = await db().select().from(schema.receipts).where(eq(schema.receipts.id, params.id));
    await browser.call(reset);
    const next = (await getSession(browser.cookies.get("traza_session")))!;
    expect(next.walletId).not.toBe(session.walletId);
    expect((await getSummary(scopeOf(next))).sales.net).toBe(0n);
    expect((await new Browser().call(publicReceipt, undefined, { method: "GET", params: { publicId: row!.publicId! } })).status).toBe(410);
    // The old ledger is still there.
    expect((await getSummary(scope)).sales.net).toBeGreaterThan(0n);
  });
});

describe("ownership", () => {
  it("hides another user's records and refuses edits to their receipts", async () => {
    const [a, b] = await Promise.all([demo(true), demo(true)]);
    const [trail] = await listTrails(a.scope);
    const params = { id: (await a.browser.call(createReceipt, { trailId: trail!.id })).data.id as string };
    expect((await b.browser.call(createReceipt, { trailId: trail!.id })).status).toBe(404);
    expect((await b.browser.call(ownReceipt, undefined, { method: "GET", params })).status).toBe(404);
    expect((await b.browser.call(editReceipt, { note: "mine" }, { method: "PATCH", params })).status).toBe(404);
    for (const h of [publish, unpublish]) expect((await b.browser.call(h, undefined, { params })).status).toBe(404);
    expect((await new Browser().call(publish, undefined, { params })).status).toBe(401);
    expect((await b.browser.call(refund, { amountMinor: "100" }, { params: { id: trail!.purchase.id } })).status).toBe(404);
  });
  it("never writes demo activity to another environment", async () => {
    const { scope } = await demo(true);
    for (const table of [schema.saleProceeds, schema.cardPurchases, schema.cardFundings, schema.ledgerEntries] as const) {
      expect(await db().select({ id: table.id }).from(table).where(and(eq(table.walletId, scope.walletId), ne(table.environment, "demo")))).toHaveLength(0);
    }
    const asLive: Scope = { walletId: scope.walletId, environment: "live" };
    expect((await getSummary(asLive)).sales.count).toBe(0);
  });
});

describe("payment events", () => {
  const eventFor = async (session: Session, over: object = {}): Promise<PaymentEvent> => {
    const card = (await findCard(scopeOf(session)))!;
    return {
      eventId: randomUUID(),
      provider: card.provider,
      environment: "demo",
      cardRef: card.providerRef,
      occurredAt: new Date().toISOString(),
      type: "purchase.completed",
      purchase: { ref: randomUUID(), merchant: "Event shop", amountMinor: "500", currency: "USD", usdMicro: "5000000", ...over },
    };
  };
  it("applies a redelivered event once", async () => {
    const { session, scope } = await demo(true);
    const before = (await getSummary(scope)).sales.consumed;
    const event = await eventFor(session);
    const results = await Promise.all([ingestPaymentEvent(event), ingestPaymentEvent(event), ingestPaymentEvent(event)]);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect((await getSummary(scope)).sales.consumed).toBe(before + 5_000_000n);
  });
  it("refuses events carrying card data or unknown fields", async () => {
    const { session } = await demo();
    await expect(ingestPaymentEvent(await eventFor(session, { cvv: "123" }))).rejects.toThrow();
    await expect(ingestPaymentEvent(await eventFor(session, { merchant: "Shop 4242 4242 4242 4242" }))).rejects.toThrow();
  });
  it("keeps nothing when processing fails, so a retry can succeed", async () => {
    const { session } = await demo(true);
    const good = await eventFor(session);
    const refundEvent = { ...good, eventId: randomUUID(), type: "refund.completed", purchase: undefined, refund: { ref: randomUUID(), purchaseRef: (good as { purchase: { ref: string } }).purchase.ref, amountMinor: "500", currency: "USD", usdMicro: "5000000" } };
    const early: Record<string, unknown> = { ...refundEvent };
    delete early.purchase;
    await expect(ingestPaymentEvent(early as unknown as PaymentEvent)).rejects.toThrow(/couldn't find/);
    await ingestPaymentEvent(good);
    expect((await ingestPaymentEvent(early as unknown as PaymentEvent)).duplicate).toBe(false);
  });
});
