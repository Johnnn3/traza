import { randomUUID } from "node:crypto";
import bs58 from "bs58";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Session } from "@/server/auth/service";
import { closeDb, db, schema } from "@/server/db";
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAMS, USDC_MINT, WRAPPED_SOL_MINT } from "@/server/solana/programs";
import { decodeTransaction } from "@/server/solana/wire";
import type { Preparation, TradeOrder } from "@/server/trading/provider";
import { confirmTrade } from "@/server/trading/service";
import { dbError, makeTrade, makeWallet, type TestWallet } from "./helpers/factory";
import { keypair } from "./helpers/http";
import { FakeChain, newAddress, newSignature, transferOf, type RawInstruction } from "./helpers/solana";
import { buildTransaction, u64, type Draft, type Step } from "./helpers/transaction";

process.env.ENABLED_ENVIRONMENTS = "demo,live";
process.env.SOLANA_RPC_URL = "https://rpc.example/key";

/* No provider that needs a wallet signature is connected yet. This stand-in
 * hands out whatever a test tells it to; every check it meets is the real one. */
type Submission = { order: TradeOrder; signedTransaction?: string };
const provider = vi.hoisted(() => ({
  prepare: async (): Promise<unknown> => ({ kind: "none" }),
  submit: async (): Promise<{ ref: string; signature: string | null }> => ({ ref: "ref", signature: null }),
  submitted: [] as unknown[],
}));
vi.mock("@/server/providers", async (original) => {
  const real = await original<typeof import("@/server/providers")>();
  const trading = {
    id: "test",
    environment: "live",
    prepare: () => provider.prepare(),
    submit: (order: TradeOrder, options: object) => {
      provider.submitted.push({ order, ...options });
      return provider.submit();
    },
  };
  return { ...real, tradingProvider: (e: Parameters<typeof real.tradingProvider>[0]) => (e === "live" ? trading : real.tradingProvider(e)) };
});

const SYSTEM = "11111111111111111111111111111111";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const [TOKEN, TOKEN_2022] = TOKEN_PROGRAMS as [string, string];
const POOL = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const ORDERED = 5_000_000n;
const MINIMUM = 95_000_000n;
const RECEIVED = 100_000_000n;

let owner: ReturnType<typeof keypair>;
let w: TestWallet;
let chain: FakeChain;
let log: MockInstance<typeof console.error>;
/** The accounts a sale touches. */
let a: { mint: string; tokens: string; usdc: string; pool: string; poolTokens: string; poolUsdc: string; stranger: string };

beforeEach(async () => {
  owner = keypair();
  w = await makeWallet("live", undefined, owner.address);
  chain = new FakeChain();
  vi.stubGlobal("fetch", chain.fetch);
  log = vi.spyOn(console, "error").mockImplementation(() => {});
  a = { mint: newAddress(), tokens: newAddress(), usdc: newAddress(), pool: newAddress(), poolTokens: newAddress(), poolUsdc: newAddress(), stranger: newAddress() };
  provider.submitted.length = 0;
  provider.submit = async () => ({ ref: `ref-${randomUUID()}`, signature: null });
  return () => log.mockRestore();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await closeDb();
});

const session = (over: Partial<Session> = {}): Session => ({ ...w.scope, id: randomUUID(), userId: w.userId, address: w.address, hasVerifiedWallet: true, expiresAt: new Date(Date.now() + 60_000), ...over });
const submissions = () => provider.submitted as Submission[];
const alerts = () => log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);

/* ---------- what a provider hands over ---------- */

const open = (mint = USDC_MINT, account = a.usdc, forWhom = owner.address, tag = 1): Step => ({
  programId: ASSOCIATED_TOKEN_PROGRAM,
  accounts: [owner.address, account, forWhom, mint, SYSTEM, TOKEN],
  data: Buffer.of(tag),
});
const swap = (over: { amount?: bigint; minimum?: bigint; to?: string } = {}): Step => ({
  programId: POOL,
  accounts: [owner.address, a.pool, a.tokens, over.to ?? a.usdc, a.poolTokens, a.poolUsdc],
  data: Buffer.concat([Buffer.from("8fbe5adac41e33de", "hex"), u64(over.amount ?? ORDERED), u64(over.minimum ?? MINIMUM)]),
});
const honestSteps = (): Step[] => [
  { programId: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.of(2), Buffer.from([0x40, 0x0d, 0x03, 0])]) },
  { programId: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.of(3), u64(50_000n)]) },
  open(),
  swap(),
];
const honest = (over: Partial<Draft> = {}): Draft => ({ version: 1, signers: [owner.address], steps: honestSteps(), blockhash: newAddress(), ...over });

/* ---------- what it would do ---------- */

type Outcome = { sold?: bigint; received?: bigint; paidTo?: string; lamports?: bigint; inner?: RawInstruction[]; others?: { account: string; mint: string; owner: string; pre: bigint; post: bigint }[] };
/** The answer of a node simulating `draft`, in the shape a mainnet node gives. */
const outcome = (transaction: string, { sold = ORDERED, received = RECEIVED, paidTo = a.usdc, lamports = 5_000n, inner = [], others = [] }: Outcome = {}, lookedUp: string[] = []) => {
  const { keys, instructions } = decodeTransaction(transaction);
  const all = [...keys, ...lookedUp];
  const changes = [
    { account: a.tokens, mint: a.mint, owner: owner.address, pre: ORDERED * 3n, post: ORDERED * 3n - sold },
    { account: a.poolTokens, mint: a.mint, owner: a.pool, pre: 10n ** 12n, post: 10n ** 12n + sold },
    { account: a.poolUsdc, mint: USDC_MINT, owner: a.pool, pre: 10n ** 12n, post: 10n ** 12n - received },
    { account: paidTo, mint: USDC_MINT, owner: paidTo === a.usdc ? owner.address : a.stranger, pre: 0n, post: received },
    ...others,
  ];
  const list = (side: "pre" | "post") => changes.map((c) => ({ accountIndex: all.indexOf(c.account), mint: c.mint, owner: c.owner, uiTokenAmount: { amount: `${c[side]}` } }));
  const wallet = 3_000_000_000;
  return {
    err: null,
    fee: 5_000,
    preBalances: all.map((_, i) => (i === 0 ? wallet : 2_039_280)),
    postBalances: all.map((_, i) => (i === 0 ? wallet - Number(lamports) : 2_039_280)),
    preTokenBalances: list("pre"),
    postTokenBalances: list("post"),
    loadedAddresses: { writable: lookedUp, readonly: [] },
    innerInstructions: [
      {
        index: instructions.findIndex((i) => i.programId === POOL),
        instructions: [
          transferOf({ source: a.tokens, destination: a.poolTokens, authority: owner.address, amount: sold, mint: a.mint }, 2),
          transferOf({ source: a.poolUsdc, destination: paidTo, authority: a.pool, amount: received }, 2),
          ...inner,
        ],
      },
    ],
  };
};

/* ---------- a sale that has been quoted ---------- */

async function quoted(over: Partial<typeof schema.trades.$inferInsert> = {}) {
  const trade = await makeTrade(w, RECEIVED, new Date(), {
    status: "quoted", evidence: "pending", actualUsdcMicro: null, finalizedAt: null, tokenAmount: ORDERED, minUsdcMicro: MINIMUM, quoteExpiresAt: new Date(Date.now() + 60_000), ...over,
  });
  // A token has one record, whichever trade or test needed it first.
  const [known] = await db().select().from(schema.tokens).where(and(eq(schema.tokens.environment, "live"), eq(schema.tokens.mint, a.mint)));
  if (known) await db().update(schema.trades).set({ tokenId: known.id }).where(eq(schema.trades.id, trade.id));
  else await db().update(schema.tokens).set({ mint: a.mint }).where(eq(schema.tokens.id, trade.tokenId));
  return trade.id;
}
const stored = async (id: string) => (await db().select().from(schema.trades).where(eq(schema.trades.id, id)))[0]!;
const preparations = (id: string) => db().select().from(schema.tradePreparations).where(eq(schema.tradePreparations.tradeId, id));
const lastAudit = async (id: string) => (await db().select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, id)).orderBy(desc(schema.auditLogs.seq)).limit(1))[0];
const offers = (draft: Draft, ...cosigners: ReturnType<typeof keypair>[]) => {
  const transaction = buildTransaction(draft, ...cosigners);
  provider.prepare = async (): Promise<Preparation> => ({ kind: "wallet_signature", transaction });
  return transaction;
};
/** The provider prepares `draft`, a simulation shows `effect`, and the user presses Confirm. */
const ask = (id: string, draft: Draft, effect: Outcome = {}) => {
  offers(draft);
  chain.simulate = (t) => outcome(t, effect);
  return confirmTrade(session(), id, {});
};
/** A trade whose honest transaction is waiting for a signature. */
async function waiting(draft = honest()) {
  const id = await quoted();
  await ask(id, draft);
  return { id, draft, send: (signedTransaction: string) => confirmTrade(session(), id, { signedTransaction }) };
}

describe("before a wallet is asked to sign", () => {
  it.each(["legacy", 0, 1] as const)("offers an honest sale in version %s, exactly as the provider built it", async (version) => {
    const id = await quoted();
    const draft = honest({ version });
    const { signThis, trade } = await ask(id, draft);
    expect(signThis).toBe(buildTransaction(draft));
    expect(trade.status).toBe("quoted");
    expect(await preparations(id)).toMatchObject([{ transaction: signThis, environment: "live" }]);
    expect(chain.calls.map((c) => c.method)).toContain("simulateTransaction");
    expect(submissions()).toEqual([]);
  });

  it("reads accounts a lookup table stands for from the simulation", async () => {
    const id = await quoted();
    const lookedUp = [a.pool, a.poolTokens, a.poolUsdc];
    offers(honest({ version: 0, lookedUp }));
    chain.simulate = (t) => outcome(t, {}, lookedUp);
    expect((await confirmTrade(session(), id, {})).signThis).toBeTruthy();
  });

  it("accepts a co-signer that has already signed, and refuses one that still has to", async () => {
    const helper = keypair();
    const draft = honest({ signers: [owner.address, helper.address] });
    const id = await quoted();
    offers(draft, helper);
    chain.simulate = (t) => outcome(t);
    expect((await confirmTrade(session(), id, {})).signThis).toBeTruthy();
    offers(draft);
    await expect(confirmTrade(session(), id, {})).rejects.toThrow(/doesn't match the sale/);
    expect((await lastAudit(id))!.detail).toMatchObject({ reason: "someone_else_must_sign" });
  });

  const refusals: [string, string, () => Draft][] = [
    ["sends SOL to someone else", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: SYSTEM, accounts: [owner.address, a.stranger], data: Buffer.concat([Buffer.of(2, 0, 0, 0), u64(1n)]) }] })],
    ["sends tokens to someone else", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: TOKEN, accounts: [a.tokens, a.stranger, owner.address], data: Buffer.concat([Buffer.of(3), u64(1n)]) }] })],
    ["lets someone else spend tokens later", "unexpected_instruction", () => honest({ steps: [{ programId: TOKEN, accounts: [a.tokens, a.stranger, owner.address], data: Buffer.concat([Buffer.of(4), u64(ORDERED)]) }, ...honestSteps()] })],
    ["hands a token account to someone else", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: TOKEN, accounts: [a.tokens, owner.address], data: Buffer.concat([Buffer.of(6, 2, 1), Buffer.alloc(32, 5)]) }] })],
    ["closes a token account in someone else's favour", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: TOKEN, accounts: [a.usdc, a.stranger, owner.address], data: Buffer.of(9) }] })],
    ["closes a token account it didn't open", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: TOKEN, accounts: [a.usdc, owner.address, owner.address], data: Buffer.of(9) }] })],
    ["could be sent at any later time", "unexpected_instruction", () => honest({ steps: [{ programId: SYSTEM, accounts: [a.stranger, owner.address], data: Buffer.of(4, 0, 0, 0) }, ...honestSteps()] })],
    ["calls a program TRAZA doesn't know", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { programId: a.stranger, accounts: [owner.address], data: Buffer.from("hello") }] })],
    ["calls a known swap program to do something else", "unexpected_instruction", () => honest({ steps: [...honestSteps(), { ...swap(), data: Buffer.from("b712469c946da122", "hex") }] })],
    ["opens an account for someone else at the wallet's cost", "unexpected_instruction", () => honest({ steps: [open(USDC_MINT, a.stranger, a.stranger), ...honestSteps()] })],
    ["moves tokens between associated accounts", "unexpected_instruction", () => honest({ steps: [open(USDC_MINT, a.usdc, owner.address, 2), ...honestSteps()] })],
    ["has someone else pay the fee", "wallet_is_not_fee_payer", () => honest({ signers: [a.stranger, owner.address] })],
  ];
  it.each(refusals)("refuses a transaction that %s", async (_, reason, draft) => {
    const id = await quoted();
    await expect(ask(id, draft())).rejects.toMatchObject({ code: "provider_rejected", message: expect.stringMatching(/wasn't asked to sign.*Nothing was sent/) });
    expect(await preparations(id)).toEqual([]);
    expect((await stored(id)).status).toBe("quoted");
    expect(await lastAudit(id)).toMatchObject({ action: "trade.preparation_refused", detail: { reason } });
    expect(alerts()).toMatchObject([{ kind: "transaction_mismatch", entityId: id }]);
    // Its instructions already rule it out, so it isn't worth asking Solana about.
    expect(chain.calls).toEqual([]);
  });

  const outcomes: [string, string, () => Outcome][] = [
    ["pays the proceeds to someone else", "no_usdc_received", () => ({ paidTo: a.stranger })],
    ["pays less than the user's minimum", "below_minimum", () => ({ received: MINIMUM - 1n })],
    ["sells more than was ordered", "more_than_ordered", () => ({ sold: ORDERED + 1n })],
    ["also takes another token", "other_tokens_moved", () => ({ others: [{ account: a.stranger, mint: newAddress(), owner: owner.address, pre: 10n, post: 9n }] })],
    ["takes wrapped SOL on the way", "other_tokens_moved", () => ({ others: [{ account: a.stranger, mint: WRAPPED_SOL_MINT, owner: owner.address, pre: 10n, post: 9n }] })],
    ["costs more SOL than fees and rent explain", "costs_too_much_sol", () => ({ lamports: 20_000_001n })],
    ["approves a spender from inside the swap", "unexpected_token_instruction", () => ({ inner: [{ programId: TOKEN, parsed: { type: "approve", info: { source: a.tokens, delegate: a.stranger, owner: owner.address, amount: "1" } }, stackHeight: 2 }] })],
    ["runs a token instruction nobody can read", "unexpected_token_instruction", () => ({ inner: [{ programId: TOKEN_2022, data: "3Bxs", accounts: [], stackHeight: 2 }] })],
  ];
  it.each(outcomes)("refuses a transaction that %s, though its instructions look right", async (_, reason, effect) => {
    const id = await quoted();
    // Named in the transaction, so that the simulation has something to say about it.
    const steps = honestSteps().map((s) => (s.programId === POOL ? { ...s, accounts: [...s.accounts, a.stranger] } : s));
    await expect(ask(id, honest({ steps }), effect())).rejects.toMatchObject({ code: "provider_rejected" });
    expect(await preparations(id)).toEqual([]);
    expect(await lastAudit(id)).toMatchObject({ action: "trade.preparation_refused", detail: { reason } });
    expect(alerts()).toHaveLength(1);
  });

  it("allows wrapping exactly the SOL being sold, and nothing beyond it", async () => {
    const wrapped = newAddress();
    a.mint = WRAPPED_SOL_MINT;
    a.tokens = wrapped;
    const wrap = (lamports: bigint, to = wrapped, changeTo = owner.address): Step[] => [
      open(WRAPPED_SOL_MINT, wrapped),
      { programId: SYSTEM, accounts: [owner.address, to], data: Buffer.concat([Buffer.of(2, 0, 0, 0), u64(lamports)]) },
      { programId: TOKEN, accounts: [wrapped], data: Buffer.of(17) },
      open(),
      swap(),
      { programId: TOKEN, accounts: [wrapped, changeTo, owner.address], data: Buffer.of(9) },
    ];
    // The wrapped account is opened and closed along the way, so only its transfers show.
    const simulate = (lamports: bigint) => (t: string) => {
      const result = outcome(t, { lamports });
      const without = (list: typeof result.preTokenBalances) => list.filter((b) => b.owner !== owner.address || b.mint !== WRAPPED_SOL_MINT);
      const opened: RawInstruction = { programId: TOKEN, parsed: { type: "initializeAccount3", info: { account: wrapped, mint: WRAPPED_SOL_MINT, owner: owner.address } }, stackHeight: 2 };
      return { ...result, preTokenBalances: without(result.preTokenBalances), postTokenBalances: without(result.postTokenBalances), innerInstructions: [{ index: 0, instructions: [opened] }, ...result.innerInstructions] };
    };
    const id = await quoted();
    const tryWith = (steps: Step[], lamports = ORDERED + 5_000n) => {
      offers(honest({ steps }));
      chain.simulate = simulate(lamports);
      return confirmTrade(session(), id, {});
    };
    expect((await tryWith(wrap(ORDERED))).signThis).toBeTruthy();
    // Too much, to someone else, or with the change going to someone else.
    for (const [steps, program] of [[wrap(ORDERED + 1n), SYSTEM], [wrap(ORDERED, a.stranger), SYSTEM], [wrap(ORDERED, wrapped, a.stranger), TOKEN]] as const) {
      await expect(tryWith([...steps])).rejects.toMatchObject({ code: "provider_rejected" });
      expect((await lastAudit(id))!.detail).toMatchObject({ reason: "unexpected_instruction", program });
    }
    await expect(tryWith(wrap(ORDERED), ORDERED + 20_000_001n)).rejects.toMatchObject({ code: "provider_rejected" });
    expect((await lastAudit(id))!.detail).toMatchObject({ reason: "costs_too_much_sol" });
  });

  it("refuses what isn't a transaction, a sale without a minimum, and any purchase", async () => {
    const plain = async (over: Partial<typeof schema.trades.$inferInsert>, reason: string) => {
      const id = await quoted(over);
      await expect(ask(id, honest())).rejects.toMatchObject({ code: "provider_rejected" });
      expect((await lastAudit(id))!.detail).toMatchObject({ reason });
    };
    await plain({ minUsdcMicro: null }, "no_minimum");
    await plain({ side: "buy" }, "side_not_supported");
    const id = await quoted();
    provider.prepare = async () => ({ kind: "wallet_signature", transaction: "AAAA" });
    await expect(confirmTrade(session(), id, {})).rejects.toMatchObject({ code: "provider_rejected" });
    expect((await lastAudit(id))!.detail).toMatchObject({ reason: "unreadable" });
  });

  it("asks for a new quote when the price has moved, without blaming the provider", async () => {
    const id = await quoted();
    offers(honest());
    chain.simulate = (t) => ({ ...outcome(t), err: { InstructionError: [3, { Custom: 6005 }] } });
    await expect(confirmTrade(session(), id, {})).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/new quote/) });
    expect((await lastAudit(id))!.detail).toMatchObject({ reason: "would_fail" });
    expect(alerts()).toEqual([]);
  });

  it("never offers what it couldn't check", async () => {
    const id = await quoted();
    offers(honest());
    const unanswered = { code: "provider_unavailable", message: expect.stringMatching(/couldn't check.*Nothing was sent/) };
    // A node leaves out what it doesn't support, or answers null.
    const parts = ["preBalances", "postBalances", "preTokenBalances", "postTokenBalances", "innerInstructions"];
    for (const [part, value] of [["err", undefined], ...parts.flatMap((p) => [[p, undefined], [p, null]])] as [string, null | undefined][]) {
      chain.simulate = (t) => ({ ...outcome(t), [part]: value });
      await expect(confirmTrade(session(), id, {}), `${part}: ${value}`).rejects.toMatchObject(unanswered);
    }
    chain.simulate = (t) => outcome(t);
    for (const answer of [new Response("", { status: 429 }), new Error("offline"), { error: { code: -32602, message: "invalid transaction" } }]) {
      chain.override = (method) => (method === "simulateTransaction" ? answer : undefined);
      await expect(confirmTrade(session(), id, {})).rejects.toMatchObject(unanswered);
    }
    expect(await preparations(id)).toEqual([]);
    expect(alerts()).toEqual([]);
    // Solana answering again is enough to continue.
    chain.override = () => undefined;
    expect((await confirmTrade(session(), id, {})).signThis).toBeTruthy();
  });

  it("doesn't take another network's word for it", async () => {
    // Fresh modules, because TRAZA checks an endpoint's network only once.
    vi.resetModules();
    const { checkPrepared } = await import("@/server/trading/signing");
    chain.override = (method) => (method === "getGenesisHash" ? { result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" } : undefined);
    const order: TradeOrder = { tradeId: randomUUID(), walletId: w.scope.walletId, walletAddress: owner.address, side: "sell", mint: a.mint, tokenAmount: ORDERED, quotedUsdcMicro: RECEIVED };
    await expect(checkPrepared(buildTransaction(honest()), order, MINIMUM)).rejects.toMatchObject({ reason: "wrong_network" });
    expect(chain.calls.map((c) => c.method)).toEqual(["getGenesisHash"]);
  });
});

describe("what comes back from the wallet", () => {
  it.each(["legacy", 0, 1] as const)("is submitted once it's the prepared transaction with the wallet's signature, in version %s", async (version) => {
    const t = await waiting(honest({ version }));
    const signed = buildTransaction(t.draft, owner);
    const { trade } = await t.send(signed);
    expect(submissions()).toMatchObject([{ signedTransaction: signed, order: { walletAddress: owner.address, mint: a.mint, tokenAmount: ORDERED } }]);
    // The provider never said which transaction it was. TRAZA knows from the signature itself.
    expect(trade).toMatchObject({ status: "submitted", signature: bs58.encode(decodeTransaction(signed).signatures[0]!) });
  });

  const changes: [string, (d: Draft) => Draft][] = [
    ["sells a different amount", (d) => ({ ...d, steps: d.steps.with(-1, swap({ amount: ORDERED * 3n })) })],
    ["accepts a worse price", (d) => ({ ...d, steps: d.steps.with(-1, swap({ minimum: 1n })) })],
    ["pays someone else", (d) => ({ ...d, steps: d.steps.with(-1, swap({ to: a.stranger })) })],
    ["has an instruction added", (d) => ({ ...d, steps: [...d.steps, { programId: SYSTEM, accounts: [owner.address, a.stranger], data: Buffer.concat([Buffer.of(2, 0, 0, 0), u64(1_000_000n)]) }] })],
    ["has an instruction removed", (d) => ({ ...d, steps: d.steps.slice(1) })],
    ["has its instructions reordered", (d) => ({ ...d, steps: [d.steps[1]!, d.steps[0]!, ...d.steps.slice(2)] })],
    ["calls a different program", (d) => ({ ...d, steps: d.steps.with(-1, { ...swap(), programId: a.stranger }) })],
    ["has a different fee", (d) => ({ ...d, priorityFee: 9_000_000n })],
    ["has a different blockhash", (d) => ({ ...d, blockhash: newAddress() })],
    ["is in another format", (d) => ({ ...d, version: 0 })],
    ["has someone else paying", (d) => ({ ...d, signers: [a.stranger, owner.address] })],
  ];
  it.each(changes)("is refused when it %s", async (_, change) => {
    const t = await waiting();
    await expect(t.send(buildTransaction(change(t.draft), owner))).rejects.toMatchObject({ code: "validation", message: expect.stringMatching(/isn't the transaction TRAZA prepared.*wasn't sent, and nothing was sold/) });
    expect(submissions()).toEqual([]);
    expect(await stored(t.id)).toMatchObject({ status: "quoted", signature: null });
    expect(await lastAudit(t.id)).toMatchObject({ action: "trade.signature_refused", detail: { reason: "changed" } });
    // The honest one still goes through.
    expect((await t.send(buildTransaction(t.draft, owner))).trade.status).toBe("submitted");
  });

  it("is refused without this wallet's own signature over it", async () => {
    const t = await waiting();
    const elsewhere = buildTransaction({ ...t.draft, blockhash: newAddress() }, owner);
    const borrowed = Buffer.from(buildTransaction(t.draft), "base64");
    Buffer.from(elsewhere, "base64").subarray(-64).copy(borrowed, borrowed.length - 64);
    const forged = Buffer.from(buildTransaction(t.draft), "base64");
    Buffer.from(buildTransaction({ ...t.draft, signers: [keypair().address] }), "base64").copy(forged, forged.length - 64, 0, 64);
    for (const signed of [buildTransaction(t.draft), borrowed.toString("base64"), forged.toString("base64")]) {
      await expect(t.send(signed)).rejects.toMatchObject({ code: "validation", message: expect.stringMatching(/valid signature from your wallet/) });
      expect((await lastAudit(t.id))!.detail).toMatchObject({ reason: "bad_signature" });
    }
    await expect(t.send("AAAA")).rejects.toMatchObject({ code: "validation" });
    await expect(t.send(`${buildTransaction(t.draft, owner)}AAAA`)).rejects.toMatchObject({ code: "validation" });
    expect(submissions()).toEqual([]);
  });

  it("says so when a wallet has added its own safety checks", async () => {
    const t = await waiting();
    const guard: Step = { programId: LIGHTHOUSE, accounts: [owner.address], data: Buffer.from([6, 0, 1]) };
    await expect(t.send(buildTransaction({ ...t.draft, steps: [...t.draft.steps, guard, guard] }, owner))).rejects.toThrow(/added its own safety checks/);
    expect((await lastAudit(t.id))!.detail).toMatchObject({ reason: "wallet_added_checks" });
    // It isn't a way to smuggle anything else in.
    await expect(t.send(buildTransaction({ ...t.draft, steps: [...t.draft.steps.with(-1, swap({ to: a.stranger })), guard] }, owner))).rejects.toThrow(/isn't the transaction TRAZA prepared/);
    expect(submissions()).toEqual([]);
  });

  it("goes out with the co-signer's original signature, whatever the browser sent", async () => {
    const helper = keypair();
    const draft = honest({ signers: [owner.address, helper.address] });
    offers(draft, helper);
    chain.simulate = (t) => outcome(t);
    const id = await quoted();
    await confirmTrade(session(), id, {});
    await confirmTrade(session(), id, { signedTransaction: buildTransaction(draft, owner) }); // Without the helper's.
    expect(submissions()).toMatchObject([{ signedTransaction: buildTransaction(draft, owner, helper) }]);
  });

  it("only counts for the newest transaction prepared for the trade", async () => {
    const t = await waiting();
    const second = honest();
    await ask(t.id, second);
    expect(await preparations(t.id)).toHaveLength(2);
    await expect(t.send(buildTransaction(t.draft, owner))).rejects.toMatchObject({ code: "validation" });
    expect((await t.send(buildTransaction(second, owner))).trade.status).toBe("submitted");
  });

  it("is refused when TRAZA never asked for it, in live and in the demo", async () => {
    const id = await quoted();
    await expect(confirmTrade(session(), id, { signedTransaction: buildTransaction(honest(), owner) })).rejects.toMatchObject({ code: "validation" });
    expect((await lastAudit(id))!.detail).toMatchObject({ reason: "nothing_prepared" });
    // A transaction prepared for one trade doesn't work for another.
    const t = await waiting();
    const other = await quoted();
    await expect(confirmTrade(session(), other, { signedTransaction: buildTransaction(t.draft, owner) })).rejects.toMatchObject({ code: "validation" });

    const demo = await makeWallet("demo");
    const sample = await makeTrade(demo, 5n, new Date(), { status: "quoted", evidence: "pending", actualUsdcMicro: null, finalizedAt: null, quoteExpiresAt: new Date(Date.now() + 60_000) });
    const demoSession = session({ ...demo.scope, userId: demo.userId, address: demo.address });
    await expect(confirmTrade(demoSession, sample.id, { signedTransaction: buildTransaction(honest(), owner) })).rejects.toMatchObject({ code: "validation" });
    expect((await stored(sample.id)).status).toBe("quoted");
    expect(submissions()).toEqual([]);
  });

  it("is refused after the quote expires", async () => {
    const t = await waiting();
    await db().update(schema.trades).set({ quoteExpiresAt: new Date(Date.now() - 1) }).where(eq(schema.trades.id, t.id));
    await expect(t.send(buildTransaction(t.draft, owner))).rejects.toThrow(/quote expired/);
    expect((await stored(t.id)).status).toBe("expired");
    expect(submissions()).toEqual([]);
  });

  it("is submitted once, however many times it arrives", async () => {
    const t = await waiting();
    const signed = buildTransaction(t.draft, owner);
    const all = await Promise.all([1, 2, 3].map(() => t.send(signed)));
    await t.send(signed);
    expect(submissions()).toHaveLength(1);
    expect(new Set(all.map((r) => r.trade.id))).toEqual(new Set([t.id]));
  });

  it("can't settle two trades", async () => {
    const draft = honest();
    const first = await waiting(draft);
    await first.send(buildTransaction(draft, owner));
    const second = await waiting(draft);
    await expect(second.send(buildTransaction(draft, owner))).rejects.toThrow(/already belongs to another trade/);
    expect(submissions()).toHaveLength(1);
    expect((await stored(second.id)).status).toBe("quoted");
  });

  it("belongs to the wallet that owns the trade", async () => {
    const t = await waiting();
    const intruder = await makeWallet("live");
    const theirs = session({ ...intruder.scope, userId: intruder.userId, address: intruder.address });
    await expect(confirmTrade(theirs, t.id, { signedTransaction: buildTransaction(t.draft, owner) })).rejects.toMatchObject({ code: "not_found" });
    expect(submissions()).toEqual([]);
  });

  it("keeps its own signature on record when the provider reports another, and tells an operator", async () => {
    const t = await waiting();
    provider.submit = async () => ({ ref: "ref", signature: newSignature() });
    const signed = buildTransaction(t.draft, owner);
    expect((await t.send(signed)).trade).toMatchObject({ status: "submitted", signature: bs58.encode(decodeTransaction(signed).signatures[0]!) });
    expect(alerts()).toMatchObject([{ kind: "transaction_mismatch", entityId: t.id }]);

    const lost = await waiting();
    provider.submit = async () => { throw new Error("connection lost"); };
    // Nobody knows whether it was sent, but TRAZA knows exactly which transaction to look for.
    const maybeSent = buildTransaction(lost.draft, owner);
    expect((await lost.send(maybeSent)).trade).toMatchObject({ status: "signed", signature: bs58.encode(decodeTransaction(maybeSent).signatures[0]!) });
  });
});

it("keeps what wallets were asked to sign from being rewritten, or existing in the demo", async () => {
  const t = await waiting();
  const mine = eq(schema.tradePreparations.tradeId, t.id);
  expect(await dbError(db().update(schema.tradePreparations).set({ transaction: "x" }).where(mine))).toMatch(/append-only/);
  expect(await dbError(db().delete(schema.tradePreparations).where(mine))).toMatch(/append-only/);
  const demo = await makeWallet("demo");
  const sample = await makeTrade(demo, 5n, new Date());
  expect(await dbError(db().insert(schema.tradePreparations).values({ ...demo.scope, tradeId: sample.id, transaction: "x" }))).toMatch(/never_demo/);
});
