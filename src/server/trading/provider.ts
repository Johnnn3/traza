import type { Environment } from "@/lib/evidence";

/** Statuses of a trade whose outcome isn't final yet. */
export const TRADE_IN_FLIGHT = ["signed", "submitted", "confirmed"] as const;

export type TokenInfo = {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  description: string | null;
  /** Price of one whole token in 1e-12 USDC, or null when the provider has none. */
  pricePico: bigint | null;
};

export type Quote = {
  usdcMicro: bigint;
  /** Worst accepted outcome after slippage. Null when the provider doesn't say. */
  minUsdcMicro: bigint | null;
  slippageBps: number | null;
  networkFeeLamports: bigint | null;
  expiresAt: Date;
};

export type TradeOrder = {
  tradeId: string;
  walletId: string;
  walletAddress: string;
  side: "sell" | "buy";
  mint: string;
  tokenAmount: bigint;
  quotedUsdcMicro: bigint;
};

/**
 * What the provider knows the order by. Adapters should include it in every
 * answer: when the response to a submission is lost, this is the only way TRAZA
 * learns the transaction signature, and a live sale can't be verified without it.
 */
export type OrderReferences = { ref?: string; signature?: string };

export type TradeState =
  /** The provider is certain it never received this order. */
  | { state: "not_found" }
  | (OrderReferences &
      (
        | { state: "submitted" }
        | { state: "confirmed"; at: Date }
        | { state: "finalized"; at: Date; netUsdcMicro: bigint; tokenAmount: bigint }
        | { state: "failed"; reason: string }
      ));

export type Preparation =
  /** The user's wallet must sign this base64 transaction before submission. */
  | { kind: "wallet_signature"; transaction: string }
  /** Nothing for the user to sign. */
  | { kind: "none" };

export interface TradingProvider {
  readonly id: string;
  readonly environment: Environment;
  searchTokens(query: string): Promise<TokenInfo[]>;
  getHoldings(wallet: { walletId: string; address: string }): Promise<{ usdcMicro: bigint; tokens: Record<string, bigint> }>;
  getQuote(input: { side: "sell" | "buy"; mint: string; tokenAmount: bigint }): Promise<Quote>;
  prepare(order: TradeOrder): Promise<Preparation>;
  /**
   * Must be idempotent on `order.tradeId`. Throws ProviderRejectedError when
   * the order was definitely not accepted; any other error means "unknown".
   */
  submit(order: TradeOrder, options: { signedTransaction?: string; simulate?: string }): Promise<{ ref: string; signature: string | null }>;
  getStatus(input: { tradeId: string; ref: string | null }): Promise<TradeState>;
}

/** A definitive "no" from a provider. The message is shown to the user. */
export class ProviderRejectedError extends Error {}
