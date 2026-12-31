import type { Metadata } from "next";
import { BackLink } from "@/components/back-link";
import { SimulatePaymentButton, SimulateUndo } from "@/components/card/card-actions";
import { EvidenceBadge, StatusBadge } from "@/components/ui/badge";
import { Notice, PageHeader, Panel, PanelHeader, Row, Rows } from "@/components/ui/panel";
import { Reference } from "@/components/ui/refs";
import { Time } from "@/components/ui/time";
import { feeParts } from "@/lib/cards";
import { EVIDENCE } from "@/lib/evidence";
import { formatUsd, sumBig } from "@/lib/money";
import { scopeOf } from "@/server/money-trail/ledger";
import { getFunding } from "@/server/money-trail/queries";
import { loadOr404 } from "@/server/page";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Card funding details" };

export default async function FundingPage({ params }: PageProps<"/card/fundings/[id]">) {
  const session = await requireSession();
  const { funding: f, slices, reversals } = await loadOr404((await params).id, (id) => getFunding(scopeOf(session), id));
  const unspent = sumBig(slices.filter((s) => s.slice.kind === "principal").map((s) => s.slice.heldMicro));
  const unresolved = sumBig(slices.map((s) => s.slice.unresolvedMicro));
  const isTest = f.environment === "sandbox";
  const estimate = feeParts({ ...f, actualFeeMicro: null });
  return (
    <>
      <PageHeader
        back={<BackLink href="/card">My Card</BackLink>}
        title={`Card funding of ${formatUsd(f.creditedMicro ?? f.requestedMicro)}`}
        action={<><StatusBadge status={f.status} /><EvidenceBadge status={f.evidence} /></>}
      />
      {(f.status === "failed" || f.status === "cancelled") && f.failureReason && <Notice tone="bad" className="mb-5">{f.failureReason}{!isTest && " Reserved proceeds were released."}</Notice>}
      {f.status === "awaiting_payment" && (
        <Notice tone="warn" className="mb-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <span className="max-w-[70ch]">
            The card provider is waiting for {formatUsd(f.requestedMicro + f.estimatedFeeMicro)} in USDC{f.paymentExpiresAt && <>, until <Time at={f.paymentExpiresAt} /></>}.
            {isTest ? " Nobody pays in a test, so have Vibed's test system pretend that the payment arrived." : " Nothing goes on your card until it arrives."}
          </span>
          {isTest && <SimulatePaymentButton id={f.id} />}
        </Notice>
      )}
      {f.status === "unresolved" && (
        <Notice tone="bad" className="mb-5">
          {f.failureReason} The card provider has this money, and it didn&apos;t reach your card. You can&apos;t use it, and TRAZA can&apos;t say yet whether it will be returned. It isn&apos;t counted as unused proceeds or card credit.
        </Notice>
      )}
      {f.status === "unknown" && <Notice tone="warn" className="mb-5">The provider hasn&apos;t confirmed the outcome.{!isTest && " The proceeds stay reserved until it does."}</Notice>}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHeader title="Amounts" />
          <Rows className="border-t px-5">
            <Row label="Requested credit">{formatUsd(f.requestedMicro)}</Row>
            {estimate.issue > 0n && <Row label="Card issuance fee">{formatUsd(estimate.issue)}</Row>}
            <Row label={estimate.issue > 0n ? "Loading fee" : "Estimated fee"}>{formatUsd(estimate.load)}</Row>
            <Row label="Confirmed credit" strong>{f.creditedMicro === null ? "Not confirmed" : formatUsd(f.creditedMicro)}</Row>
            <Row label={estimate.issue > 0n ? "Confirmed fees, together" : "Confirmed fee"}>{f.actualFeeMicro === null ? "Not confirmed" : formatUsd(f.actualFeeMicro)}</Row>
            {f.returnedMicro > 0n && <Row label="Returned to wallet">{formatUsd(f.returnedMicro)}</Row>}
            {f.unresolvedAt && <Row label="Received by the provider">{f.receivedMicro === null ? "Amount not reported" : formatUsd(f.receivedMicro)}</Row>}
            {unresolved > 0n && <Row label="Unresolved" strong>{formatUsd(unresolved)}</Row>}
            <Row label="Started"><Time at={f.initiatedAt} /></Row>
            {f.unresolvedAt && <Row label="Found unresolved"><Time at={f.unresolvedAt} /></Row>}
            {f.confirmedAt && <Row label="Confirmed"><Time at={f.confirmedAt} /></Row>}
            {f.providerRef && <Row label={f.environment === "demo" ? "Sample reference" : "Provider reference"}><Reference value={f.providerRef} label="funding reference" /></Row>}
          </Rows>
          {f.environment === "demo" && f.status === "confirmed" && unspent > 0n && f.providerRef && (
            <div className="border-t px-5 py-4"><SimulateUndo kind="return" id={f.id} leftMicro={`${unspent}`} /></div>
          )}
        </Panel>
        <div className="space-y-5">
          <Panel className="overflow-hidden">
            <PanelHeader title="Attributed sale proceeds" description="Used in order, earliest sale first. The card credit is covered before the fee." />
            <ul className="divide-y border-t">
              {slices.map(({ slice, sale }) => (
                <li key={slice.id} className="flex items-baseline justify-between gap-4 px-5 py-3 text-sm">
                  <div>
                    <p className="font-medium">{sale ? `Sale of ${sale.tokenSymbol}` : "No recorded sale"}{slice.kind === "fee" && " (fee)"}</p>
                    <p className="text-[13px] text-ink-3">{sale ? <Time at={sale.soldAt} /> : isTest ? "Test payment, so no USDC moved" : "USDC already in your wallet"}</p>
                  </div>
                  <div className="text-right">
                    <p className="font-semibold">{formatUsd(slice.amountMicro)}</p>
                    <p className="text-[13px] text-ink-3">
                      {[slice.reservedMicro && `${formatUsd(slice.reservedMicro)} reserved`, slice.heldMicro && `${formatUsd(slice.heldMicro)} on card`, slice.setAsideMicro && `${formatUsd(slice.setAsideMicro)} set aside`, slice.unresolvedMicro && `${formatUsd(slice.unresolvedMicro)} unresolved`, slice.consumedMicro && `${formatUsd(slice.consumedMicro)} ${slice.kind === "fee" ? "paid" : "spent"}`, slice.releasedMicro && `${formatUsd(slice.releasedMicro)} given back`].filter(Boolean).join(", ")}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
          {reversals.map((r) => (
            <Panel key={r.id} className="px-5 py-4 text-sm">
              <div className="flex items-center justify-between gap-3"><p className="font-semibold">{formatUsd(r.restoredMicro)} returned</p><EvidenceBadge status={r.evidence} /></div>
              <p className="mt-1 text-ink-2">{r.reason}. <Time at={r.occurredAt} /></p>
            </Panel>
          ))}
          <Panel><PanelHeader title={`Evidence: ${EVIDENCE[f.evidence].label}`} description={EVIDENCE[f.evidence].detail} /></Panel>
        </div>
      </div>
    </>
  );
}
