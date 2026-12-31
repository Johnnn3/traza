import { minBig } from "./money";

/** Kinds of card a person can choose from, by the names Vibed uses. */
export const CARD_KINDS = ["online", "standard"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export const CARD_KIND: Record<CardKind, { label: string; explain: string }> = {
  online: { label: "Online", explain: "For paying online. It can't be added to Apple Pay or Google Pay, and it needs no phone number." },
  standard: { label: "Standard", explain: "Can be added to Apple Pay and Google Pay. It needs a mobile number, and it takes a while to switch on." },
};

export type CardStatus = "issuing" | "activating" | "active" | "frozen" | "closed" | "failed";
export const CARD_STATUS: Record<CardStatus, string> = {
  issuing: "Being issued",
  activating: "Switching on",
  active: "Active",
  frozen: "Frozen",
  closed: "Closed",
  failed: "Couldn't be issued",
};

/** A funding's fee in two parts: the price of a new card, and the rest. The confirmed fee, once there is one. */
export function feeParts(f: { estimatedFeeMicro: bigint; actualFeeMicro: bigint | null; issueFeeMicro: bigint | null }) {
  const total = f.actualFeeMicro ?? f.estimatedFeeMicro;
  const issue = minBig(f.issueFeeMicro ?? 0n, total);
  return { issue, load: total - issue };
}

/** A mobile number with its country code, once spaces and punctuation are gone. */
export const PHONE = /^\+[1-9]\d{6,14}$/;
export const tidyPhone = (text: string) => text.replace(/[\s().-]/g, "");
