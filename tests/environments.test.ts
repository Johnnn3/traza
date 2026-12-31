import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as startDemo } from "@/app/api/auth/demo/route";
import { POST as nonce } from "@/app/api/auth/nonce/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as freeze } from "@/app/api/card/freeze/route";
import { POST as startFunding } from "@/app/api/card/fundings/route";
import { POST as quoteFunding } from "@/app/api/card/fundings/quote/route";
import { POST as history } from "@/app/api/demo/history/route";
import { POST as demoPurchase } from "@/app/api/demo/purchases/route";
import { POST as reset } from "@/app/api/demo/reset/route";
import { POST as transfer } from "@/app/api/demo/transfers/route";
import { POST as createReceipt } from "@/app/api/receipts/route";
import { POST as setEnvironment } from "@/app/api/session/environment/route";
import { GET as tokens } from "@/app/api/tokens/route";
import { POST as quoteTrade } from "@/app/api/trades/route";
import type { Environment, EvidenceStatus } from "@/lib/evidence";
import { getSession } from "@/server/auth/service";
import { closeDb, db, schema } from "@/server/db";
import { DemoBalanceSource } from "@/server/demo/balance-source";
import { DemoCardsProvider } from "@/server/demo/cards-provider";
import { DemoTradingProvider } from "@/server/demo/trading-provider";
import { recordPurchase } from "@/server/money-trail/engine";
import { scopeOf } from "@/server/money-trail/ledger";
import { findTrailByPurchase, getSummary, listTrails, type Trail } from "@/server/money-trail/queries";
import { ingestPaymentEvent, type PaymentEvent } from "@/server/payments/events";
import { balanceSource, cardsProvider, isConnected, register, tradingProvider } from "@/server/providers";
import { DEFAULT_PRIVACY, toPublicReceipt } from "@/server/receipts/projection";
import { SolanaBalanceSource } from "@/server/wallet/solana-source";
import { buy, dbError, fund, makeTrade, makeWallet, sell, t, usd } from "./helpers/factory";
import { Browser, keypair } from "./helpers/http";

// Everything is switched on here, so what keeps the environments apart is never the switch itself.
process.env.ENABLED_ENVIRONMENTS = "demo,sandbox,live";
afterAll(closeDb);

const sessionOf = async (browser: Browser) => (await getSession(browser.cookies.get("traza_session")))!;
const visitor = async (withHistory = false) => {
  const browser = new Browser();
  await browser.call(startDemo, { withHistory });
  return browser;
};
const signIn = async () => {
  const [browser, wallet] = [new Browser(), keypair()];
  const { data } = await browser.call(nonce, { address: wallet.address });
  expect((await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) })).status).toBe(200);
  return { browser, wallet };
};

/* Runs `fn` against a fresh copy of the server's modules, as if it had just started with this setting. */
async function startedWith<T>(enabled: string | undefined, fn: () => Promise<T>): Promise<T> {
  const before = process.env.ENABLED_ENVIRONMENTS;
  if (enabled === undefined) delete process.env.ENABLED_ENVIRONMENTS;
  else process.env.ENABLED_ENVIRONMENTS = enabled;
  vi.resetModules();
  try {
    return await fn();
  } finally {
    process.env.ENABLED_ENVIRONMENTS = before;
    vi.resetModules();
  }
}

describe("which environments are on", () => {
  const environments = () => startedWith(undefined, async () => (await import("@/server/config")).config().environments);

  it("is only the demo unless someone says otherwise", async () => {
    expect(await environments()).toEqual(["demo"]);
    expect(readFileSync(".env.example", "utf8").match(/^ENABLED_ENVIRONMENTS=.*$/gm)).toEqual(["ENABLED_ENVIRONMENTS=demo"]);
  });
  it.each(["", "production", "demo,prod", "LIVE"])("refuses to start with %j", async (value) => {
    await expect(startedWith(value, async () => (await import("@/server/config")).config())).rejects.toThrow(/Invalid configuration: ENABLED_ENVIRONMENTS/);
  });
  it("keeps sandbox and live shut when only the demo is on", async () => {
    // A session that was opened while live was still on.
    const { browser: earlier } = await signIn();
    await startedWith("demo", async () => {
      const [{ POST: start }, { POST: ask }, { POST: change }, { GET: list }] = await Promise.all([
        import("@/app/api/auth/demo/route"),
        import("@/app/api/auth/nonce/route"),
        import("@/app/api/session/environment/route"),
        import("@/app/api/tokens/route"),
      ]);
      const signInAttempt = await new Browser().call(ask, { address: keypair().address });
      expect([signInAttempt.status, signInAttempt.data.error.message]).toEqual([403, "The live environment isn't available on this server."]);
      const browser = new Browser();
      expect((await browser.call(start, { withHistory: false })).status).toBe(200);
      for (const environment of ["live", "sandbox"]) {
        const { status, data } = await browser.call(change, { environment });
        expect([status, data.error.message]).toEqual([403, `The ${environment} environment isn't available on this server.`]);
      }
      expect((await earlier.call(list, undefined, { method: "GET" })).status).toBe(401);
      expect((await browser.call(list, undefined, { method: "GET" })).status).toBe(200);
    });
  });
});

describe("demo providers can't be used for live operations", () => {
  it("won't be registered for another environment", () => {
    for (const environment of ["live", "sandbox"] as const) {
      expect(() => register("Trading", { [environment]: new DemoTradingProvider() })).toThrow(`demo-trading is a demo provider and can't be registered for ${environment}`);
      expect(() => register("Cards", { [environment]: new DemoCardsProvider() })).toThrow(/demo-cards is a demo provider/);
      expect(() => register("Balances", { [environment]: new DemoBalanceSource() })).toThrow(/demo-wallet is a demo provider/);
    }
    expect(() => register("Balances", { demo: new SolanaBalanceSource() })).toThrow(/is a live provider and can't be registered for demo/);
  });
  it("aren't registered for one", () => {
    expect([isConnected("demo"), isConnected("sandbox"), isConnected("live")]).toEqual([
      { trading: true, cards: true },
      { trading: false, cards: false },
      { trading: false, cards: false },
    ]);
    expect([balanceSource("demo")?.environment, balanceSource("sandbox"), balanceSource("live")?.environment]).toEqual(["demo", undefined, "live"]);
  });
  it("don't know live wallets, and can't hold anything for them", async () => {
    const w = await makeWallet("live");
    await expect(new DemoCardsProvider().getCard({ walletId: w.scope.walletId, ref: "test" })).rejects.toThrow(/couldn't find/);
    expect(await new DemoTradingProvider().getHoldings({ walletId: w.scope.walletId })).toEqual({ usdcMicro: 0n, tokens: {} });
    const { demoHoldings, demoOperations } = schema;
    const op = { ref: randomUUID(), walletId: w.scope.walletId, idempotencyKey: randomUUID(), payload: {}, outcome: "success", submittedAt: new Date() };
    for (const environment of ["live", "demo"] as const) {
      expect(await dbError(db().insert(demoHoldings).values({ walletId: w.scope.walletId, environment, asset: "USDC", amount: 1n }))).toMatch(/demo_only|foreign key/);
      expect(await dbError(db().insert(demoOperations).values({ ...op, environment }))).toMatch(/demo_only|foreign key/);
    }
  });
});

describe("missing providers", () => {
  it.each(["sandbox", "live"] as const)("are named in the error for %s", (environment) => {
    const label = { sandbox: "Sandbox", live: "Live" }[environment];
    expect(() => tradingProvider(environment)).toThrow(`Trading isn't connected in the ${label} environment yet.`);
    expect(() => cardsProvider(environment)).toThrow(`The card service isn't connected in the ${label} environment yet.`);
  });
  it("make every live operation fail clearly, and record nothing", async () => {
    const { browser } = await signIn();
    const scope = scopeOf(await sessionOf(browser));
    const attempts = [
      [tokens, undefined, "Trading"],
      [quoteTrade, { side: "sell", mint: "demo-mint-sol", tokenAmount: "1000000" }, "Trading"],
      [quoteFunding, { amountMicro: "1000000" }, "The card service"],
      [startFunding, { amountMicro: "1000000", expectedFeeMicro: "0", idempotencyKey: randomUUID() }, "The card service"],
      [freeze, { frozen: true }, "The card service"],
    ] as const;
    for (const [handler, body, what] of attempts) {
      const { status, data } = await browser.call(handler as typeof freeze, body, { method: body ? "POST" : "GET" });
      expect([status, data.error]).toEqual([503, { code: "provider_unavailable", message: `${what} isn't connected in the Live environment yet.` }]);
    }
    const { trades, cardFundings, ledgerEntries } = schema;
    for (const table of [trades, cardFundings, ledgerEntries]) expect(await db().select({ id: table.id }).from(table).where(eq(table.walletId, scope.walletId))).toEqual([]);
  });
});

describe("switching environments doesn't get around the provider checks", () => {
  it("keeps a demo visitor in the demo", async () => {
    const browser = await visitor();
    const live = await browser.call(setEnvironment, { environment: "live" });
    expect([live.status, live.data.error.message]).toEqual([403, "Sign in with a Solana wallet to use the Live environment."]);
    const sandbox = await browser.call(setEnvironment, { environment: "sandbox" });
    expect([sandbox.status, sandbox.data.error.message]).toEqual([503, "The Sandbox environment isn't connected to a provider yet."]);
    expect(await sessionOf(browser)).toMatchObject({ environment: "demo", hasVerifiedWallet: false });
  });
  it("gives a signed-in wallet a separate demo workspace, and never runs demo operations in live", async () => {
    const { browser, wallet } = await signIn();
    const order = { side: "sell", mint: "demo-mint-sol", tokenAmount: "1000000" };
    expect((await browser.call(quoteTrade, order)).status).toBe(503);
    await browser.call(setEnvironment, { environment: "demo" });
    const demo = await sessionOf(browser);
    expect(demo.address).toMatch(/^Demo/);
    const quoted = await browser.call(quoteTrade, order);
    expect(quoted.status).toBe(200);

    await browser.call(setEnvironment, { environment: "live" });
    const live = await sessionOf(browser);
    expect(live.address).toBe(wallet.address);
    // Back in live, what was started in the demo is out of reach, and so are the demo's tools.
    const { POST: confirm } = await import("@/app/api/trades/[id]/confirm/route");
    const tradeId = quoted.data.trade.id as string;
    expect((await browser.call(confirm, {}, { params: { id: tradeId } })).status).toBe(503);
    expect((await db().select().from(schema.trades).where(eq(schema.trades.id, tradeId)))[0]!.status).toBe("quoted");
    for (const [handler, body] of [
      [history, undefined],
      [reset, undefined],
      [transfer, { amountMicro: "1000000" }],
      [demoPurchase, { merchantId: "harbor", amountMinor: "100" }],
    ] as const) {
      const { status, data } = await browser.call(handler as typeof reset, body);
      expect([status, data.error.message]).toEqual([403, "This action only works in the demo."]);
    }
    const asLive = await getSummary(scopeOf(live));
    expect([asLive.sales.count, asLive.card.held]).toEqual([0, 0n]);
  });
});

describe("live data can't enter demo records, or the reverse", () => {
  const eventFor = (cardRef: string, provider: string, environment: Environment): PaymentEvent => ({
    eventId: randomUUID(),
    provider,
    environment,
    cardRef,
    occurredAt: new Date().toISOString(),
    type: "purchase.completed",
    purchase: { ref: randomUUID(), merchant: "Shop", amountMinor: "500", currency: "USD", usdMicro: "5000000" },
  });

  it("refuses a provider event whose environment isn't the card's", async () => {
    const session = await sessionOf(await visitor());
    const [demoCard] = await db().select().from(schema.cards).where(eq(schema.cards.walletId, session.walletId));
    const live = await makeWallet("live");
    const [liveCard] = await db().select().from(schema.cards).where(eq(schema.cards.id, live.cardId));
    for (const [card, wrong] of [[demoCard!, "live"], [demoCard!, "sandbox"], [liveCard!, "demo"], [liveCard!, "sandbox"]] as const) {
      await expect(ingestPaymentEvent(eventFor(card.providerRef!, card.provider, wrong))).rejects.toThrow(/couldn't find/);
      expect(await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.walletId, card.walletId))).toEqual([]);
    }
    // The right one still works, and gets evidence that fits.
    const { entityId } = await ingestPaymentEvent(eventFor(liveCard!.providerRef!, liveCard!.provider, "live"));
    const [row] = await db().select().from(schema.cardPurchases).where(eq(schema.cardPurchases.id, entityId!));
    expect(row).toMatchObject({ environment: "live", evidence: "reported_vibed" });
  });
  it("can't be stored, even by code that skips every check above", async () => {
    const [demo, live] = [await makeWallet("demo"), await makeWallet("live")];
    const saleOf = (w: typeof demo, evidence: EvidenceStatus) => makeTrade(w, usd(1), t(0), { evidence });
    expect(await dbError(saleOf(demo, "verified_solana"))).toMatch(/evidence/);
    expect(await dbError(saleOf(live, "sample"))).toMatch(/evidence/);
    const purchase = { cardId: live.cardId, provider: "test", merchant: "Shop", status: "completed" as const, amountMinor: 100n, currency: "USD", usdMicro: usd(1), occurredAt: t(1) };
    expect(await dbError(recordPurchase(live.scope, { ...purchase, providerRef: randomUUID(), evidence: "sample" }))).toMatch(/evidence/);
    expect(await dbError(recordPurchase(demo.scope, { ...purchase, cardId: demo.cardId, providerRef: randomUUID(), evidence: "reported_vibed" }))).toMatch(/evidence/);
    // A demo purchase on a live card.
    expect(await dbError(recordPurchase(demo.scope, { ...purchase, providerRef: randomUUID(), evidence: "sample" }))).toMatch(/foreign key/);
    // A sale can't be moved, either.
    const { trades } = schema;
    const trade = await saleOf(demo, "sample");
    expect(await dbError(db().update(trades).set({ environment: "live" }).where(eq(trades.id, trade.id)))).toMatch(/foreign key|evidence/);
    // Proof from Solana belongs to live trades only.
    const { saleVerifications } = schema;
    expect(await dbError(db().insert(saleVerifications).values({ ...demo.scope, tradeId: trade.id, signature: trade.signature, outcome: "verified", reason: null, programs: [] } as never))).toMatch(/./);
  });
});

describe("sample transactions can't appear in live receipts", () => {
  let live: Trail;
  let demo: Trail;
  const trailOf = async (environment: Environment) => {
    const w = await makeWallet(environment);
    await sell(w, usd(100), t(0), environment === "live" ? { signature: bs58.encode(Buffer.from(randomUUID() + randomUUID()).subarray(0, 64)) } : {});
    await fund(w, usd(50), t(5));
    return (await findTrailByPurchase(w.scope, (await buy(w, usd(20), t(10))).id))!;
  };
  beforeEach(async () => {
    [live, demo] = [await trailOf("live"), await trailOf("demo")];
  });
  const show = (trail: Trail) => toPublicReceipt({ number: "TRZ-1", createdAt: t(20), note: null, walletAddress: "x", trail, privacy: DEFAULT_PRIVACY });

  it("shows records from one environment, each labelled with its own evidence", () => {
    const [a, b] = [show(live), show(demo)];
    expect([a.environment, a.purchase.evidence, a.sales[0]!.evidence, a.fundings[0]!.evidence]).toEqual(["live", "reported_vibed", "verified_solana", "confirmed_vibed"]);
    expect([b.environment, b.purchase.evidence, b.sales[0]!.evidence, b.fundings[0]!.evidence]).toEqual(["demo", "sample", "sample", "sample"]);
  });
  it.each([
    ["a sample sale", () => ({ ...live, sales: demo.sales })],
    ["a sample card funding", () => ({ ...live, fundings: demo.fundings })],
    ["a sale relabelled as live but still sample", () => ({ ...live, sales: demo.sales.map((s) => ({ ...s, environment: "live" as const })) })],
    ["a live sale that was never verified", () => ({ ...live, sales: live.sales.map((s) => ({ ...s, evidence: "unable_to_verify" as const })) })],
    ["a live sale in a demo receipt", () => ({ ...demo, sales: live.sales })],
  ])("refuses to show %s", (_, mixed) => {
    expect(() => show(mixed())).toThrow(/don't belong in its environment/);
  });
  it("doesn't let a live session make a receipt from a demo purchase, even its own", async () => {
    const { browser } = await signIn();
    await browser.call(setEnvironment, { environment: "demo" });
    expect((await browser.call(history)).status).toBe(200);
    const [trail] = await listTrails(scopeOf(await sessionOf(browser)));
    await browser.call(setEnvironment, { environment: "live" });
    expect((await browser.call(createReceipt, { trailId: trail!.id })).status).toBe(404);
    const { receipts } = schema;
    expect(await db().select().from(receipts).where(and(eq(receipts.trailId, trail!.id), eq(receipts.environment, "live")))).toEqual([]);
  });
});
