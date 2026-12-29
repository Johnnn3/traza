import { describe, expect, it } from "vitest";
import { evaluateSale, USDC_MINT, type ParsedTransaction } from "@/server/verification/solana";

const wallet = "Seller";
const mint = "TokenMint";
const bal = (m: string, amount: string, owner = wallet) => ({ mint: m, owner, uiTokenAmount: { amount } });
const tx = (meta: Partial<NonNullable<ParsedTransaction["meta"]>> = {}, signer = true): ParsedTransaction => ({
  blockTime: 1_767_000_000,
  meta: {
    err: null,
    fee: 5000,
    preBalances: [1_000_000],
    postBalances: [995_000],
    preTokenBalances: [bal(mint, "500"), bal(USDC_MINT, "10")],
    postTokenBalances: [bal(mint, "200"), bal(USDC_MINT, "99"), bal(USDC_MINT, "777", "Pool")],
    ...meta,
  },
  transaction: { message: { accountKeys: [{ pubkey: wallet, signer }] } },
});

describe("Solana sale check", () => {
  it("reads net proceeds from the wallet's own balance changes", () => {
    expect(evaluateSale(tx(), { wallet, mint })).toMatchObject({ ok: true, netUsdcMicro: 89n, tokenAmount: 300n });
  });
  it.each([
    ["not_found", null],
    ["failed_on_chain", tx({ err: { InstructionError: [0, "x"] } })],
    ["wallet_did_not_sign", tx({}, false)],
    ["no_usdc_received", tx({ postTokenBalances: [bal(mint, "200"), bal(USDC_MINT, "10")] })],
    ["token_not_sold", tx({ postTokenBalances: [bal(mint, "500"), bal(USDC_MINT, "99")] })],
  ])("reports %s", (reason, input) => expect(evaluateSale(input, { wallet, mint })).toEqual({ ok: false, reason }));
  it("measures native SOL sales without counting the network fee", () => {
    const sol = "So11111111111111111111111111111111111111112";
    const input = tx({ preBalances: [1_000_000], postBalances: [595_000], preTokenBalances: [], postTokenBalances: [bal(USDC_MINT, "50")] });
    expect(evaluateSale(input, { wallet, mint: sol })).toMatchObject({ ok: true, tokenAmount: 400_000n });
  });
});
