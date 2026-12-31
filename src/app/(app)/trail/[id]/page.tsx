import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BackLink } from "@/components/back-link";
import { FlowChart } from "@/components/flow/flow-chart";
import { CreateReceiptButton } from "@/components/receipt/create-receipt";
import { AttributionBadge, EvidenceBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Notice, PageHeader, Panel, PanelHeader, Row, Rows } from "@/components/ui/panel";
import { Time } from "@/components/ui/time";
import { ATTRIBUTION, type EvidenceStatus } from "@/lib/evidence";
import { formatFiat, formatUnits, formatUsd, sumBig } from "@/lib/money";
import { trailFlow } from "@/lib/trail-flow";
import { scopeOf } from "@/server/money-trail/ledger";
import { getTrail } from "@/server/money-trail/queries";
import { loadOr404 } from "@/server/page";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Money Trail details" };

type Event = { id: string; dot: string; title: string; href: string; detail: ReactNode; amount: string; at: Date; evidence: EvidenceStatus };

export default async function TrailDetailPage({ params }: PageProps<"/trail/[id]">) {
  const session = await requireSession();
  const t = await loadOr404((await params).id, (id) => getTrail(scopeOf(session), id));
  const p = t.purchase;
  const used = (key: "saleId" | "fundingId", id: string) => formatUsd(sumBig(t.links.filter((l) => l[key] === id).map((l) => l.consumedMicro)));
  const events: Event[] = [
    ...t.sales.map((s) => ({ id: s.id, dot: "bg-sale", title: `Sold ${formatUnits(s.tokenAmount, s.tokenDecimals, { max: 4 })} ${s.tokenSymbol}`, href: `/trade/${s.tradeId}`, detail: `${used("saleId", s.id)} of these proceeds attributed here`, amount: formatUsd(s.netUsdcMicro), at: s.soldAt, evidence: s.evidence })),
    ...t.fundings.map((f) => ({ id: f.id, dot: "bg-funding", title: "Added funds to card", href: `/card/fundings/${f.id}`, detail: `${used("fundingId", f.id)} of this credit spent here`, amount: formatUsd(f.creditedMicro ?? 0n), at: f.confirmedAt ?? f.initiatedAt, evidence: f.evidence })),
    { id: p.id, dot: "bg-purchase", title: `Paid ${p.merchant}`, href: `/card/purchases/${p.id}`, detail: p.currency === "USD" ? "Card purchase" : p.usdMicro === null ? "No USD equivalent supplied" : `${formatUsd(p.usdMicro)} equivalent`, amount: formatFiat(p.amountMinor, p.currency), at: p.occurredAt, evidence: p.evidence },
    ...t.refunds.map((r) => ({ id: r.id, dot: "bg-muted-mark", title: "Refunded", href: `/card/purchases/${p.id}`, detail: `${formatUsd(r.restoredMicro)} restored to the original sales and card credit`, amount: formatFiat(r.amountMinor, r.currency), at: r.occurredAt, evidence: r.evidence })),
    ...t.reversals.map((r) => ({ id: r.id, dot: "bg-muted-mark", title: "Reversed", href: `/card/purchases/${p.id}`, detail: `${formatUsd(r.restoredMicro)} restored to the original sales and card credit`, amount: r.amountMicro === null ? "Unknown" : formatUsd(r.amountMicro), at: r.occurredAt, evidence: r.evidence })),
  ];
  return (
    <>
      <PageHeader
        back={<BackLink href="/trail">Money Trail</BackLink>}
        title={p.merchant}
        description={t.attributedMicro ? `${formatUsd(t.netAttributedMicro)} attributed to ${[...new Set(t.sales.map((s) => s.tokenSymbol))].join(", ")} sale proceeds.` : undefined}
        action={
          <>
            <AttributionBadge status={t.attribution} />
            {t.receipt ? <Button asChild><Link href={`/receipts/${t.receipt.id}`}>Open receipt</Link></Button> : t.attributedMicro > 0n && t.attribution !== "pending" && <CreateReceiptButton trailId={t.id} />}
          </>
        }
      />
      {t.attribution === "pending" ? (
        <Notice tone="warn" className="mb-5">A card funding that started before this purchase hasn&apos;t been confirmed yet. TRAZA finishes the attribution, and you can create a receipt, once its outcome is known.</Notice>
      ) : (
        t.attributedMicro === 0n && <Notice tone="warn" className="mb-5">{ATTRIBUTION[t.attribution].short} A receipt needs at least one attributed sale.</Notice>
      )}
      <div className="space-y-5">
        {t.links.length > 0 && (
          <Panel>
            <PanelHeader title="How this purchase connects" description="Amounts at the time of purchase, before any refund." />
            <FlowChart {...trailFlow(t)} height={220} label="Attributed by accounting rules, earliest sale first. This isn't physical tracing of USDC." />
          </Panel>
        )}
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <Panel>
            <PanelHeader title="Events" description="Select an evidence label to see where the information comes from." />
            <ol className="px-5 pb-3">
              {events.map((e, i) => (
                <li key={e.id} className="relative flex gap-4 pb-6">
                  {i < events.length - 1 && <span className="absolute top-4 bottom-[-6px] left-[5px] w-0.5 bg-line" aria-hidden />}
                  <span className={`relative mt-1.5 size-3 shrink-0 rounded-full ${e.dot}`} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-4"><Link href={e.href} className="font-semibold hover:underline">{e.title}</Link><span className="font-semibold whitespace-nowrap">{e.amount}</span></div>
                    <p className="text-sm text-ink-2">{e.detail}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5"><EvidenceBadge status={e.evidence} /><span className="text-[13px] text-ink-3"><Time at={e.at} /></span></div>
                  </div>
                </li>
              ))}
            </ol>
          </Panel>
          <Panel>
            <PanelHeader title="Attribution" />
            <Rows className="border-t px-5">
              <Row label="Purchase in USD">{p.usdMicro === null ? "Not supplied" : formatUsd(p.usdMicro)}</Row>
              <Row label="Attributed to sales">{formatUsd(t.attributedMicro)}</Row>
              {!!t.unattributedMicro && <Row label={t.attribution === "pending" ? "Not decided yet" : "No recorded sale"}>{formatUsd(t.unattributedMicro)}</Row>}
              {t.setAsideMicro > 0n && <Row label="Card credit set aside">{formatUsd(t.setAsideMicro)}</Row>}
              {t.returnedUsdMicro > 0n && <Row label="Refunded or reversed">{formatUsd(t.returnedUsdMicro)}</Row>}
              <Row label="Attributed now" strong>{formatUsd(t.netAttributedMicro)}</Row>
            </Rows>
          </Panel>
        </div>
      </div>
    </>
  );
}
