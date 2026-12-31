import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { BackLink } from "@/components/back-link";
import { SimulatePricing, SimulateUndo } from "@/components/card/card-actions";
import { AttributionBadge, EvidenceBadge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader, Panel, PanelHeader, Row, Rows } from "@/components/ui/panel";
import { Reference } from "@/components/ui/refs";
import { Time } from "@/components/ui/time";
import { ATTRIBUTION, EVIDENCE } from "@/lib/evidence";
import { formatFiat, formatUsd, sumBig } from "@/lib/money";
import { scopeOf } from "@/server/money-trail/ledger";
import { findTrailByPurchase, getPurchase } from "@/server/money-trail/queries";
import { loadOr404 } from "@/server/page";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Purchase details" };

export default async function PurchasePage({ params }: PageProps<"/card/purchases/[id]">) {
  const session = await requireSession();
  const scope = scopeOf(session);
  const p = await loadOr404((await params).id, (id) => getPurchase(scope, id));
  const trail = await findTrailByPurchase(scope, p.id);
  const left = p.amountMinor - sumBig(trail?.refunds.map((r) => r.amountMinor) ?? []);
  const canUndo = p.environment === "demo" && p.status === "completed" && left > 0n && !trail?.reversals.length;
  const canPrice = p.environment === "demo" && p.status === "completed" && p.usdMicro === null && !trail?.reversals.length;
  return (
    <>
      <PageHeader back={<BackLink href="/card">My Card</BackLink>} title={p.merchant} action={<><StatusBadge status={p.status} /><EvidenceBadge status={p.evidence} /></>} />
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHeader title="Purchase" />
          <Rows className="border-t px-5">
            <Row label="Amount" strong>{formatFiat(p.amountMinor, p.currency)}</Row>
            {(p.currency !== "USD" || p.usdMicro === null) && <Row label="USD equivalent">{p.usdMicro === null ? "Not supplied" : formatUsd(p.usdMicro)}</Row>}
            {trail?.pricedLater && <Row label="USD figure received"><Time at={trail.pricedLater.occurredAt} /></Row>}
            {p.exchangeRate && <Row label="Exchange rate">1 {p.currency} = {p.exchangeRate} USD</Row>}
            {p.conversionFeeMicro !== null && <Row label="Conversion fee">{formatUsd(p.conversionFeeMicro)}</Row>}
            {p.conversionSource && <Row label={p.exchangeRate ? "Rate source" : "About this amount"}>{p.conversionSource}</Row>}
            <Row label="Date"><Time at={p.occurredAt} /></Row>
            <Row label={p.environment === "demo" ? "Sample reference" : "Provider reference"}><Reference value={p.providerRef} label="purchase reference" /></Row>
          </Rows>
          {canUndo && (
            <div className="flex flex-wrap gap-2 border-t px-5 py-4">
              {canPrice && <SimulatePricing id={p.id} />}
              <SimulateUndo kind="refund" id={p.id} leftMinor={`${left}`} currency={p.currency} />
              <SimulateUndo kind="void" id={p.id} />
            </div>
          )}
        </Panel>
        <div className="space-y-5">
          {trail && (
            <Panel>
              <PanelHeader title="Attribution" description={ATTRIBUTION[trail.attribution].short} action={<AttributionBadge status={trail.attribution} />} />
              <Rows className="border-t px-5">
                <Row label="Attributed to sales" strong>{formatUsd(trail.netAttributedMicro)}</Row>
                {trail.netAttributedMicro !== trail.attributedMicro && <Row label="Before refunds">{formatUsd(trail.attributedMicro)}</Row>}
                {trail.setAsideMicro > 0n && <Row label="Card credit set aside">{formatUsd(trail.setAsideMicro)}</Row>}
              </Rows>
              {trail.setAsideMicro > 0n && <p className="px-5 pb-4 text-sm text-ink-2">This purchase may have used any of the credit that was on the card, so none of it is attributed to other purchases until the USD figure is known.</p>}
              <div className="border-t px-5 py-4"><Button asChild variant="secondary"><Link href={`/trail/${trail.id}`}>Open Money Trail <ArrowRight aria-hidden /></Link></Button></div>
            </Panel>
          )}
          {trail && trail.refunds.length + trail.reversals.length > 0 && (
            <Panel>
              <PanelHeader title="Refunds and reversals" />
              <ul className="divide-y border-t">
                {trail.refunds.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm"><span><span className="block font-medium">Refund of {formatFiat(r.amountMinor, r.currency)}</span><span className="text-[13px] text-ink-3"><Time at={r.occurredAt} />, {formatUsd(r.restoredMicro)} restored</span></span><EvidenceBadge status={r.evidence} /></li>
                ))}
                {trail.reversals.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm"><span><span className="block font-medium">{r.amountMicro === null ? "Reversed" : `Reversed ${formatUsd(r.amountMicro)}`}</span><span className="text-[13px] text-ink-3"><Time at={r.occurredAt} />, {formatUsd(r.restoredMicro)} restored</span></span><EvidenceBadge status={r.evidence} /></li>
                ))}
              </ul>
            </Panel>
          )}
          <Panel><PanelHeader title={`Evidence: ${EVIDENCE[p.evidence].label}`} description={EVIDENCE[p.evidence].detail} /></Panel>
        </div>
      </div>
    </>
  );
}
