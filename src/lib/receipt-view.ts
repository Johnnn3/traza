import type { PublicReceipt } from "@/server/receipts/projection";
import type { Environment } from "./evidence";
import type { FlowColumn, FlowLink } from "./flow";
import { formatFiat, formatUnits, formatUsd } from "./money";

const list = (items: string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

export const ENVIRONMENT_NOTE: Record<Environment, string | null> = {
  demo: "Sample receipt. No real money, tokens or merchant.",
  sandbox: "Test receipt. No real money moved.",
  live: null,
};

/** Wording and geometry shared by the on-screen receipt and its image. */
export function receiptView(r: PublicReceipt) {
  const p = r.purchase;
  const headline = p.amountMinor && p.currency ? formatFiat(p.amountMinor, p.currency) : null;
  const usdNote = p.usdMicro && p.currency !== "USD" ? `${formatUsd(p.usdMicro)} equivalent` : null;
  const symbols = list([...new Set(r.sales.map((s) => s.symbol))]);
  const story = r.attributedMicro
    ? `${formatUsd(r.attributedMicro)} attributed to ${symbols} sale proceeds${r.returnedMicro ? `, after ${formatUsd(r.returnedMicro)} was returned` : ""}`
    : `Attributed to ${symbols} sale proceeds`;

  const weight = (l: PublicReceipt["links"][number]) => (l.micro ? BigInt(l.micro) : 1_000_000n);
  const sum = (key: "sale" | "funding", value: string | null) => r.links.filter((l) => l[key] === value).reduce((s, l) => s + weight(l), 0n);
  const money = (v: bigint) => (r.attributedMicro ? formatUsd(v) : undefined);
  const total = r.links.reduce((s, l) => s + weight(l), 0n);
  const untracked = r.links.some((l) => l.sale === null);
  const columns: FlowColumn[] = [
    {
      title: "Sold",
      nodes: [
        ...r.sales.map((s) => ({ id: s.key, label: s.symbol, sub: money(sum("sale", s.key)), value: sum("sale", s.key), tone: "sale" as const })),
        ...(untracked ? [{ id: "none", label: "No recorded sale", sub: money(sum("sale", null)), value: sum("sale", null), tone: "muted" as const }] : []),
      ],
    },
    { title: "Funded", nodes: r.fundings.map((f) => ({ id: f.key, label: "Card funding", sub: money(sum("funding", f.key)), value: sum("funding", f.key), tone: "funding" as const })) },
    { title: "Paid for", nodes: [{ id: "p", label: p.merchant ?? "Card purchase", sub: money(total), value: total, tone: "purchase" }] },
  ];
  const links: FlowLink[] = [
    ...r.links.map((l) => ({ from: l.sale ?? "none", to: l.funding, value: weight(l), title: "" })),
    ...r.fundings.map((f) => ({ from: f.key, to: "p", value: sum("funding", f.key), title: "" })),
  ];

  const events = [
    ...r.sales.map((s) => ({
      tone: "sale" as const,
      title: s.tokenAmount ? `Sold ${formatUnits(s.tokenAmount, s.tokenDecimals ?? 0, { max: 4 })} ${s.symbol}` : `Sold ${s.symbol}`,
      detail: s.proceedsMicro ? `${formatUsd(s.proceedsMicro)} in sale proceeds` : null,
      at: s.at,
      evidence: s.evidence,
      signature: s.signature,
      explorerUrl: s.explorerUrl,
    })),
    ...r.fundings.map((f) => ({
      tone: "funding" as const,
      title: "Funded virtual card",
      detail: f.creditedMicro ? `${formatUsd(f.creditedMicro)} credited${f.feeMicro ? `, ${formatUsd(f.feeMicro)} fee` : ""}${f.issueFeeMicro ? ` including ${formatUsd(f.issueFeeMicro)} for the card itself` : ""}` : null,
      at: f.at,
      evidence: f.evidence,
      signature: undefined,
      explorerUrl: undefined,
    })),
    {
      tone: "purchase" as const,
      title: p.merchant ? `Paid ${p.merchant}` : "Card purchase",
      detail: headline ? [headline, usdNote].filter(Boolean).join(", ") : null,
      at: p.at,
      evidence: p.evidence,
      signature: undefined,
      explorerUrl: undefined,
    },
    ...r.returns.map((x) => ({
      tone: "muted" as const,
      title: x.kind === "refund" ? "Refunded" : "Purchase reversed",
      detail: x.usdMicro ? `${formatUsd(x.usdMicro)} returned to the card` : null,
      at: x.at,
      evidence: x.evidence,
      signature: undefined,
      explorerUrl: undefined,
    })),
  ];
  return { headline, usdNote, story, columns, links, events, note: ENVIRONMENT_NOTE[r.environment] };
}

export const WITHHELD_LABEL: Record<PublicReceipt["withheld"][number], string> = {
  showMerchant: "merchant",
  showAmounts: "amounts",
  showTokenAmount: "token amounts",
  showExactTimes: "exact times",
  showFees: "fees",
  showWalletAddress: "wallet address",
  showSignatures: "transaction signatures",
};
