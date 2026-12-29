import { config } from "../config";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112";

type TokenBalance = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
/** The parts of a `getTransaction` (jsonParsed) result the check needs. */
export type ParsedTransaction = {
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
  } | null;
  transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } };
};

export type SaleCheck =
  | { ok: true; netUsdcMicro: bigint; tokenAmount: bigint; at: Date }
  | { ok: false; reason: "not_found" | "failed_on_chain" | "wallet_did_not_sign" | "no_usdc_received" | "token_not_sold" | "no_block_time" };

const tokenDelta = (meta: NonNullable<ParsedTransaction["meta"]>, owner: string, mint: string) => {
  const total = (list: TokenBalance[] | null | undefined) =>
    (list ?? []).filter((b) => b.owner === owner && b.mint === mint).reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
  return total(meta.postTokenBalances) - total(meta.preTokenBalances);
};

/** Establishes from balance changes alone that `wallet` sold `mint` for USDC. */
export function evaluateSale(tx: ParsedTransaction | null, expected: { wallet: string; mint: string }): SaleCheck {
  if (!tx?.meta) return { ok: false, reason: "not_found" };
  const { meta } = tx;
  if (meta.err !== null) return { ok: false, reason: "failed_on_chain" };
  const keys = tx.transaction.message.accountKeys;
  const index = keys.findIndex((k) => k.pubkey === expected.wallet);
  if (index < 0 || !keys[index]!.signer) return { ok: false, reason: "wallet_did_not_sign" };

  const netUsdcMicro = tokenDelta(meta, expected.wallet, USDC_MINT);
  if (netUsdcMicro <= 0n) return { ok: false, reason: "no_usdc_received" };

  let sold = -tokenDelta(meta, expected.wallet, expected.mint);
  if (expected.mint === WRAPPED_SOL_MINT) {
    // Native SOL moves through lamports. The fee payer's network fee isn't part of the sale.
    const lamports = BigInt(meta.preBalances[index] ?? 0) - BigInt(meta.postBalances[index] ?? 0) - (index === 0 ? BigInt(meta.fee) : 0n);
    sold += lamports;
  }
  if (sold <= 0n) return { ok: false, reason: "token_not_sold" };
  if (!tx.blockTime) return { ok: false, reason: "no_block_time" };
  return { ok: true, netUsdcMicro, tokenAmount: sold, at: new Date(tx.blockTime * 1000) };
}

/**
 * Looks the transaction up at `finalized` commitment. Returns null when the
 * check couldn't be performed at all, which is different from failing it.
 */
export async function verifySaleOnSolana(input: { signature: string; wallet: string; mint: string }): Promise<SaleCheck | null> {
  const { solanaRpcUrl } = config();
  if (!solanaRpcUrl) return null;
  try {
    const res = await fetch(solanaRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: [input.signature, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }],
      }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: ParsedTransaction | null; error?: unknown };
    if (body.error || body.result === undefined) return null;
    return evaluateSale(body.result, input);
  } catch {
    return null;
  }
}
