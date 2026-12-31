import type { Metadata } from "next";
import { BackLink } from "@/components/back-link";
import { ProceedsBar, saleBuckets } from "@/components/proceeds-bar";
import { EvidenceBadge, StatusBadge } from "@/components/ui/badge";
import { Notice, PageHeader, Panel, PanelHeader, Row, Rows } from "@/components/ui/panel";
import { Reference } from "@/components/ui/refs";
import { Time } from "@/components/ui/time";
import { EVIDENCE } from "@/lib/evidence";
import { SALE_REASON, type SaleReason } from "@/lib/labels";
import { formatUnits, formatUsd } from "@/lib/money";
import { scopeOf } from "@/server/money-trail/ledger";
import { getTrade } from "@/server/money-trail/queries";
import { loadOr404 } from "@/server/page";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Trade details" };

export default async function TradeDetailPage({ params }: PageProps<"/trade/[id]">) {
  const session = await requireSession();
  const { trade, token, sale, verification: v } = await loadOr404((await params).id, (id) => getTrade(scopeOf(session), id));
  const sell = trade.side === "sell";
  return (
    <>
      <PageHeader
        back={<BackLink href="/dashboard">Overview</BackLink>}
        title={`${sell ? "Sale of" : "Purchase of"} ${formatUnits(trade.actualTokenAmount ?? trade.tokenAmount, token.decimals, { max: 6 })} ${token.symbol}`}
        action={<><StatusBadge status={trade.status} /><EvidenceBadge status={trade.evidence} /></>}
      />
      {trade.failureReason && <Notice tone="bad" className="mb-5">{trade.failureReason}</Notice>}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHeader title="Transaction" />
          <Rows className="border-t px-5">
            <Row label={sell ? "Sale proceeds" : "USDC spent"} strong>{trade.actualUsdcMicro === null ? "Not final" : formatUsd(trade.actualUsdcMicro)}</Row>
            <Row label="Quoted">{formatUsd(trade.quotedUsdcMicro)}</Row>
            <Row label="Quote requested"><Time at={trade.createdAt} /></Row>
            {trade.submittedAt && <Row label="Submitted"><Time at={trade.submittedAt} /></Row>}
            {trade.finalizedAt && <Row label="Finalized"><Time at={trade.finalizedAt} /></Row>}
            {trade.signature && <Row label={trade.environment === "demo" ? "Sample reference" : "Signature"}><Reference value={trade.signature} label="transaction reference" /></Row>}
            <Row label="Source">{trade.environment === "demo" ? "TRAZA demo" : trade.provider}</Row>
          </Rows>
        </Panel>
        <div className="space-y-5">
          {sale && (
            <Panel>
              <PanelHeader title="Where these proceeds are now" description="Sale proceeds, not profit. TRAZA doesn't know what you paid for these tokens." />
              <div className="px-5 pb-5"><ProceedsBar buckets={saleBuckets(sale)} total={sale.netUsdcMicro} /></div>
            </Panel>
          )}
          <Panel><PanelHeader title={`Evidence: ${EVIDENCE[trade.evidence].label}`} description={EVIDENCE[trade.evidence].detail} /></Panel>
          {v && v.outcome !== "verified" && (
            <Panel>
              <PanelHeader title="Why this sale isn't verified" description={v.reason ? SALE_REASON[v.reason as SaleReason] : "TRAZA couldn't establish that this was a sale."} />
              <p className="px-5 pb-5 text-sm text-ink-2">
                {trade.status === "finalized" ? "The amounts come from the provider. Because Solana doesn't back them up, these proceeds can't be attributed to card purchases." : "TRAZA checks again until Solana gives a clear answer."} Last checked <Time at={v.createdAt} />.
              </p>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
