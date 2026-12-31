import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FundingState } from "@/server/cards/provider";
import type { TradeState } from "@/server/trading/provider";
import type { Session } from "@/server/auth/service";
import { quoteFunding, startFunding, syncFunding } from "@/server/cards/service";
import { closeDb, db, schema } from "@/server/db";
import { recordSaleProceeds, reverseFunding } from "@/server/money-trail/engine";
import { reconcile } from "@/server/money-trail/ledger";
import { getSummary, getWalletCheck } from "@/server/money-trail/queries";
import { WRAPPED_SOL_MINT } from "@/server/solana/programs";
import { syncTrade } from "@/server/trading/service";
import { recordVerification } from "@/server/verification/solana";
import { ALERT_AFTER_FAILURES, reconcileWallet } from "@/server/wallet/reconcile";
import { MAX_TRANSACTIONS } from "@/server/wallet/solana-source";
import { bucket, fund, lot, makeTrade, makeWallet, slices, usd, type TestWallet } from "./helpers/factory";
import { FakeChain, fixture, newAddress, newSignature, type Fixture } from "./helpers/solana";

process.env.ENABLED_ENVIRONMENTS = "demo,live";
process.env.SOLANA_RPC_URL = "https://rpc.example/key";

/** Stand-ins for Vibed, which TRAZA has no documentation for. Everything on the Solana side is the real code. */
const provider = vi.hoisted(() => ({ trades: new Map<string, unknown>(), fundings: new Map<string, unknown>(), fund: async (): Promise<{ ref: string }> => ({ ref: "" }) }));
vi.mock("@/server/providers", async (original) => {
  const real = await original<typeof import("@/server/providers")>();
  const trading = { id: "test", environment: "live", getStatus: async ({ tradeId }: { tradeId: string }) => provider.trades.get(tradeId) ?? { state: "not_found" } };
  const cards = {
    id: "test",
    environment: "live",
    issues: [],
    quoteFunding: async (creditMicro: bigint) => ({ creditMicro, feeMicro: 0n, issueFeeMicro: 0n, feeDescription: "No fee" }),
    fund: () => provider.fund(),
    getFundingStatus: async ({ fundingId }: { fundingId: string }) => provider.fundings.get(fundingId) ?? { state: "processing" },
    getCard: async () => ({ ref: "x", last4: "0000", currency: "USD", status: "active", balanceMicro: 0n, balanceAsOf: new Date() }),
  };
  return {
    ...real,
    tradingProvider: (e: Parameters<typeof real.tradingProvider>[0]) => (e === "live" ? trading : real.tradingProvider(e)),
    cardsProvider: (e: Parameters<typeof real.cardsProvider>[0]) => (e === "live" ? cards : real.cardsProvider(e)),
  };
});

let w: TestWallet;
let chain: FakeChain;
beforeEach(async () => {
  w = await makeWallet("live");
  chain = new FakeChain();
  vi.stubGlobal("fetch", chain.fetch);
  provider.fund = async () => ({ ref: `load-${randomUUID()}` });
  return async () => expect(await reconcile(w.scope)).toEqual([]);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await closeDb();
});

const minutesAgo = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - n * 60_000);
const session = (): Session => ({ ...w.scope, id: randomUUID(), userId: w.userId, address: w.address, hasVerifiedWallet: true, expiresAt: new Date(Date.now() + 60_000) });
const outflows = () => db().select().from(schema.walletOutflows).where(eq(schema.walletOutflows.walletId, w.scope.walletId)).orderBy(asc(schema.walletOutflows.occurredAt));
const ledger = () => db().select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.walletId, w.scope.walletId)).orderBy(asc(schema.ledgerEntries.seq));
const audits = async (action: string) => (await db().select().from(schema.auditLogs).where(eq(schema.auditLogs.walletId, w.scope.walletId))).filter((a) => a.action === action);

describe("a live sale", () => {
  /** An order for the sale in a fixture, made by this wallet just before the transaction. */
  async function order(f: Fixture, over: Partial<typeof schema.trades.$inferInsert> = {}) {
    // SOL is recognised by its mint. Any other token gets a mint of its own, so tests don't share a record.
    const mint = f.mint === WRAPPED_SOL_MINT ? f.mint : newAddress();
    const sale: Fixture = JSON.parse(JSON.stringify(f).replaceAll(f.wallet, w.address).replaceAll(f.mint ?? "-", mint));
    const signature = newSignature();
    sale.result.transaction.signatures[0] = signature;
    const trade = await makeTrade(w, 1n, new Date(), { mint, status: "submitted", evidence: "pending", actualUsdcMicro: null, finalizedAt: null, tokenAmount: 10n ** 18n, signature, ...over });
    const says = (state: object) => provider.trades.set(trade.id, { signature, ...state } as TradeState);
    says({ state: "finalized", at: new Date(), netUsdcMicro: 999_000_000n, tokenAmount: 5n });
    return { trade, sale, signature, says, sync: () => syncTrade(w.scope, trade.id) };
  }
  const verifications = (tradeId: string) => db().select().from(schema.saleVerifications).where(eq(schema.saleVerifications.tradeId, tradeId)).orderBy(asc(schema.saleVerifications.seq));
  const proceeds = async (tradeId: string) => (await db().select().from(schema.saleProceeds).where(eq(schema.saleProceeds.tradeId, tradeId)))[0];

  it("is recorded with what Solana shows, not with what the provider says", async () => {
    const o = await order(fixture("cpmm-direct"));
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ status: "finalized", evidence: "verified_solana", actualUsdcMicro: 12_816_772n, actualTokenAmount: 29_261_854_349n });
    expect(await proceeds(o.trade.id)).toMatchObject({ evidence: "verified_solana", netUsdcMicro: 12_816_772n });
    expect(await verifications(o.trade.id)).toMatchObject([{ outcome: "verified", signature: o.signature, venues: ["Raydium CPMM"], netUsdcMicro: 12_816_772n }]);
  });
  it("stays open while Solana can't answer, and is settled when it can", async () => {
    const o = await order(fixture("cpmm-direct"));
    for (let i = 0; i < 3; i++) expect((await o.sync()).status).toBe("submitted");
    chain.override = (method) => (method === "getTransaction" ? new Response("", { status: 429 }) : undefined);
    expect((await o.sync()).status).toBe("submitted");
    expect(await proceeds(o.trade.id)).toBeUndefined();
    chain.override = () => undefined;
    chain.add(o.sale.result, []);
    expect((await o.sync()).evidence).toBe("verified_solana");
    // One row for each different answer, not one for each time it was asked.
    expect((await verifications(o.trade.id)).map((v) => v.reason)).toEqual(["not_found", "rate_limited", null]);
  });
  it("keeps a transaction that isn't provably a sale out of every attribution", async () => {
    const o = await order(fixture("liquidity-withdrawal"));
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ status: "finalized", evidence: "unable_to_verify" });
    expect(await verifications(o.trade.id)).toMatchObject([{ outcome: "ambiguous", reason: "no_recognised_swap" }]);
    expect((await getSummary(w.scope)).sales).toMatchObject({ unused: 0n, unverified: 999_000_000n });
    chain.open(w.address, usd(5000));
    const review = await quoteFunding(session(), usd(100));
    expect(review).toMatchObject({ attributedMicro: 0n, balance: { status: "reconciled" } });
  });
  it.each(["sol-round-trip", "sol-round-trip-with-change", "sol-round-trip-jupiter"])("never turns SOL that was bought and sold in one transaction into proceeds that can fund a card (%s)", async (name) => {
    const o = await order(fixture(name));
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ status: "finalized", evidence: "unable_to_verify" });
    expect(await verifications(o.trade.id)).toMatchObject([{ outcome: "rejected", reason: "token_not_sold", netUsdcMicro: null, tokenAmount: null }]);
    expect((await getSummary(w.scope)).sales).toMatchObject({ unused: 0n, unverified: 999_000_000n });
    // The wallet can hold plenty of USDC. Still none of a card load is put down to this "sale".
    chain.open(w.address, usd(5000));
    expect(await quoteFunding(session(), usd(100))).toMatchObject({ attributedMicro: 0n, balance: { status: "reconciled" } });
    const funding = await startFunding(session(), { amountMicro: usd(100), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    expect((await slices(funding.id)).map((s) => s.saleProceedsId)).toEqual([null]);
  });
  it.each([["clmm-wrapped-sol", 657_832_624n], ["native-sol", 81_542n]])("still counts a genuine sale of SOL (%s)", async (name, netUsdcMicro) => {
    const o = await order(fixture(name));
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ status: "finalized", evidence: "verified_solana", actualUsdcMicro: netUsdcMicro });
    expect(await proceeds(o.trade.id)).toMatchObject({ evidence: "verified_solana", netUsdcMicro });
  });
  it("fails a trade whose transaction failed", async () => {
    const o = await order(fixture("failed"));
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ status: "failed", failureReason: expect.stringContaining("failed on Solana") });
    expect(await proceeds(o.trade.id)).toBeUndefined();
  });
  it("picks up a signature that a lost response never delivered, and refuses a second one", async () => {
    const o = await order(fixture("cpmm-direct"), { signature: null, status: "signed" });
    chain.add(o.sale.result, []);
    expect(await o.sync()).toMatchObject({ evidence: "verified_solana", signature: o.signature });

    const other = await order(fixture("cpmm-direct"));
    other.says({ state: "submitted", signature: newSignature() });
    await expect(other.sync()).rejects.toThrow(/second reference/);
  });
});

describe("USDC in a live wallet", () => {
  /** A verified sale that paid into the wallet's USDC account. */
  async function sold(micro: bigint, at: Date, account = chain.open(w.address)) {
    const trade = await makeTrade(w, micro, at);
    const sale = await recordSaleProceeds(w.scope, trade.id);
    chain.accounts.get(account)!.amount += micro;
    chain.slot += 10;
    await db().transaction((tx) => recordVerification(tx, w.scope, trade.id, newSignature(), { outcome: "verified", reason: null, netUsdcMicro: micro, tokenAmount: 1n, at, slot: chain.slot, venues: ["Jupiter"], usdcAccounts: [account] }));
    return { sale, account };
  }
  const check = () => reconcileWallet(w.scope, "requested");
  const elsewhere = () => chain.open(newAddress());

  it("confirms proceeds the wallet still holds", async () => {
    await sold(usd(100), minutesAgo(60));
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: usd(100), unusedMicro: usd(100), attributableMicro: usd(100) });
  });

  it("notices a transfer out, records it, and leaves earlier entries alone", async () => {
    const a = await sold(usd(40), minutesAgo(60));
    const b = await sold(usd(60), minutesAgo(50), a.account);
    const before = await ledger();
    const signature = chain.transfer(a.account, elsewhere(), usd(55), minutesAgo(10));
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: usd(45), attributableMicro: usd(45) });
    // Earliest sale first.
    expect(await lot(a.sale.id)).toEqual(bucket({ withdrawn: usd(40) }));
    expect(await lot(b.sale.id)).toEqual(bucket({ available: usd(45), withdrawn: usd(15) }));
    expect(await outflows()).toMatchObject([{ ref: signature, kind: "external", amountMicro: usd(55), fromProceedsMicro: usd(55), occurredAt: minutesAgo(10) }]);
    const after = await ledger();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => [e.type, e.amountMicro])).toEqual([["withdraw", usd(40)], ["withdraw", usd(15)]]);
    expect(await audits("wallet.proceeds_withdrawn")).toMatchObject([{ entityType: "wallet_balance_check", detail: { withdrawnMicro: `${usd(55)}` } }]);
    // Looking again finds nothing new.
    await check();
    expect(await ledger()).toHaveLength(after.length);
  });

  it("doesn't turn a later deposit back into sale proceeds", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    chain.transfer(account, elsewhere(), usd(80), minutesAgo(30));
    await check();
    chain.transfer(chain.open(newAddress(), usd(500)), account, usd(500), minutesAgo(5));
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: usd(520), attributableMicro: usd(20) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(20), withdrawn: usd(80) }));
  });

  it("attributes a card funding only to proceeds that are still there", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    chain.accounts.get(account)!.amount += usd(200); // USDC that was never sale proceeds.
    chain.transfer(account, elsewhere(), usd(70), minutesAgo(1));
    // Nobody has looked since the transfer. The funding does.
    const funding = await startFunding(session(), { amountMicro: usd(50), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    expect((await slices(funding.id)).map((s) => [s.saleProceedsId, s.amountMicro])).toEqual([[sale.id, usd(30)], [null, usd(20)]]);
    expect(funding.balanceCheckId).not.toBeNull();
  });

  it("attributes nothing while the balance can't be read, and says so", async () => {
    const { sale } = await sold(usd(100), minutesAgo(60));
    await check();
    chain.override = () => new TypeError("fetch failed");
    expect(await quoteFunding(session(), usd(50))).toMatchObject({ attributedMicro: 0n, balance: { status: "unavailable", reason: "unreachable" } });
    // Someone who reviewed a fully attributed funding isn't given an unattributed one instead.
    const input = { amountMicro: usd(50), expectedFeeMicro: 0n, idempotencyKey: randomUUID() };
    await expect(startFunding(session(), { ...input, expectedAttributedMicro: usd(50) })).rejects.toMatchObject({ code: "conflict" });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(100) }));
    const funding = await startFunding(session(), { ...input, expectedAttributedMicro: 0n });
    expect((await slices(funding.id)).map((s) => s.saleProceedsId)).toEqual([null]);
    // The last known balance stays visible with its own date, but confirms nothing.
    expect(await getWalletCheck(w.scope, usd(100))).toMatchObject({ status: "unavailable", balanceMicro: usd(100), confirmedMicro: null });
  });

  it.each([
    ["a node that has fallen behind", () => { chain.lagSeconds = 600; }, "node_behind"],
    ["a node that hasn't seen the latest sale", () => { chain.slot -= 100; }, "node_behind"],
    ["an error instead of an answer", () => { chain.override = (m) => (m === "getTokenAccountsByOwner" ? { error: { code: -32603, message: "" } } : undefined); }, "rpc_error"],
    ["an answer for another wallet", () => { chain.override = (m) => (m === "getTokenAccountsByOwner" ? { result: { context: { slot: chain.slot }, value: [{ pubkey: "x", account: { data: { parsed: { info: { mint: "y", owner: "z", state: "initialized", tokenAmount: { amount: "1" } } } } } }] } } : undefined); }, "malformed_response"],
  ])("doesn't trust %s", async (_, damage, reason) => {
    await sold(usd(100), minutesAgo(60));
    damage();
    expect(await check()).toMatchObject({ status: "unavailable", reason, attributableMicro: 0n });
    expect(await outflows()).toHaveLength(0);
  });

  it("doesn't count frozen USDC", async () => {
    const { account } = await sold(usd(100), minutesAgo(60));
    chain.accounts.get(account)!.frozen = true;
    expect(await check()).toMatchObject({ balanceMicro: 0n, attributableMicro: 0n });
  });

  it("follows an account that was closed after the sale", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    chain.transfer(account, elsewhere(), usd(100), minutesAgo(10));
    chain.accounts.delete(account);
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: 0n, attributableMicro: 0n });
    expect(await lot(sale.id)).toEqual(bucket({ withdrawn: usd(100) }));
    expect(await outflows()).toMatchObject([{ kind: "external", amountMicro: usd(100) }]);
  });

  it("records a shortage even when no transaction explains it", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    chain.accounts.get(account)!.amount = usd(25);
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(25) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(25), withdrawn: usd(75) }));
    expect(await outflows()).toHaveLength(0);
    expect(await audits("wallet.proceeds_withdrawn")).toMatchObject([{ detail: { unmatchedMicro: `${usd(75)}` } }]);
  });

  it("reads a busy wallet over several checks, attributing nothing until it has caught up", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(600));
    const shop = elsewhere();
    const count = MAX_TRANSACTIONS + 20;
    for (let i = 0; i < count; i++) chain.transfer(account, shop, 1_000_000n, minutesAgo(500 - i));
    expect(await check()).toMatchObject({ status: "incomplete", reason: "catching_up", attributableMicro: 0n });
    expect(await outflows()).toHaveLength(MAX_TRANSACTIONS);
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(100 - count) });
    expect(await outflows()).toHaveLength(count);
    expect((await lot(sale.id)).withdrawn).toBe(usd(count));
  });

  it("keeps what it read when the node stops answering halfway", async () => {
    const { account } = await sold(usd(100), minutesAgo(600));
    const shop = elsewhere();
    const signatures = Array.from({ length: 12 }, (_, i) => chain.transfer(account, shop, 1_000_000n, minutesAgo(500 - i)));
    chain.override = (method, [target]) => (method === "getTransaction" && signatures.indexOf(target as string) >= 5 ? new Response("", { status: 429 }) : undefined);
    expect(await check()).toMatchObject({ status: "incomplete", reason: "rate_limited", attributableMicro: 0n });
    expect(await outflows()).toHaveLength(5);
    chain.override = () => undefined;
    chain.calls = [];
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(88) });
    expect(chain.calls.filter((c) => c.method === "getTransaction")).toHaveLength(7);
  });

  it("recognises USDC spent on a token purchase through TRAZA", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const signature = chain.transfer(account, elsewhere(), usd(30), new Date());
    const trade = await makeTrade(w, usd(30), new Date(), { side: "buy", status: "submitted", evidence: "pending", quotedUsdcMicro: usd(30), actualUsdcMicro: null, finalizedAt: null, signature });
    // Gone from the wallet, but not yet from the recorded proceeds: it must not be offered again.
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(70) });
    expect(await outflows()).toMatchObject([{ kind: "trade", tradeId: trade.id, fromProceedsMicro: 0n }]);
    provider.trades.set(trade.id, { state: "finalized", at: new Date(), netUsdcMicro: usd(30), tokenAmount: 1n } satisfies TradeState);
    await syncTrade(w.scope, trade.id);
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(70), redeployed: usd(30) }));
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(70) });
  });

  it("holds back money a card funding is about to take, then recognises the debit", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const debit = newSignature();
    provider.fund = async () => ({ ref: debit });
    const funding = await startFunding(session(), { amountMicro: usd(40), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    expect(await check()).toMatchObject({ status: "reconciled", unusedMicro: usd(60), attributableMicro: usd(60) });
    const tx = chain.transactions.get(chain.transfer(account, elsewhere(), usd(40)))!;
    // The provider gave the debit's signature as its reference.
    const listed = [...chain.history.values()].flat().filter((s) => s.signature === tx.transaction.signatures[0]);
    chain.transactions.set(debit, tx);
    for (const s of listed) s.signature = debit;
    provider.fundings.set(funding.id, { state: "confirmed", at: new Date(), creditedMicro: usd(40), feeMicro: 0n } satisfies FundingState);
    await syncFunding(w.scope, funding.id);
    expect(await outflows()).toMatchObject([{ kind: "card_funding", fundingId: funding.id, fromProceedsMicro: 0n }]);
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(60), allocated: usd(40) }));
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(60) });
  });

  it("doesn't guess while an unexplained outflow might belong to a funding in progress", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const funding = await startFunding(session(), { amountMicro: usd(40), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    chain.transfer(account, elsewhere(), usd(41));
    expect(await check()).toMatchObject({ status: "incomplete", reason: "operation_in_progress", attributableMicro: 0n });
    expect(await outflows()).toHaveLength(0);
    // The provider confirms the exact amounts it took, and the two match.
    provider.fundings.set(funding.id, { state: "confirmed", at: new Date(), creditedMicro: usd(40), feeMicro: usd(1) } satisfies FundingState);
    await syncFunding(w.scope, funding.id);
    expect(await outflows()).toMatchObject([{ kind: "card_funding", amountMicro: usd(41), fromProceedsMicro: 0n }]);
    // $1 more left than was reserved, so $1 of the recorded proceeds isn't there any more.
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(59), allocated: usd(40), withdrawn: usd(1) }));
  });

  it("recognises a payment that arrived short at the provider, and doesn't count it as a transfer as well", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const funding = await startFunding(session(), { amountMicro: usd(40), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    chain.transfer(account, elsewhere(), usd(25));
    expect(await check()).toMatchObject({ status: "incomplete", reason: "operation_in_progress" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    provider.fundings.set(funding.id, { state: "unresolved", reason: "Too little arrived.", receivedMicro: usd(25) } satisfies FundingState);
    expect((await syncFunding(w.scope, funding.id)).status).toBe("unresolved");
    log.mockRestore();
    expect(await outflows()).toMatchObject([{ kind: "card_funding", fundingId: funding.id, amountMicro: usd(25), fromProceedsMicro: 0n }]);
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(75), unresolved: usd(25) }));
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: usd(75), unusedMicro: usd(75), attributableMicro: usd(75) });
  });

  it("never writes off, or waits for, money that the provider holds", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const funding = await startFunding(session(), { amountMicro: usd(40), expectedFeeMicro: 0n, idempotencyKey: randomUUID() });
    chain.transfer(account, elsewhere(), usd(40));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    provider.fundings.set(funding.id, { state: "unresolved", reason: "The card wasn't credited.", receivedMicro: usd(40) } satisfies FundingState);
    await syncFunding(w.scope, funding.id);
    log.mockRestore();
    // No refund was promised, so a shortage isn't explained away as one that is on its way.
    chain.accounts.get(account)!.amount -= usd(10);
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: usd(50), attributableMicro: usd(50) });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(50), withdrawn: usd(10), unresolved: usd(40) }));
    // An empty wallet takes everything that was still in it, and nothing else.
    chain.transfer(account, elsewhere(), usd(50));
    expect(await check()).toMatchObject({ status: "reconciled", balanceMicro: 0n, attributableMicro: 0n });
    expect(await lot(sale.id)).toEqual(bucket({ withdrawn: usd(60), unresolved: usd(40) }));
  });

  it("waits for returned money instead of writing it off", async () => {
    const { sale, account } = await sold(usd(100), minutesAgo(60));
    const funding = await fund(w, usd(100), minutesAgo(30));
    chain.transfer(account, elsewhere(), usd(100), minutesAgo(31));
    await check();
    await reverseFunding(w.scope, { fundingId: funding.id, amountMicro: usd(100), provider: "test", providerRef: randomUUID(), reason: "Returned", evidence: "confirmed_vibed", occurredAt: new Date() });
    expect(await check()).toMatchObject({ status: "shortfall", reason: "return_in_transit", unusedMicro: usd(100), attributableMicro: 0n });
    expect(await lot(sale.id)).toEqual(bucket({ available: usd(100) }));
    chain.transfer(chain.open(newAddress(), usd(100)), account, usd(100));
    expect(await check()).toMatchObject({ status: "reconciled", attributableMicro: usd(100) });
  });

  it("alerts an operator once when a wallet stays unreadable", async () => {
    await sold(usd(100), minutesAgo(60));
    chain.override = () => new Response("", { status: 429 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < ALERT_AFTER_FAILURES + 2; i++) await check();
    const alerts = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("wallet_not_reconciled"));
    log.mockRestore();
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(alerts[0]!)).toMatchObject({ entityId: w.scope.walletId, detail: { status: "unavailable", reason: "rate_limited" } });
    expect(alerts[0]).not.toContain(w.address);
  });
});
