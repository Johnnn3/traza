import { CreditCard, Plus, ShoppingBag } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { ActivityList } from "@/components/activity";
import { CardDetailsNote, FreezeButton, RefreshCardButton, SimulatePurchase, SimulateTestPurchase } from "@/components/card/card-actions";
import { CardVisual } from "@/components/card/card-visual";
import { FundingList } from "@/components/funding-list";
import { JourneyStrip } from "@/components/journey";
import { NotConnected } from "@/components/not-connected";
import { Button } from "@/components/ui/button";
import { EmptyState, Notice, PageHeader, Panel, Row, Rows } from "@/components/ui/panel";
import { Tabs } from "@/components/ui/tabs";
import { Time } from "@/components/ui/time";
import { CARD_KIND, CARD_STATUS } from "@/lib/cards";
import type { Environment } from "@/lib/evidence";
import { currentStep } from "@/lib/journey";
import { formatUsd } from "@/lib/money";
import { findCard, isOutOfDate, needsNewCard, type Card } from "@/server/cards/service";
import { config } from "@/server/config";
import { DEMO_MERCHANTS } from "@/server/demo/data";
import { scopeOf } from "@/server/money-trail/ledger";
import { getActivity, getSummary, listFundings } from "@/server/money-trail/queries";
import { cardsProvider, isConnected } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "My Card" };

export default async function CardPage() {
  const session = await requireSession();
  const scope = scopeOf(session);
  const card = await findCard(scope);
  const connected = isConnected(session.environment);
  const provider = connected.cards ? cardsProvider(session.environment) : null;
  if (!provider || (!card && !provider.issues.length)) {
    return <><PageHeader title="My Card" /><NotConnected what="Your virtual card" demo={config().environments.includes("demo")} /></>;
  }
  const [activity, fundings, summary] = await Promise.all([getActivity(scope, 100), listFundings(scope), getSummary(scope)]);
  const spending = activity.filter((a) => a.kind === "purchase" || a.kind === "refund" || (a.kind === "reversal" && a.href.includes("purchases")));
  const isDemo = session.environment === "demo";
  const attributed = summary.card.held - summary.card.heldUnattributed;
  const canPay = card?.status === "active";
  return (
    <>
      <PageHeader title="My Card" action={canPay && <Button asChild><Link href="/card/fund"><Plus aria-hidden /> Add funds</Link></Button>} />
      {connected.trading && (
        <JourneyStrip
          step={currentStep(summary)}
          hints={{ 2: "Select Add funds to move sale proceeds to this card.", 3: isDemo ? "Use “Simulate a purchase” on this page." : "Pay with this card. The purchase appears here once the card provider reports it." }}
        />
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[380px_minmax(0,1fr)]">
        <div className="space-y-5">
          {!card || (needsNewCard(card) && provider.issues.length) ? <GetCard last={card} environment={session.environment} /> : <CardVisual last4={card.last4} status={card.status} environment={session.environment} />}
          {card && (card.status === "issuing" || card.status === "activating") && (
            <Notice>{card.status === "issuing" ? "Your card is made once its first payment arrives. You can find that payment under Funding." : "The payment arrived. The card provider is switching your card on, and this page updates by itself."}</Notice>
          )}
          {card && (
            <Panel className="px-5 py-4">
              <p className="text-sm text-ink-2">Available balance</p>
              <p className="text-[34px] leading-tight font-bold tracking-[-0.02em]">{card.balanceMicro === null ? "Not reported" : formatUsd(card.balanceMicro)}</p>
              {card.balanceAsOf && <p className="text-[13px] text-ink-3">{isDemo ? "Sample balance" : "Reported by the card provider"}, <Time at={card.balanceAsOf} /></p>}
              <Rows className="mt-3 border-t">
                <Row label="Attributed to sales">{formatUsd(attributed)}</Row>
                {summary.card.setAside > 0n && <Row label="Set aside">{formatUsd(summary.card.setAside)}</Row>}
                {summary.card.unresolved > 0n && <Row label="Unresolved, not on this card">{formatUsd(summary.card.unresolved)}</Row>}
                <Row label="Currency">{card.currency}</Row>
                {card.kind && <Row label="Type">{CARD_KIND[card.kind].label}</Row>}
                <Row label="Status">{CARD_STATUS[card.status]}</Row>
                {card.last4 && <Row label="Card number">•••• {card.last4}</Row>}
              </Rows>
              {summary.card.setAside > 0n && (
                <Notice className="mt-3">A purchase had no USD figure, so TRAZA can&apos;t tell how much of your credit it used. The credit that was on the card at the time is set aside until the provider supplies one. Funds you add now aren&apos;t affected.</Notice>
              )}
              {summary.card.unresolved > 0n && (
                <Notice tone="bad" className="mt-3">The card provider received {formatUsd(summary.card.unresolved)} that didn&apos;t reach your card. You can&apos;t use it, and it isn&apos;t counted in your card balance or your unused proceeds. See which funding it belongs to under Funding.</Notice>
              )}
              <div className="mt-3 space-y-3">
                <div className="flex flex-wrap gap-2">
                  {provider.canFreeze && (canPay || card.status === "frozen") && <FreezeButton frozen={card.status === "frozen"} />}
                  {provider.listTransactions && card.providerRef && <RefreshCardButton stale={isOutOfDate(card)} />}
                </div>
                <CardDetailsNote environment={session.environment} />
              </div>
            </Panel>
          )}
        </div>
        <div className="space-y-5">
          {isDemo && <SimulatePurchase merchants={DEMO_MERCHANTS.map((m) => ({ id: m.id, name: m.name, category: m.category, currency: m.currency, suggestedMinor: `${m.suggestedMinor}` }))} />}
          {session.environment === "sandbox" && canPay && <SimulateTestPurchase />}
          <Panel className="overflow-hidden">
            <Tabs
              label="Card history"
              tabs={[
                {
                  value: "purchases",
                  label: "Transactions",
                  content: spending.length ? <ActivityList items={spending} /> : (
                    <EmptyState icon={<ShoppingBag />} title="No card transactions yet">{isDemo ? "Add funds, then simulate a purchase to see it here." : session.environment === "sandbox" ? (canPay ? "Simulate a purchase to see it here." : "Once you have an active test card, simulate a purchase to see it here.") : "Purchases appear here once the card provider reports them."}</EmptyState>
                  ),
                },
                { value: "funding", label: "Funding", content: <FundingList items={fundings} /> },
              ]}
            />
          </Panel>
        </div>
      </div>
    </>
  );
}

/** For someone without a card, or whose last one is no use any more. */
function GetCard({ last, environment }: { last: Card | undefined; environment: Environment }) {
  const test = environment === "sandbox";
  return (
    <Panel className="border-dashed border-line-strong">
      <EmptyState
        icon={<CreditCard />}
        title={!last ? "You don't have a card yet" : last.status === "closed" ? "Your card is closed" : "Your card couldn't be issued"}
        action={<Button asChild><Link href="/card/fund">{test ? "Get a test card" : "Get a card"}</Link></Button>}
      >
        {last?.status === "failed" && "See what happened to its payment under Funding. "}
        {test ? "The card comes from Vibed's test system. It isn't real, and no USDC leaves your wallet." : "Your first funds pay for the card, and the rest goes on it."}
      </EmptyState>
    </Panel>
  );
}
