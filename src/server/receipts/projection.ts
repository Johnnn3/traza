import { feeParts } from "@/lib/cards";
import { EVIDENCE_BY_ENVIRONMENT, type AttributionStatus, type Environment, type EvidenceStatus } from "@/lib/evidence";
import { ELIGIBLE_SALE_EVIDENCE } from "../money-trail/engine";
import type { Trail } from "../money-trail/queries";

export const PRIVACY_FIELDS = ["showMerchant", "showAmounts", "showTokenAmount", "showExactTimes", "showFees", "showWalletAddress", "showSignatures"] as const;
export type PrivacyField = (typeof PRIVACY_FIELDS)[number];
export type Privacy = Record<PrivacyField, boolean>;

export const DEFAULT_PRIVACY: Privacy = {
  showMerchant: true,
  showAmounts: true,
  showTokenAmount: false,
  showExactTimes: false,
  showFees: false,
  showWalletAddress: false,
  showSignatures: false,
};

/**
 * Everything a visitor can receive. Optional fields are absent, not null or
 * masked, when the owner hasn't chosen to disclose them. Money is a decimal
 * string of integer units.
 */
export type PublicReceipt = {
  number: string;
  environment: Environment;
  createdOn: string;
  note?: string;
  walletAddress?: string;
  purchase: {
    merchant?: string;
    amountMinor?: string;
    currency?: string;
    usdMicro?: string;
    at: string;
    evidence: EvidenceStatus;
    attribution: AttributionStatus;
  };
  attributedMicro?: string;
  unattributedMicro?: string;
  returnedMicro?: string;
  sales: {
    key: string;
    symbol: string;
    at: string;
    evidence: EvidenceStatus;
    tokenAmount?: string;
    tokenDecimals?: number;
    proceedsMicro?: string;
    signature?: string;
    explorerUrl?: string;
  }[];
  fundings: { key: string; at: string; evidence: EvidenceStatus; creditedMicro?: string; feeMicro?: string; /** The part of the fee that paid for the card itself. */ issueFeeMicro?: string }[];
  /** How the purchase connects back. `sale` is null for the part with no recorded sale. */
  links: { sale: string | null; funding: string; micro?: string }[];
  returns: { kind: "refund" | "reversal"; at: string; evidence: EvidenceStatus; usdMicro?: string }[];
  /** Names of what the owner withheld, so nobody mistakes an omission for a fact. */
  withheld: PrivacyField[];
};

/**
 * The database already keeps environments apart and unverified sales out of
 * attributions. A receipt is what strangers rely on, so it checks both again
 * and refuses to be shown rather than mix sample records with live ones.
 */
function assertOneEnvironment({ purchase, sales, fundings, refunds, reversals }: Trail) {
  const { environment } = purchase;
  const allowed = EVIDENCE_BY_ENVIRONMENT[environment];
  const foreign = [purchase, ...sales, ...fundings, ...refunds, ...reversals].some((r) => r.environment !== environment || !allowed.includes(r.evidence));
  if (foreign || sales.some((s) => s.evidence !== ELIGIBLE_SALE_EVIDENCE[environment])) {
    throw new Error("This receipt refers to records that don't belong in its environment");
  }
}

/**
 * Builds the public view by copying allowed fields one at a time. Never spread
 * a database row here: a column added later must not become public by accident.
 */
export function toPublicReceipt(input: {
  number: string;
  createdAt: Date;
  note: string | null;
  walletAddress: string;
  trail: Trail;
  privacy: Privacy;
}): PublicReceipt {
  const { trail, privacy: p } = input;
  assertOneEnvironment(trail);
  const { purchase } = trail;
  const time = (d: Date) => (p.showExactTimes ? d.toISOString() : d.toISOString().slice(0, 10));
  const saleKey = new Map(trail.sales.map((s, i) => [s.id, `s${i + 1}`]));
  const fundingKey = new Map(trail.fundings.map((f, i) => [f.id, `f${i + 1}`]));

  return {
    number: input.number,
    environment: purchase.environment,
    createdOn: input.createdAt.toISOString().slice(0, 10),
    ...(input.note ? { note: input.note } : {}),
    ...(p.showWalletAddress ? { walletAddress: input.walletAddress } : {}),
    purchase: {
      ...(p.showMerchant ? { merchant: purchase.merchant } : {}),
      ...(p.showAmounts ? { amountMinor: `${purchase.amountMinor}`, currency: purchase.currency } : {}),
      ...(p.showAmounts && purchase.usdMicro !== null ? { usdMicro: `${purchase.usdMicro}` } : {}),
      at: time(purchase.occurredAt),
      evidence: purchase.evidence,
      attribution: trail.attribution,
    },
    ...(p.showAmounts
      ? {
          attributedMicro: `${trail.netAttributedMicro}`,
          ...(trail.unattributedMicro ? { unattributedMicro: `${trail.unattributedMicro}` } : {}),
          ...(trail.returnedUsdMicro ? { returnedMicro: `${trail.returnedUsdMicro}` } : {}),
        }
      : {}),
    sales: trail.sales.map((s) => ({
      key: saleKey.get(s.id)!,
      symbol: s.tokenSymbol,
      at: time(s.soldAt),
      evidence: s.evidence,
      ...(p.showTokenAmount ? { tokenAmount: `${s.tokenAmount}`, tokenDecimals: s.tokenDecimals } : {}),
      ...(p.showAmounts ? { proceedsMicro: `${s.netUsdcMicro}` } : {}),
      ...(p.showSignatures && s.signature
        ? { signature: s.signature, ...(s.environment === "live" ? { explorerUrl: `https://explorer.solana.com/tx/${encodeURIComponent(s.signature)}` } : {}) }
        : {}),
    })),
    fundings: trail.fundings.map((f) => ({
      key: fundingKey.get(f.id)!,
      at: time(f.confirmedAt ?? f.initiatedAt),
      evidence: f.evidence,
      ...(p.showAmounts ? { creditedMicro: `${f.creditedMicro ?? 0n}` } : {}),
      ...(p.showAmounts && p.showFees ? { feeMicro: `${f.actualFeeMicro ?? 0n}` } : {}),
      ...(p.showAmounts && p.showFees && f.issueFeeMicro ? { issueFeeMicro: `${feeParts(f).issue}` } : {}),
    })),
    links: trail.links.map((l) => ({
      sale: l.saleId ? saleKey.get(l.saleId)! : null,
      funding: fundingKey.get(l.fundingId)!,
      ...(p.showAmounts ? { micro: `${l.consumedMicro}` } : {}),
    })),
    returns: [
      ...trail.refunds.map((r) => ({ kind: "refund" as const, at: time(r.occurredAt), evidence: r.evidence, ...(p.showAmounts && r.usdMicro !== null ? { usdMicro: `${r.usdMicro}` } : {}) })),
      ...trail.reversals.map((r) => ({ kind: "reversal" as const, at: time(r.occurredAt), evidence: r.evidence, ...(p.showAmounts && r.amountMicro !== null ? { usdMicro: `${r.amountMicro}` } : {}) })),
    ],
    withheld: PRIVACY_FIELDS.filter((f) => !p[f] || (f === "showFees" && !p.showAmounts)),
  };
}
