import type { CardKind, CardStatus } from "@/lib/cards";
import type { Environment } from "@/lib/evidence";
import type { PaymentEvent } from "../payments/events";

export type CardSnapshot = {
  ref: string;
  status: CardStatus;
  /** Null until the provider shows it. A card that can be used always has it. */
  last4: string | null;
  currency: string;
  /** Null when the provider doesn't report a balance. */
  balanceMicro: bigint | null;
  /** When that balance was true. */
  balanceAsOf: Date;
};

/** What someone chose for a card they don't have yet. */
export type NewCard = {
  kind: CardKind;
  /** Handed on to the provider. Never stored or logged. */
  phone?: string;
};

/** Which card money is for: one that exists, or one the provider makes once it has been paid. */
export type FundingTarget = { ref: string; kind: CardKind | null } | { issue: NewCard };

export type FundingQuote = {
  /** Amount to be credited to the card. */
  creditMicro: bigint;
  /** Everything on top of that. */
  feeMicro: bigint;
  /** The part of the fee that is the price of a new card. Always shown on its own, and zero when no card is bought. */
  issueFeeMicro: bigint;
  /** Human description of how the rest of the fee was worked out. */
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
  | ({
      ref?: string;
      /** The provider's id for the card this money is for. The first payment for a new card is how TRAZA learns it. */
      cardRef?: string;
    } & (
      /** The provider is certain that nothing has been paid so far. */
      | { state: "awaiting_payment" }
      | { state: "processing" }
      /** The provider can't say yet. Reservations must stay in place. */
      | { state: "unknown" }
      | { state: "confirmed"; at: Date; creditedMicro: bigint; feeMicro: bigint }
      /** Definitely not credited, and the provider never received the money or has already sent it back. */
      | { state: "failed"; reason: string }
      /** Not credited, but the provider has the money. `receivedMicro` is null when it doesn't say how much. */
      | { state: "unresolved"; reason: string; receivedMicro: bigint | null }
    ));

/** Something on a card's own list that TRAZA doesn't apply, because the provider doesn't say enough about it. */
export type UnclearTransaction = { ref: string; status: string; amountMicro: bigint | null; at: Date | null };

interface AnyCardsProvider {
  readonly id: string;
  readonly environment: Environment;
  readonly canFreeze: boolean;
  /** Kinds of card it makes when asked. Empty when everyone is given a card from the start. */
  readonly issues: readonly CardKind[];
  getCard(input: { walletId: string; ref: string }): Promise<CardSnapshot>;
  setFrozen(input: { walletId: string; ref: string; frozen: boolean }): Promise<void>;
  quoteFunding(creditMicro: bigint, target: FundingTarget): Promise<FundingQuote>;
  /** `since` is when the funding started, for adapters that ask less often as time goes by. */
  getFundingStatus(input: { fundingId: string; ref: string | null; since: Date }): Promise<FundingState>;
  /** For providers that have to be asked what happened on a card. */
  listTransactions?(input: { ref: string }): Promise<{ events: PaymentEvent[]; unclear: UnclearTransaction[] }>;
}

/** TRAZA asks for the load, and the provider takes the money itself. */
export interface RequestedFundings extends AnyCardsProvider {
  openPayment?: undefined;
  /**
   * Must be idempotent on `fundingId`. Throws ProviderRejectedError when the
   * request was definitely not accepted; any other error means "unknown".
   */
  fund(input: { fundingId: string; walletId: string; cardRef: string; creditMicro: bigint; feeMicro: bigint; simulate?: string }): Promise<{ ref: string }>;
}

/** The person pays the provider, which then loads the card, or makes it first. */
export interface PaidFundings extends AnyCardsProvider {
  /**
   * Opening a payment moves no money, so it comes before anything is reserved,
   * and its exact price is what gets reserved. Repeating a `key` must not
   * charge anyone twice.
   */
  openPayment(input: { key: string; walletId: string; creditMicro: bigint; target: FundingTarget }): Promise<FundingQuote & { ref: string; expiresAt: Date }>;
}

export type CardsProvider = RequestedFundings | PaidFundings;
