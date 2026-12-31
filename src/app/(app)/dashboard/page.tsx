import { ArrowRight, Spline } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { ActivityList } from "@/components/activity";
import { LoadHistoryButton, SwitchToDemoButton } from "@/components/demo-tools";
import { FlowChart } from "@/components/flow/flow-chart";
import { ProceedsBar } from "@/components/proceeds-bar";
import { Button } from "@/components/ui/button";
import { EmptyState, Notice, PageHeader, Panel, PanelHeader } from "@/components/ui/panel";
import { WalletStatus } from "@/components/wallet-status";
import { ENVIRONMENT_LABEL } from "@/lib/evidence";
import { shortAddress } from "@/lib/labels";
import { formatUsd } from "@/lib/money";
import { overviewFlow } from "@/lib/trail-flow";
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
  const connected = isConnected(session.environment).trading;
  const empty = activity.length === 0;
  const receiptReady = trails.find((t) => t.netAttributedMicro > 0n && t.attribution !== "pending" && !t.receipt);
  const next =
    s.sales.count === 0
      ? { href: "/trade", label: "Sell a token" }
      : s.fundings.count === 0
        ? { href: "/card/fund", label: "Add funds to card" }
        : receiptReady
          ? { href: `/trail/${receiptReady.id}`, label: "Create a receipt" }
          : { href: "/trade", label: "Sell a token" };

  const stats = [
    { label: "Total sale proceeds", value: formatUsd(s.sales.net), note: s.sales.count === 1 ? "From 1 sale" : `From ${s.sales.count} sales` },
    // Recorded as unused isn't enough. The wallet has to have been seen holding it.
    s.sales.count === 0
      ? { label: "Available attributed proceeds", value: formatUsd(0n), note: "Not used to fund a card yet" }
      : check?.confirmedMicro != null
        ? { label: "Available attributed proceeds", value: formatUsd(check.confirmedMicro), note: "Not used yet, and still in your wallet" }
        : { label: "Available attributed proceeds", value: "Not confirmed", note: `${formatUsd(s.sales.unused)} recorded as unused` },
    { label: "Total card funding", value: formatUsd(s.fundings.net), note: s.fundings.count === 1 ? "1 card load" : `${s.fundings.count} card loads` },
    {
      label: "Total purchases",
      value: formatUsd(s.purchases.usd),
      note: [s.purchases.returnedUsd ? `${formatUsd(s.purchases.returnedUsd)} returned` : null, s.purchases.withoutUsd ? `${s.purchases.withoutUsd} without a USD figure` : null].filter(Boolean).join(", ") || (s.purchases.count === 1 ? "1 purchase" : `${s.purchases.count} purchases`),
    },
    { label: "Money Trails", value: `${s.trails}`, note: "One for each settled purchase" },
    { label: "Receipts", value: `${s.receipts.count}`, note: s.receipts.published ? `${s.receipts.published} public` : "None public" },
  ];

  return (
    <>
      <PageHeader
        title="Welcome back"
        description={`Wallet ${shortAddress(session.address)} is connected in ${ENVIRONMENT_LABEL[session.environment]}.`}
        action={connected ? <Button asChild><Link href={next.href}>{next.label} <ArrowRight aria-hidden /></Link></Button> : config().environments.includes("demo") ? <SwitchToDemoButton /> : undefined}
      />
      {!connected && (
        <Notice tone="info" className="mb-5">Your wallet is signed in. Trading and cards aren&apos;t connected yet, so this workspace is empty for now.</Notice>
      )}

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

      {s.sales.count > 0 && (
        <WalletStatus
          check={check && { status: check.status, reason: check.reason, balance: check.balanceMicro === null ? null : formatUsd(check.balanceMicro), confirmed: check.confirmedMicro === null ? null : formatUsd(check.confirmedMicro), asOf: check.asOf?.toISOString() ?? null }}
          stale={!check || check.stale}
        />
      )}

      {empty ? (
        <Panel>
          <EmptyState
            icon={<Spline />}
            title="Your first Money Trail starts with a sale"
            action={
              <>
                {connected && <Button asChild><Link href="/trade">Go to Trade</Link></Button>}
                {session.environment === "demo" && <LoadHistoryButton />}
              </>
            }
          >
            Sell a token for USDC, add the proceeds to your card, then make a purchase. TRAZA links the three and lets you share the result as a receipt.
          </EmptyState>
        </Panel>
      ) : (
        <div className="space-y-5">
          {s.sales.count > 0 && (
            <Panel>
              <PanelHeader title="Your Money Trail" description="Where your sale proceeds went. Wider bands mean more USDC." action={<Button asChild variant="secondary" size="sm"><Link href="/trail">View all trails</Link></Button>} />
              <FlowChart {...overviewFlow(lots, trails, s.sales)} label="Attributed by accounting rules, earliest sale first. This isn't physical tracing of USDC." />
              <div className="border-t px-5 py-4">
                <h3 className="mb-3 text-sm font-semibold">All {formatUsd(s.sales.net)} in sale proceeds, right now</h3>
                <ProceedsBar
                  total={s.sales.net}
                  buckets={{
                    availableMicro: s.sales.unused,
                    reservedMicro: s.sales.reserved,
                    allocatedMicro: s.sales.allocated,
                    setAsideMicro: s.sales.setAside,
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
            <PanelHeader title="Recent activity" description="Select an evidence label to see what it means." />
            <ActivityList items={activity} />
          </Panel>
        </div>
      )}
    </>
  );
}
