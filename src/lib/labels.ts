export type Tone = "good" | "info" | "warn" | "bad" | "note";

export const STATUS: Record<string, { label: string; tone: Tone }> = {
  quoted: { label: "Quoted", tone: "note" },
  signed: { label: "Signed", tone: "warn" },
  submitted: { label: "Submitted", tone: "warn" },
  finalized: { label: "Finalized", tone: "good" },
  expired: { label: "Quote expired", tone: "note" },
  awaiting_payment: { label: "Waiting for payment", tone: "warn" },
  reserved: { label: "Starting", tone: "warn" },
  processing: { label: "Processing", tone: "warn" },
  unknown: { label: "Checking outcome", tone: "warn" },
  confirmed: { label: "Confirmed", tone: "good" },
  completed: { label: "Completed", tone: "good" },
  pending: { label: "Pending", tone: "warn" },
  declined: { label: "Declined", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  unresolved: { label: "Unresolved", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "note" },
  draft: { label: "Private draft", tone: "note" },
  published: { label: "Public", tone: "good" },
  unpublished: { label: "Taken down", tone: "note" },
};

export const LEDGER: Record<string, { label: string; explain: string }> = {
  proceeds_recorded: { label: "Proceeds recorded", explain: "A finalized sale added available proceeds" },
  reserve: { label: "Reserved", explain: "Set aside for a card funding" },
  release: { label: "Released", explain: "A reservation was given back" },
  commit: { label: "Funded card", explain: "Reserved proceeds became card credit" },
  fee_spent: { label: "Fee", explain: "Reserved proceeds paid the funding fee" },
  redeploy: { label: "Reused for a trade", explain: "Proceeds bought tokens and can't fund a card" },
  consume: { label: "Spent", explain: "Card credit was used by a purchase" },
  restore: { label: "Restored", explain: "A refund or reversal undid a spend" },
  return: { label: "Returned", explain: "A reversed funding gave proceeds back" },
  withdraw: { label: "Left the wallet", explain: "This USDC went elsewhere, so it can't fund a card" },
  set_aside: { label: "Set aside", explain: "A purchase with no USD figure may have used this credit" },
  put_back: { label: "Put back", explain: "Credit set aside earlier became usable again" },
  strand: { label: "Unresolved", explain: "The card provider received this, but it didn't reach the card" },
  unstrand: { label: "Resolved", explain: "The card provider credited the card after all" },
};

/** Why TRAZA's Solana connection couldn't answer a question. */
const SOLANA_REASON = {
  not_configured: "This server has no Solana connection.",
  wrong_network: "This server's Solana connection isn't for the main network.",
  unreachable: "The Solana node couldn't be reached.",
  timeout: "The Solana node took too long to answer.",
  rate_limited: "The Solana node is refusing requests for now.",
  node_behind: "The Solana node hasn't caught up yet.",
  history_unavailable: "The Solana node no longer has all the transactions this check needs.",
  too_much_history: "There are more transactions than TRAZA can read back through.",
  unsupported_version: "The Solana node can't return this type of transaction.",
  malformed_response: "The Solana node's answer couldn't be read.",
  rpc_error: "The Solana node returned an error.",
} as const;

/** Why a live sale on Solana was or wasn't verified, in words for the person who made it. */
export const SALE_REASON = {
  ...SOLANA_REASON,
  // The transaction shows this wasn't the sale it was reported to be.
  failed_on_chain: "Solana shows that this transaction failed.",
  wallet_did_not_sign: "Your wallet didn't sign this transaction.",
  before_order: "This transaction is older than the order it was reported for.",
  no_usdc_received: "Your wallet didn't end up with more USDC.",
  token_not_sold: "Your wallet didn't end up with less of the token, or not by as much as was sold.",
  // Something moved, but not in a way that establishes a sale.
  no_recognised_swap: "The transaction has no swap that TRAZA recognises, so the two movements may be unrelated.",
  swap_does_not_match: "The transaction contains a swap, but not one of this token for USDC by your wallet.",
  unexplained_usdc: "Some of the USDC arrived outside the swap, so the sale amount isn't certain.",
  other_tokens_moved: "The swap also spent or paid out another token.",
  not_authorised_by_wallet: "Tokens left your wallet on someone else's authority.",
  account_changed_hands: "One of your token accounts changed owner in this transaction.",
  amounts_disagree: "The recorded balances don't match the transfers in the transaction.",
  more_than_ordered: "The transaction sold more than you ordered.",
  // The question couldn't be answered yet.
  missing_data: "The Solana node left out details needed for this check.",
  no_block_time: "The Solana node didn't say when this transaction happened.",
  not_found: "The transaction isn't finalized on the Solana node TRAZA uses yet.",
  no_signature: "The provider hasn't supplied a transaction signature.",
} as const;
export type SaleReason = keyof typeof SALE_REASON;

/** Why a wallet's balance couldn't be reconciled with its recorded proceeds. */
export const BALANCE_REASON = {
  ...SOLANA_REASON,
  no_source: "TRAZA can't read wallet balances in this environment yet.",
  catching_up: "There is more wallet activity to read. TRAZA continues at the next check.",
  operation_in_progress: "USDC left the wallet while something was still in progress, and TRAZA can't tell yet whether the two belong together.",
  return_in_transit: "The wallet holds less than the unused proceeds, but returned money may still be on its way.",
} as const;
export type BalanceReason = keyof typeof BALANCE_REASON;

export const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
