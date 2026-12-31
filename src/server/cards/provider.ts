import type { Environment } from "@/lib/evidence";

export type CardSnapshot = { ref: string; last4: string; currency: string; status: "active" | "frozen" | "closed"; balanceMicro: bigint };

export type FundingQuote = {
  /** Amount to be credited to the card. */
  creditMicro: bigint;
  feeMicro: bigint;
  /** Human description of how the fee was worked out. */
  feeDescription: string;
};

/**
 * Adapters should include `ref` in every answer, in case the response to the
 * original request was lost. If the provider reveals the Solana transaction
 * that took the USDC, that signature is the best reference to use: balance
 * checks then recognise the debit. Otherwise they match it by exact amount.
 */
export type FundingState =
  /** The provider is certain it never received this request. */
  | { state: "not_found" }
  | ({ ref?: string } & (
      | { state: "processing" }
      /** The provider can't say yet. Reservations must stay in place. */
      | { state: "unknown" }
      | { state: "confirmed"; at: Date; creditedMicro: bigint; feeMicro: bigint }
      /** Definitely not credited, and the provider never received the money or has already sent it back. */
      | { state: "failed"; reason: string }
      /** Not credited, but the provider has the money. `receivedMicro` is null when it doesn't say how much. */
      | { state: "unresolved"; reason: string; receivedMicro: bigint | null }
    ));

export interface CardsProvider {
  readonly id: string;
  readonly environment: Environment;
  readonly canFreeze: boolean;
  getCard(input: { walletId: string; ref: string }): Promise<CardSnapshot>;
  setFrozen(input: { walletId: string; ref: string; frozen: boolean }): Promise<void>;
  quoteFunding(creditMicro: bigint): Promise<FundingQuote>;
  /**
   * Must be idempotent on `fundingId`. Throws ProviderRejectedError when the
   * request was definitely not accepted; any other error means "unknown".
   */
  fund(input: { fundingId: string; walletId: string; cardRef: string; creditMicro: bigint; feeMicro: bigint; simulate?: string }): Promise<{ ref: string }>;
  getFundingStatus(input: { fundingId: string; ref: string | null }): Promise<FundingState>;
}
