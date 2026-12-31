import type { Metadata } from "next";
import { BackLink } from "@/components/back-link";
import { FundForm } from "@/components/card/fund-form";
import { FundingList } from "@/components/funding-list";
import { JourneyStrip } from "@/components/journey";
import { NotConnected } from "@/components/not-connected";
import { Notice, PageHeader, Panel, PanelHeader } from "@/components/ui/panel";
import { currentStep } from "@/lib/journey";
import { findCard } from "@/server/cards/service";
import { config } from "@/server/config";
import { scopeOf } from "@/server/money-trail/ledger";
import { getSummary, listFundings } from "@/server/money-trail/queries";
import { isConnected, tradingProvider } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Add funds" };

export default async function FundPage() {
  const session = await requireSession();
  const scope = scopeOf(session);
  const header = <PageHeader back={<BackLink href="/card">My Card</BackLink>} title="Add funds to your card" description="Move USDC from your wallet to your card. Your earliest sale proceeds are used first." />;
  const connected = isConnected(session.environment);
  const card = await findCard(scope);
  if (!connected.cards || !card) return <>{header}<NotConnected what="Card funding" demo={config().environments.includes("demo")} /></>;
  const [wallet, fundings, summary] = await Promise.all([
    connected.trading ? tradingProvider(session.environment).getHoldings({ walletId: session.walletId, address: session.address }) : null,
    listFundings(scope, 10),
    getSummary(scope),
  ]);
  return (
    <>
      {header}
      {connected.trading && <JourneyStrip step={currentStep(summary)} hints={{ 2: "Enter an amount, then review it before anything moves." }} />}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        {card.status === "active" ? (
          <FundForm walletUsdc={wallet && `${wallet.usdcMicro}`} isDemo={session.environment === "demo"} />
        ) : (
          <Notice tone="warn">Your card is frozen. Unfreeze it on the card page before adding funds.</Notice>
        )}
        <Panel className="overflow-hidden"><PanelHeader title="Funding history" /><div className="border-t"><FundingList items={fundings} /></div></Panel>
      </div>
    </>
  );
}
