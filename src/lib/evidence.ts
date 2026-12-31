export const ENVIRONMENTS = ["demo", "sandbox", "live"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const EVIDENCE_STATUSES = [
  "verified_solana",
  "confirmed_vibed",
  "reported_vibed",
  "pending",
  "unable_to_verify",
  "sandbox_test",
  "sample",
] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const EVIDENCE: Record<EvidenceStatus, { label: string; short: string; detail: string }> = {
  verified_solana: {
    label: "Verified on Solana",
    short: "TRAZA checked this transaction on Solana.",
    detail:
      "TRAZA looked up the finalized transaction through its own Solana connection. It confirmed that this wallet signed it, that it swapped the token on a known exchange, and how much USDC the wallet received.",
  },
  confirmed_vibed: {
    label: "Confirmed by Vibed",
    short: "Vibed confirmed that this event completed.",
    detail:
      "Vibed, the card provider, confirmed this event as completed. TRAZA relies on that confirmation and hasn't checked it on Solana.",
  },
  reported_vibed: {
    label: "Reported by Vibed",
    short: "This appears in Vibed's records.",
    detail:
      "Vibed reported this event in its card records. Card purchases don't happen on Solana, so they can't be checked there.",
  },
  pending: {
    label: "Pending",
    short: "Started, but not confirmed yet.",
    detail: "This operation has started but hasn't reached the confirmation it needs. The details may still change.",
  },
  unable_to_verify: {
    label: "Unable to verify",
    short: "There isn't enough reliable information.",
    detail: "TRAZA doesn't have enough reliable information to establish what happened, so it doesn't make a claim about it.",
  },
  sandbox_test: {
    label: "Sandbox/Test",
    short: "This happened in a test environment.",
    detail: "This event came from a provider's test environment. No real money or tokens moved.",
  },
  sample: {
    label: "Sample",
    short: "Made-up data for the demo.",
    detail: "TRAZA's demo created this event. No transaction, card payment or merchant is behind it.",
  },
};

/** Evidence that can appear in each environment. The database enforces the same rule. */
export const EVIDENCE_BY_ENVIRONMENT: Record<Environment, readonly EvidenceStatus[]> = {
  demo: ["sample", "pending", "unable_to_verify"],
  sandbox: ["sandbox_test", "pending", "unable_to_verify"],
  live: ["verified_solana", "confirmed_vibed", "reported_vibed", "pending", "unable_to_verify"],
};

export const ENVIRONMENT_LABEL: Record<Environment, string> = { demo: "Demo", sandbox: "Sandbox", live: "Live" };

/** How a look at a live sale on Solana can end. Only "verified" supports a claim. */
export const SALE_OUTCOMES = ["verified", "rejected", "ambiguous", "incomplete", "unavailable"] as const;
export type SaleOutcome = (typeof SALE_OUTCOMES)[number];

/** How a comparison of a wallet with its recorded proceeds can end. Only "reconciled" allows attribution. */
export const BALANCE_CHECK_STATUSES = ["reconciled", "shortfall", "incomplete", "unavailable"] as const;
export type BalanceCheckStatus = (typeof BALANCE_CHECK_STATUSES)[number];

export const ATTRIBUTION_STATUSES = ["pending", "attributed", "partial", "unattributed", "unable_to_verify"] as const;
export type AttributionStatus = (typeof ATTRIBUTION_STATUSES)[number];

export const ATTRIBUTION: Record<AttributionStatus, { label: string; short: string }> = {
  pending: { label: "Pending", short: "Not decided yet. It waits for the purchase to settle, or for a card funding to be confirmed." },
  attributed: { label: "Fully attributed", short: "The whole purchase is attributed to recorded sale proceeds." },
  partial: { label: "Partly attributed", short: "Only part of this purchase matches recorded sale proceeds." },
  unattributed: { label: "Not attributed", short: "No recorded sale proceeds match this purchase." },
  unable_to_verify: {
    label: "Can't attribute",
    short: "The provider didn't supply a USD equivalent, so no proceeds are attributed to it.",
  },
};
