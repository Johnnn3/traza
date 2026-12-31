import { ChevronRight, Coins, ScrollText, Spline } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { ProceedsBar, saleBuckets } from "@/components/proceeds-bar";
import { AttributionBadge, EvidenceBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, PageHeader, Panel } from "@/components/ui/panel";
import { Tabs } from "@/components/ui/tabs";
import { Time } from "@/components/ui/time";
import { LEDGER } from "@/lib/labels";
import { formatFiat, formatUnits, formatUsd } from "@/lib/money";
import { scopeOf } from "@/server/money-trail/ledger";
import { listLedger, listSaleLots, listTrails } from "@/server/money-trail/queries";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Money Trail" };

export default async function TrailPage() {
  const scope = scopeOf(await requireSession());
  const [trails, lots, ledger] = await Promise.all([listTrails(scope), listSaleLots(scope), listLedger(scope)]);

  const trailList = trails.length ? (
    <ul className="divide-y">
      {trails.map((t) => (
        <li key={t.id} className="relative flex items-center gap-4 px-5 py-4 hover:bg-sunken/60">
          <div className="min-w-0 flex-1">
            <Link href={`/trail/${t.id}`} className="font-semibold after:absolute after:inset-0">{t.purchase.merchant}</Link>
            <p className="text-sm text-ink-2">
              {t.sales.length ? `${formatUsd(t.netAttributedMicro)} attributed to ${[...new Set(t.sales.map((s) => s.tokenSymbol))].join(", ")}` : t.attribution === "pending" ? "Waiting for a card funding to be confirmed" : "No sales attributed"}
            </p>
            <p className="mt-0.5 text-[13px] text-ink-3"><Time at={t.purchase.occurredAt} />{t.receipt && (t.receipt.status === "published" ? ", receipt public" : ", receipt private")}</p>
            <div className="mt-2 sm:hidden"><AttributionBadge status={t.attribution} /></div>
          </div>
          <div className="hidden sm:block"><AttributionBadge status={t.attribution} /></div>
          <p className="w-28 shrink-0 text-right font-semibold">{formatFiat(t.purchase.amountMinor, t.purchase.currency)}</p>
          <ChevronRight className="hidden size-4 shrink-0 text-ink-3 sm:block" aria-hidden />
        </li>
      ))}
    </ul>
  ) : (
    <EmptyState icon={<Spline />} title="No Money Trails yet" action={<Button asChild><Link href="/trade">Go to Trade</Link></Button>}>A trail appears when you make a card purchase. Start by selling a token, then add the proceeds to your card.</EmptyState>
  );

  const lotList = lots.length ? (
    <ul className="divide-y">
      {lots.map((l) => (
        <li key={l.id} className="px-5 py-4">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div>
              <Link href={`/trade/${l.tradeId}`} className="font-semibold hover:underline">{formatUsd(l.netUsdcMicro)} from {l.tokenSymbol}</Link>
              <p className="text-[13px] text-ink-3">Sold {formatUnits(l.tokenAmount, l.tokenDecimals, { max: 4 })} {l.tokenSymbol}, <Time at={l.soldAt} /></p>
            </div>
            <EvidenceBadge status={l.evidence} />
          </div>
          <ProceedsBar buckets={saleBuckets(l)} total={l.netUsdcMicro} />
        </li>
      ))}
    </ul>
  ) : (
    <EmptyState icon={<Coins />} title="No sale proceeds yet" action={<Button asChild><Link href="/trade">Sell a token</Link></Button>}>Each finalized sale is listed here with what its proceeds have been used for.</EmptyState>
  );

  const ledgerTable = ledger.length ? (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead className="border-b bg-sunken/60 text-[13px] text-ink-2">
          <tr><th className="px-5 py-2.5 font-semibold">Entry</th><th className="px-3 py-2.5 font-semibold">Type</th><th className="px-3 py-2.5 font-semibold">Sale</th><th className="px-3 py-2.5 font-semibold">When</th><th className="px-5 py-2.5 text-right font-semibold">USDC</th></tr>
        </thead>
        <tbody className="divide-y">
          {ledger.map(({ entry: e, symbol, merchant }) => (
            <tr key={e.id}>
              <td className="px-5 py-2.5 font-mono text-[13px] text-ink-3">{e.id.slice(0, 8)}</td>
              <td className="px-3 py-2.5"><span className="font-medium">{LEDGER[e.type]!.label}</span>{merchant && <span className="text-ink-2">, {merchant}</span>}<span className="block text-[13px] text-ink-3">{LEDGER[e.type]!.explain}{e.reversesId && `. Reverses ${e.reversesId.slice(0, 8)}`}</span></td>
              <td className="px-3 py-2.5">{symbol ?? <span className="text-ink-3">No recorded sale</span>}</td>
              <td className="px-3 py-2.5 whitespace-nowrap text-ink-2"><Time at={e.occurredAt} /></td>
              <td className="px-5 py-2.5 text-right font-semibold">{formatUnits(e.amountMicro, 6, { min: 2 })}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {ledger.length === 200 && <p className="border-t px-5 py-3 text-sm text-ink-2">Showing the latest 200 entries.</p>}
    </div>
  ) : (
    <EmptyState icon={<ScrollText />} title="The ledger is empty">Every reservation, spend and refund is added here. Entries are never changed or deleted.</EmptyState>
  );

  return (
    <>
      <PageHeader title="Money Trail" description="Each purchase, linked back to the token sales it's attributed to. Earliest sales are used first." />
      <Panel className="overflow-hidden">
        <Tabs label="Money Trail" tabs={[{ value: "trails", label: "Trails", content: trailList }, { value: "lots", label: "Sale proceeds", content: lotList }, { value: "ledger", label: "Ledger", content: ledgerTable }]} />
      </Panel>
    </>
  );
}
