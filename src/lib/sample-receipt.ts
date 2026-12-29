import type { PublicReceipt } from "@/server/receipts/projection";

/** Illustration for the sign-in page. Labelled Sample like every other demo receipt. */
export const SAMPLE_RECEIPT: PublicReceipt = {
  number: "TRZ-SMPL-2026",
  environment: "demo",
  createdOn: "2026-01-14",
  purchase: { merchant: "Harbor & Pine Outfitters", amountMinor: "8600", currency: "USD", usdMicro: "86000000", at: "2026-01-12", evidence: "sample", attribution: "attributed" },
  attributedMicro: "86000000",
  sales: [
    { key: "s1", symbol: "BONK", at: "2026-01-09", evidence: "sample", proceedsMicro: "54200000" },
    { key: "s2", symbol: "WIF", at: "2026-01-10", evidence: "sample", proceedsMicro: "89500000" },
  ],
  fundings: [{ key: "f1", at: "2026-01-11", evidence: "sample", creditedMicro: "100000000" }],
  links: [
    { sale: "s1", funding: "f1", micro: "54200000" },
    { sale: "s2", funding: "f1", micro: "31800000" },
  ],
  returns: [],
  withheld: ["showWalletAddress", "showSignatures"],
};
