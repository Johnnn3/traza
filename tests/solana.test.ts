import { afterEach, describe, expect, it, vi } from "vitest";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@/server/solana/programs";
import { evaluateSale, isInconclusive, type ExpectedSale } from "@/server/verification/solana";
import { FakeChain, fixture, newAddress, transferOf, type Fixture } from "./helpers/solana";

const expected = (f: Fixture, over: Partial<ExpectedSale> = {}): ExpectedSale => ({
  signature: f.result.transaction.signatures[0]!,
  wallet: f.wallet,
  mint: f.mint ?? WRAPPED_SOL_MINT,
  orderedAmount: 10n ** 30n,
  notBefore: new Date((f.result.blockTime ?? 0) * 1000 - 60_000),
  ...over,
});
const check = (f: Fixture, over?: Partial<ExpectedSale>) => evaluateSale(f.result, expected(f, over));
const keyOf = (f: Fixture, index: number) => f.result.transaction.message.accountKeys[index]!.pubkey;
/** The wallet's recorded balance of a mint, before or after. */
const balance = (f: Fixture, side: "preTokenBalances" | "postTokenBalances", mint = USDC_MINT) =>
  f.result.meta![side]!.find((b) => b.owner === f.wallet && b.mint === mint)!;
const add = (b: { uiTokenAmount: { amount: string } }, amount: bigint) => { b.uiTokenAmount.amount = `${BigInt(b.uiTokenAmount.amount) + amount}`; };

describe("genuine sales", () => {
  it.each([
    ["clmm-single-hop", 5_388_069_085n, 4_229_568n, ["Raydium CLMM"]],
    ["cpmm-direct", 29_261_854_349n, 12_816_772n, ["Raydium CPMM"]],
    ["orca-direct", 9_782_702_233n, 596_920_919n, ["Orca Whirlpools"]],
    ["jupiter-shared-accounts", 979_245_347n, 4_363_726n, ["Jupiter"]],
    ["jupiter-multi-hop", 370_633_731_053n, 53_593_460n, ["Jupiter"]],
    ["native-sol", 1_337_526n, 81_542n, ["Jupiter"]],
    ["native-sol-partly-paid-on", 400_043_474n, 153_468n, ["Jupiter"]],
    ["clmm-wrapped-sol", 10_531_628_010n, 657_832_624n, ["Raydium CLMM"]],
  ])("verifies %s", (name, tokenAmount, netUsdcMicro, venues) => {
    const f = fixture(name);
    const sale = check(f);
    expect(sale).toMatchObject({ outcome: "verified", reason: null, tokenAmount, netUsdcMicro, venues, slot: f.result.slot });
    // The same figure, reached separately: what the wallet's USDC balance really changed by.
    const held = (side: "preTokenBalances" | "postTokenBalances") =>
      f.result.meta![side]!.filter((b) => b.owner === f.wallet && b.mint === USDC_MINT).reduce((n, b) => n + BigInt(b.uiTokenAmount.amount), 0n);
    expect(held("postTokenBalances") - held("preTokenBalances")).toBe(netUsdcMicro);
    expect(sale.outcome === "verified" && sale.at.getTime()).toBe(f.result.blockTime! * 1000);
    expect(sale.outcome === "verified" && sale.usdcAccounts).toHaveLength(1);
  });
});

describe("transactions that aren't the sale they look like", () => {
  it("rejects one that failed on chain", () => {
    expect(check(fixture("failed"))).toEqual({ outcome: "rejected", reason: "failed_on_chain" });
  });
  it("doesn't take a closed liquidity position for a sale of its NFT", () => {
    expect(check(fixture("liquidity-withdrawal"))).toEqual({ outcome: "ambiguous", reason: "no_recognised_swap" });
  });
  it("doesn't take a relayer's fee for a sale", () => {
    expect(check(fixture("relayer-paid-in-usdc"))).toEqual({ outcome: "ambiguous", reason: "unexplained_usdc" });
  });
  it("doesn't verify a sale whose first leg it can't recognise, as either token", () => {
    const f = fixture("unrecognised-first-leg");
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "swap_does_not_match" });
    expect(check(f, { mint: WRAPPED_SOL_MINT })).toEqual({ outcome: "ambiguous", reason: "other_tokens_moved" });
  });

  it("doesn't take two unrelated transfers for a sale, even with exactly a sale's balances", () => {
    const f = fixture("cpmm-direct");
    const transfers = f.result.meta!.innerInstructions!.flatMap((g) => g.instructions).filter((i) => i.parsed?.type.startsWith("transfer"));
    f.result.transaction.message.instructions = transfers.map((i) => ({ ...i, stackHeight: null }));
    f.result.meta!.innerInstructions = [];
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "no_recognised_swap" });
  });
  it("doesn't let someone else's swap in the same transaction vouch for them", () => {
    const f = fixture("cpmm-direct");
    const group = f.result.meta!.innerInstructions!.find((g) => g.instructions.length)!;
    const own = group.instructions.map((i) => ({ ...i, stackHeight: null }));
    // The swap still runs, but between accounts that aren't the wallet's.
    group.instructions = own.map((i) => transferOf({ source: newAddress(), destination: newAddress(), authority: newAddress(), amount: 5n, mint: String(i.parsed!.info.mint) }, 2));
    f.result.transaction.message.instructions.push(...own);
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "unexplained_usdc" });
  });
  it("doesn't count USDC that arrives beside a real swap", () => {
    const f = fixture("clmm-single-hop");
    const usdcAccount = keyOf(f, balance(f, "postTokenBalances").accountIndex);
    f.result.transaction.message.instructions.push(transferOf({ source: newAddress(), destination: usdcAccount, authority: newAddress(), amount: 1_000_000n }));
    add(balance(f, "postTokenBalances"), 1_000_000n);
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "unexplained_usdc" });
  });
  it("notices balances that the transfers don't explain", () => {
    const f = fixture("clmm-single-hop");
    add(balance(f, "postTokenBalances"), 1n);
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "amounts_disagree" });
  });

  it("only recognises known swap programs, and only their swap instructions", () => {
    const f = fixture("cpmm-direct");
    const swap = f.result.transaction.message.instructions.find((i) => i.programId.startsWith("CPMM"))!;
    const { programId, data } = swap;
    swap.programId = newAddress();
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "no_recognised_swap" });
    swap.programId = programId;
    expect(check(f).outcome).toBe("verified");
    swap.data = `2${data!.slice(1)}`; // Another instruction of the same program.
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "no_recognised_swap" });
  });
  it("only accepts the real USDC mint", () => {
    const f = fixture("clmm-single-hop");
    f.result = JSON.parse(JSON.stringify(f.result).replaceAll(USDC_MINT, newAddress()));
    expect(check(f)).toEqual({ outcome: "rejected", reason: "no_usdc_received" });
  });

  it("requires the wallet to have signed", () => {
    const f = fixture("clmm-single-hop");
    f.result.transaction.message.accountKeys.find((k) => k.pubkey === f.wallet)!.signer = false;
    expect(check(f)).toEqual({ outcome: "rejected", reason: "wallet_did_not_sign" });
    expect(check(fixture("clmm-single-hop"), { wallet: newAddress() })).toEqual({ outcome: "rejected", reason: "wallet_did_not_sign" });
  });
  it("requires the tokens to have moved on the wallet's own authority", () => {
    const f = fixture("clmm-single-hop");
    const sold = f.result.meta!.innerInstructions!.flatMap((g) => g.instructions).find((i) => i.parsed?.info.authority === f.wallet)!;
    sold.parsed!.info.authority = newAddress();
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "not_authorised_by_wallet" });
  });
  it("refuses token accounts that change owner", () => {
    const arrived = fixture("clmm-single-hop");
    balance(arrived, "preTokenBalances").owner = newAddress();
    expect(check(arrived)).toEqual({ outcome: "ambiguous", reason: "account_changed_hands" });

    const f = fixture("clmm-single-hop");
    const account = keyOf(f, balance(f, "postTokenBalances").accountIndex);
    f.result.transaction.message.instructions.push({ programId: transferOf({ source: "", destination: "", authority: "", amount: 0n }).programId, parsed: { type: "setAuthority", info: { account, authorityType: "accountOwner", newAuthority: newAddress() } } });
    expect(check(f)).toEqual({ outcome: "ambiguous", reason: "account_changed_hands" });
  });

  it("compares the transaction with the order", () => {
    const f = fixture("clmm-single-hop");
    expect(check(f, { orderedAmount: 5_388_069_085n }).outcome).toBe("verified");
    expect(check(f, { orderedAmount: 5_388_069_084n })).toEqual({ outcome: "ambiguous", reason: "more_than_ordered" });
    expect(check(f, { notBefore: new Date(f.result.blockTime! * 1000 + 1) })).toEqual({ outcome: "rejected", reason: "before_order" });
    expect(check(f, { mint: newAddress() })).toEqual({ outcome: "rejected", reason: "token_not_sold" });
  });
});

describe("SOL bought and sold in the same transaction", () => {
  const NOT_SOLD = { outcome: "rejected", reason: "token_not_sold" };
  /** Changes how much SOL an account ends up with. */
  const adjust = (f: Fixture, account: string, lamports: bigint) => {
    f.result.meta!.postBalances![f.result.transaction.message.accountKeys.findIndex((k) => k.pubkey === account)]! += Number(lamports);
  };
  /** Pays wrapped SOL into the wallet's own account from outside the swap, as an exchange TRAZA doesn't recognise would. */
  const buy = (f: Fixture, amount: bigint) => {
    const held = balance(f, "postTokenBalances", WRAPPED_SOL_MINT);
    const account = keyOf(f, held.accountIndex);
    f.result.transaction.message.instructions.unshift(transferOf({ source: newAddress(), destination: account, authority: newAddress(), amount, mint: WRAPPED_SOL_MINT }));
    for (const g of f.result.meta!.innerInstructions!) g.index++;
    add(held, amount);
    adjust(f, account, amount);
  };

  const real: [string, bigint, string][] = [
    ["sol-round-trip", 370_818_922n, "Raydium CLMM"],
    ["sol-round-trip-with-change", 568_676_586n, "Raydium CLMM"],
    ["sol-round-trip-jupiter", 236_175n, "Jupiter"],
  ];
  it.each(real)("isn't a sale: %s, taken from mainnet", (name, passedOn, venue) => {
    expect(check(fixture(name))).toEqual(NOT_SOLD);
    // Only this rule stands in the way. Had the wallet itself given up that SOL, the same swap would be a sale.
    const given = fixture(name);
    adjust(given, given.wallet, -passedOn);
    expect(check(given)).toMatchObject({ outcome: "verified", tokenAmount: passedOn, venues: [venue] });
  });

  /** Real sales, with the SOL that was sold and what the wallet paid in fees on top. */
  const sales: [string, bigint, bigint][] = [["orca-direct", 9_782_702_233n, 119_221n], ["clmm-wrapped-sol", 10_531_628_010n, 15_000n], ["native-sol", 1_337_526n, 0n], ["native-sol-partly-paid-on", 400_043_474n, 0n]];
  it.each(sales)("isn't a sale when all, half or a little of the SOL in %s came from elsewhere", (name, sold, fees) => {
    // SOL can reach a wallet without any instruction that says so. The balances still show it.
    const received = (lamports: bigint) => {
      const f = fixture(name);
      adjust(f, f.wallet, lamports);
      return check(f);
    };
    for (const lamports of [sold + fees, sold, sold / 2n + fees, fees + 1n]) expect(received(lamports)).toEqual(NOT_SOLD);
    // Exactly as much given up as sold is still a sale.
    expect(received(fees)).toMatchObject({ outcome: "verified", tokenAmount: sold });
  });
  it.each(["orca-direct", "clmm-wrapped-sol"])("isn't a sale when the SOL in %s was bought as wrapped SOL, before or after the swap", (name) => {
    const { tokenAmount } = check(fixture(name)) as { tokenAmount: bigint };
    for (const bought of [tokenAmount * 2n, tokenAmount, tokenAmount / 10n]) {
      const f = fixture(name);
      buy(f, bought);
      expect(check(f)).toEqual(NOT_SOLD);
      f.result.transaction.message.instructions.push(f.result.transaction.message.instructions.shift()!);
      for (const g of f.result.meta!.innerInstructions!) g.index--;
      expect(check(f)).toEqual(NOT_SOLD);
    }
  });
  it("doesn't count SOL the wallet only moved to an account of its own, or SOL someone else gave up", () => {
    const f = fixture("clmm-wrapped-sol");
    const wrapped = balance(f, "postTokenBalances", WRAPPED_SOL_MINT);
    // The wallet wraps as much SOL as it sells: it still holds it, so the real sale stays one.
    const { tokenAmount } = check(f) as { tokenAmount: bigint };
    adjust(f, f.wallet, -tokenAmount);
    adjust(f, keyOf(f, wrapped.accountIndex), tokenAmount);
    add(wrapped, tokenAmount);
    expect(check(f)).toMatchObject({ outcome: "verified", tokenAmount });
    // And it doesn't make up for SOL that was bought.
    buy(f, tokenAmount);
    expect(check(f)).toEqual(NOT_SOLD);
    adjust(f, f.result.transaction.message.accountKeys.find((k) => k.pubkey !== f.wallet)!.pubkey, -tokenAmount);
    expect(check(f)).toEqual(NOT_SOLD);
  });

  it("doesn't count SOL left in an account the wallet opened along the way", () => {
    const f = fixture("native-sol");
    const { preBalances, postBalances, postTokenBalances } = f.result.meta!;
    // The wallet's own SOL went into the new account. What was sold came from somewhere else.
    const accountIndex = f.result.transaction.message.accountKeys.push({ pubkey: newAddress(), signer: false }) - 1;
    preBalances!.push(0);
    postBalances!.push(1_337_526);
    postTokenBalances!.push({ accountIndex, mint: WRAPPED_SOL_MINT, owner: f.wallet, uiTokenAmount: { amount: "1337526" } });
    expect(check(f)).toEqual(NOT_SOLD);
  });
  it("doesn't mistake a wrapped account that is closed after a real sale for SOL given up or received", () => {
    const f = fixture("clmm-wrapped-sol");
    const { accountIndex } = balance(f, "postTokenBalances", WRAPPED_SOL_MINT);
    const { postBalances, postTokenBalances } = f.result.meta!;
    adjust(f, f.wallet, BigInt(postBalances![accountIndex]!));
    postBalances![accountIndex] = 0;
    f.result.meta!.postTokenBalances = postTokenBalances!.filter((b) => b.accountIndex !== accountIndex);
    expect(check(f)).toMatchObject({ outcome: "verified", tokenAmount: 10_531_628_010n });
  });

  it("can't be ruled out without the SOL balances, so nothing is concluded", () => {
    const MISSING = { outcome: "incomplete", reason: "missing_data" };
    for (const side of ["preBalances", "postBalances"] as const) {
      const recorded = fixture("native-sol").result.meta![side]!;
      for (const value of [undefined, null, [], recorded.slice(1), recorded.map(() => 0.5), recorded.map(() => 2 ** 53)]) {
        const f = fixture("native-sol");
        f.result.meta![side] = value;
        expect(check(f), `${side}: ${value?.length} of ${value?.[0]}`).toEqual(MISSING);
      }
    }
    // The balance of an account that isn't the wallet's can be too large for a number to hold exactly. It isn't needed.
    const f = fixture("native-sol");
    f.result.meta!.preBalances![f.result.transaction.message.accountKeys.findIndex((k) => !k.signer)] = 2 ** 60;
    expect(check(f).outcome).toBe("verified");
  });
  it("is no concern for other tokens, which are judged as before", () => {
    const f = fixture("clmm-single-hop");
    delete f.result.meta!.preBalances;
    delete f.result.meta!.postBalances;
    expect(check(f)).toEqual(check(fixture("clmm-single-hop")));
  });
});

describe("missing data never becomes a verdict", () => {
  const cases: [string, (f: Fixture) => void, string][] = [
    ["no metadata", (f) => { f.result.meta = null; }, "missing_data"],
    ["no inner instructions", (f) => { f.result.meta!.innerInstructions = null; }, "missing_data"],
    ["no balances from before", (f) => { delete f.result.meta!.preTokenBalances; }, "missing_data"],
    ["no balances from after", (f) => { delete f.result.meta!.postTokenBalances; }, "missing_data"],
    ["a balance without its owner", (f) => { delete f.result.meta!.postTokenBalances![0]!.owner; }, "missing_data"],
    ["no call depth for a nested swap", (f) => { for (const g of f.result.meta!.innerInstructions!) for (const i of g.instructions) i.stackHeight = null; }, "missing_data"],
    ["no block time", (f) => { f.result.blockTime = null; }, "no_block_time"],
    ["no success or error status", (f) => { delete f.result.meta!.err; }, "malformed_response"],
    ["another transaction's signature", (f) => { f.result.transaction.signatures[0] = "somebody-elses"; }, "malformed_response"],
  ];
  it.each(cases)("%s", (_, damage, reason) => {
    const f = fixture("clmm-single-hop");
    const order = expected(f);
    damage(f);
    const v = evaluateSale(f.result, order);
    expect(v).toEqual({ outcome: "incomplete", reason });
    expect(isInconclusive(v)).toBe(true);
  });
  it("treats a transaction the node doesn't have as unanswered, not as proof there was none", () => {
    const v = evaluateSale(null, expected(fixture("clmm-single-hop")));
    expect(v).toEqual({ outcome: "unavailable", reason: "not_found" });
    expect(isInconclusive(v)).toBe(true);
  });
  it("only asks again when that could change the answer", () => {
    for (const outcome of ["verified", "rejected", "ambiguous"] as const) expect(isInconclusive({ outcome })).toBe(false);
  });
});

describe("asking a Solana node", () => {
  const RPC = "https://rpc.example/key";
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  /** Fresh modules each time, because the configuration and the network check are both remembered. */
  const ask = async (chain: FakeChain, url = RPC) => {
    vi.resetModules();
    vi.stubEnv("SOLANA_RPC_URL", url);
    vi.stubGlobal("fetch", chain.fetch);
    const { verifySaleOnSolana } = await import("@/server/verification/solana");
    const f = fixture("clmm-single-hop");
    chain.transactions.set(f.result.transaction.signatures[0]!, f.result);
    return verifySaleOnSolana(expected(f));
  };
  const only = (method: string, answer: ReturnType<FakeChain["override"]>) => {
    const chain = new FakeChain();
    chain.override = (m) => (m === method ? answer : undefined);
    return chain;
  };

  it("asks for the finalized transaction, in every current format", async () => {
    const chain = new FakeChain();
    expect((await ask(chain)).outcome).toBe("verified");
    expect(chain.calls.map((c) => c.method)).toEqual(["getGenesisHash", "getTransaction"]);
    expect(chain.calls[1]!.params[1]).toEqual({ commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 1 });
  });
  it("refuses an endpoint for another network without looking at the transaction", async () => {
    const chain = only("getGenesisHash", { result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
    expect(await ask(chain)).toEqual({ outcome: "unavailable", reason: "wrong_network" });
    expect(chain.calls).toHaveLength(1);
  });
  it.each([
    ["a transaction format it can't return", { error: { code: -32015, message: "" } }, "incomplete", "unsupported_version"],
    ["a rate limit", new Response("", { status: 429 }), "unavailable", "rate_limited"],
    ["a node that is behind", { error: { code: -32016, message: "" } }, "unavailable", "node_behind"],
    ["pruned history", { error: { code: -32011, message: "" } }, "unavailable", "history_unavailable"],
    ["another RPC error", { error: { code: -32603, message: "" } }, "unavailable", "rpc_error"],
    ["a page that isn't JSON", new Response("<html>"), "incomplete", "malformed_response"],
    ["a gateway error", new Response("bad gateway", { status: 502 }), "unavailable", "rpc_error"],
    ["no connection", new TypeError("fetch failed"), "unavailable", "unreachable"],
    ["no answer in time", new DOMException("", "TimeoutError"), "unavailable", "timeout"],
  ])("reports %s as such", async (_, answer, outcome, reason) => {
    expect(await ask(only("getTransaction", answer as ReturnType<FakeChain["override"]>))).toEqual({ outcome, reason });
  });
  it("says so when no endpoint is configured", async () => {
    const chain = new FakeChain();
    expect(await ask(chain, "")).toEqual({ outcome: "unavailable", reason: "not_configured" });
    expect(chain.calls).toHaveLength(0);
  });
});
