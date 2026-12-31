import type { Summary, Trail } from "@/server/money-trail/queries";
import type { FlowColumn, FlowLink, FlowNode } from "./flow";
import { formatUsd, sumBig } from "./money";

type Lot = { tokenSymbol: string; netUsdcMicro: bigint };
const TOP = 4;

/** Folds everything past the largest few into one node so the chart stays readable. */
function fold(entries: [string, bigint][], rest: string): [string, bigint][] {
  const sorted = entries.filter(([, v]) => v > 0n).sort((a, b) => (b[1] > a[1] ? 1 : -1));
  if (sorted.length <= TOP + 1) return sorted;
  return [...sorted.slice(0, TOP), [rest, sumBig(sorted.slice(TOP).map(([, v]) => v))]];
}
const group = (rows: [string, bigint][]) => {
  const map = new Map<string, bigint>();
  for (const [k, v] of rows) map.set(k, (map.get(k) ?? 0n) + v);
  return [...map];
};

/** Follows sale proceeds only. Card credit with no recorded sale is left out, so every column balances. */
export function overviewFlow(lots: Lot[], trails: Trail[], s: Summary["sales"]) {
  const tokens = fold(group(lots.map((l) => [l.tokenSymbol, l.netUsdcMicro])), "Other tokens");
  const shops = fold(group(trails.map((t) => [t.purchase.merchant, t.netAttributedMicro])), "Other purchases");
  const listed = sumBig(shops.map(([, v]) => v));
  const older = s.consumed - listed;
  const onCard = s.allocated + s.consumed + s.setAside;
  const node = (id: string, label: string, value: bigint, tone: FlowNode["tone"], href?: string): FlowNode => ({ id, label, sub: formatUsd(value), value, tone, href });
  const kept = (nodes: FlowNode[]) => nodes.filter((n) => n.value > 0n);

  const uses = kept([
    node("card", "Added to card", onCard, "funding", "/card"),
    node("fees", "Fees", s.fees, "muted"),
    node("reused", "Reused for trades", s.redeployed, "muted", "/trade"),
    node("left-wallet", "Left the wallet", s.withdrawn, "muted", "/trail"),
    node("reserved", "Reserved", s.reserved, "muted"),
    node("unresolved", "Unresolved", s.unresolved, "muted", "/card"),
    node("unverified", "Not verified", s.unverified, "muted", "/trail"),
    node("unused", "Not used yet", s.unused, "sale", "/card/fund"),
  ]);
  const ends = kept([
    ...shops.map(([name, v], i) => node(`m${i}`, name, v, "purchase", "/trail")),
    node("older", "Earlier purchases", older, "purchase", "/trail"),
    node("aside", "Set aside", s.setAside, "muted", "/card"),
    node("left", "Left on card", s.allocated, "funding", "/card"),
  ]);
  const columns: FlowColumn[] = [
    { title: "Tokens you sold", nodes: tokens.map(([name, v], i) => node(`t${i}`, name, v, "sale", "/trail")) },
    { title: "USDC you received", nodes: [node("usdc", "Sale proceeds", s.net, "sale")] },
    { title: "Where it went", nodes: uses },
    ...(ends.length ? [{ title: "Your card", nodes: ends }] : []),
  ];
  const endTitle: Record<string, (v: string) => string> = {
    left: (v) => `${v} attributed to sales and still on the card`,
    aside: (v) => `${v} that a purchase with no USD figure may have used`,
  };
  const links: FlowLink[] = [
    ...columns[0]!.nodes.map((n) => ({ from: n.id, to: "usdc", value: n.value, title: `${formatUsd(n.value)} in proceeds from selling ${n.label}` })),
    ...uses.map((n) => ({ from: "usdc", to: n.id, value: n.value, title: `${formatUsd(n.value)} of sale proceeds: ${n.label.toLowerCase()}` })),
    ...ends.map((n) => ({ from: "card", to: n.id, value: n.value, title: endTitle[n.id]?.(formatUsd(n.value)) ?? `${formatUsd(n.value)} spent at ${n.label}, attributed to sales` })),
  ];
  return { columns, links };
}

/** One purchase, back to the sales it is attributed to. Amounts are as of the purchase, before refunds. */
export function trailFlow(t: Trail) {
  const total = (f: (l: Trail["links"][number]) => boolean) => sumBig(t.links.filter(f).map((l) => l.consumedMicro));
  const untracked = total((l) => l.saleId === null);
  const columns: FlowColumn[] = [
    {
      title: "Token sales",
      nodes: [
        ...t.sales.map((s): FlowNode => ({ id: s.id, label: `Sold ${s.tokenSymbol}`, sub: `${formatUsd(total((l) => l.saleId === s.id))} used`, value: total((l) => l.saleId === s.id), tone: "sale", href: `/trade/${s.tradeId}` })),
        ...(untracked ? [{ id: "none", label: "No recorded sale", sub: formatUsd(untracked), value: untracked, tone: "muted" as const }] : []),
      ],
    },
    { title: "Card funding", nodes: t.fundings.map((f) => ({ id: f.id, label: "Added to card", sub: `${formatUsd(total((l) => l.fundingId === f.id))} used`, value: total((l) => l.fundingId === f.id), tone: "funding", href: `/card/fundings/${f.id}` })) },
    { title: "Purchase", nodes: [{ id: "p", label: t.purchase.merchant, sub: formatUsd(total(() => true)), value: total(() => true), tone: "purchase", href: `/card/purchases/${t.purchase.id}` }] },
  ];
  const symbol = new Map(t.sales.map((s) => [s.id, s.tokenSymbol]));
  const links: FlowLink[] = [
    ...t.links.map((l) => ({ from: l.saleId ?? "none", to: l.fundingId, value: l.consumedMicro, title: l.saleId ? `${formatUsd(l.consumedMicro)} attributed to selling ${symbol.get(l.saleId)}` : `${formatUsd(l.consumedMicro)} of card credit with no recorded sale` })),
    ...t.fundings.map((f) => ({ from: f.id, to: "p", value: total((l) => l.fundingId === f.id), title: `${formatUsd(total((l) => l.fundingId === f.id))} of card credit spent at ${t.purchase.merchant}` })),
  ];
  return { columns, links };
}
