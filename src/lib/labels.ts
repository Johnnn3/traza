export type Tone = "good" | "info" | "warn" | "bad" | "note";

export const STATUS: Record<string, { label: string; tone: Tone }> = {
  quoted: { label: "Quoted", tone: "note" },
  signed: { label: "Signed", tone: "warn" },
  submitted: { label: "Submitted", tone: "warn" },
  finalized: { label: "Finalized", tone: "good" },
  expired: { label: "Quote expired", tone: "note" },
  reserved: { label: "Starting", tone: "warn" },
  processing: { label: "Processing", tone: "warn" },
  unknown: { label: "Checking outcome", tone: "warn" },
  confirmed: { label: "Confirmed", tone: "good" },
  completed: { label: "Completed", tone: "good" },
  pending: { label: "Pending", tone: "warn" },
  declined: { label: "Declined", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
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
};

export const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
