import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { ActivityList } from "@/components/activity";
import { LoadHistoryButton } from "@/components/demo-tools";
import { FlowChart } from "@/components/flow/flow-chart";
import { JourneyPanel, JourneyStrip } from "@/components/journey";
import { ConnectionStatus, SandboxIntro } from "@/components/not-connected";
import { ProceedsBar } from "@/components/proceeds-bar";
import { Button } from "@/components/ui/button";
import { PageHeader, Panel, PanelHeader } from "@/components/ui/panel";
import { WalletStatus } from "@/components/wallet-status";
import { ENVIRONMENT_LABEL } from "@/lib/evidence";
import { currentStep } from "@/lib/journey";
import { shortAddress } from "@/lib/labels";
import { formatUsd } from "@/lib/money";
import { overviewFlow } from "@/lib/trail-flow";
import { findCard, needsNewCard } from "@/server/cards/service";
import { config } from "@/server/config";
import { scopeOf } from "@/server/money-trail/ledger";
import { getActivity, getSummary, getWalletCheck, listSaleLots, listTrails } from "@/server/money-trail/queries";
import { isConnected } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Overview" };

export default async function DashboardPage() {
  const session = await requireSession();
  const scope = scopeOf(session);
  const [s, activity, lots, trails] = await Promise.all([getSummary(scope), getActivity(scope, 8), listSaleLots(scope), listTrails(scope, 200)]);
  const check = s.sales.count ? await getWalletCheck(scope, s.sales.unused) : null;
  const { trading, cards } = isConnected(session.environment);
  const testing = session.environment === "sandbox" && cards;
  const empty = activity.length === 0;
  const step = trading && cards ? currentStep(s) : null;
  const receiptReady = trails.find((t) => t.netAttributedMicro > 0n && t.attribution !== "pending" && !t.receipt);
  const next = receiptReady ? { href: `/trail/${receiptReady.id}`, label: "Create a receipt" } : { href: "/trade", label: "Sell a token" };

  const stats = [
    { label: "Sale proceeds", value: formatUsd(s.sales.net), note: `USDC you received from ${s.sales.count === 1 ? "1 sale" : `${s.sales.count} sales`}` },
    // Recorded as unused isn't enough. The wallet has to have been seen holding it.
    s.sales.count === 0
      ? { label: "Not used yet", value: formatUsd(0n), note: "Proceeds ready to add to your card" }
      : check?.confirmedMicro != null
        ? { label: "Not used yet", value: formatUsd(check.confirmedMicro), note: "Still in your wallet, ready for your card" }
        : { label: "Not used yet", value: "Not confirmed", note: `${formatUsd(s.sales.unused)} in TRAZA's records` },
    { label: "Added to your card", value: formatUsd(s.fundings.net), note: s.fundings.count === 1 ? "Added once" : `Added ${s.fundings.count} times` },
    {
      label: "Spent with your card",
      value: formatUsd(s.purchases.usd),
      note: [s.purchases.returnedUsd ? `${formatUsd(s.purchases.returnedUsd)} returned` : null, s.purchases.withoutUsd ? `${s.purchases.withoutUsd} without a USD figure` : null].filter(Boolean).join(", ") || (s.purchases.count === 1 ? "1 purchase" : `${s.purchases.count} purchases`),
    },
    { label: "Money Trails", value: `${s.trails}`, note: "One for each completed purchase" },
    { label: "Receipts", value: `${s.receipts.count}`, note: s.receipts.published ? `${s.receipts.published} public` : s.receipts.count ? "All private" : "None yet" },
  ];

  return (
    <>
      <PageHeader
        title={empty ? "Welcome to TRAZA" : "Overview"}
        description={session.environment === "demo" ? "You're using a sample wallet, so nothing here is real money." : `Signed in to ${ENVIRONMENT_LABEL[session.environment]} with wallet ${shortAddress(session.address)}.`}
        action={trading && !step ? <Button asChild><Link href={next.href}>{next.label} <ArrowRight aria-hidden /></Link></Button> : undefined}
      />
      {testing && <SandboxIntro hasCard={!needsNewCard(await findCard(scope))} />}
      {!(trading && cards) && !testing && <ConnectionStatus environment={ENVIRONMENT_LABEL[session.environment]} trading={trading} cards={cards} demo={config().environments.includes("demo")} />}
      {step && !empty && <JourneyStrip step={step} receiptHref={receiptReady && `/trail/${receiptReady.id}`} />}
      {step && empty && <JourneyPanel footer={session.environment === "demo" ? <><p>Just looking? Fill this demo with a week of sample activity.</p><LoadHistoryButton /></> : undefined} />}

      {/* Six zeros explain nothing, so the figures wait for something to count. */}
      {!empty && (
        <Panel className="mb-5 overflow-hidden">
          <dl className="-mr-px -mb-px grid grid-cols-2 lg:grid-cols-3">
            {stats.map((x) => (
              <div key={x.label} className="border-r border-b px-5 py-4">
                <dt className="text-sm text-ink-2">{x.label}</dt>
                <dd className="mt-0.5 text-2xl font-bold tracking-[-0.02em] sm:text-[28px]">{x.value}</dd>
                <dd className="text-[13px] text-ink-3">{x.note}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      )}

      {s.sales.count > 0 && (
        <WalletStatus
          check={check && { status: check.status, reason: check.reason, balance: check.balanceMicro === null ? null : formatUsd(check.balanceMicro), confirmed: check.confirmedMicro === null ? null : formatUsd(check.confirmedMicro), asOf: check.asOf?.toISOString() ?? null }}
          stale={!check || check.stale}
        />
      )}

      {!empty && (
        <div className="space-y-5">
          {s.sales.count > 0 && (
            <Panel>
              <PanelHeader title="Your Money Trail" description="Where the USDC from your token sales went." action={<Button asChild variant="secondary" size="sm"><Link href="/trail">View all trails</Link></Button>} />
              <FlowChart {...overviewFlow(lots, trails, s.sales)} label="Attributed by an accounting rule: your earliest sale counts as used first. This isn't physical tracing of USDC." />
              <div className="border-t px-5 py-4">
                <h3 className="mb-3 text-sm font-semibold">Where all {formatUsd(s.sales.net)} is right now</h3>
                <ProceedsBar
                  explained
                  total={s.sales.net}
                  buckets={{
                    availableMicro: s.sales.unused,
                    reservedMicro: s.sales.reserved,
                    allocatedMicro: s.sales.allocated,
                    setAsideMicro: s.sales.setAside,
                    unresolvedMicro: s.sales.unresolved,
                    consumedMicro: s.sales.consumed,
                    feesMicro: s.sales.fees,
                    redeployedMicro: s.sales.redeployed,
                    withdrawnMicro: s.sales.withdrawn,
                    unverifiedMicro: s.sales.unverified,
                  }}
                />
              </div>
            </Panel>
          )}
          <Panel className="overflow-hidden">
            <PanelHeader title="Recent activity" description="Each label shows how TRAZA knows about an event. Select one to see what it means." />
            <ActivityList items={activity} />
          </Panel>
        </div>
      )}
    </>
  );
}
