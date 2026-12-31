import type { Metadata } from "next";
import { BackLink } from "@/components/back-link";
import { FundForm, type FundingView } from "@/components/card/fund-form";
import { FundingList } from "@/components/funding-list";
import { JourneyStrip } from "@/components/journey";
import { NotConnected } from "@/components/not-connected";
import { Notice, PageHeader, Panel, PanelHeader } from "@/components/ui/panel";
import { currentStep } from "@/lib/journey";
import { findCard, needsNewCard } from "@/server/cards/service";
import { config } from "@/server/config";
import { isOpen, type Funding } from "@/server/money-trail/engine";
import { scopeOf } from "@/server/money-trail/ledger";
import { getSummary, listFundings } from "@/server/money-trail/queries";
import { cardsProvider, isConnected, tradingProvider } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Add funds" };

export default async function FundPage() {
  const session = await requireSession();
  const scope = scopeOf(session);
  const connected = isConnected(session.environment);
  const card = await findCard(scope);
  const test = session.environment === "sandbox";
  const cardKinds = connected.cards && needsNewCard(card) ? cardsProvider(session.environment).issues : [];
  const beingMade = card?.status === "issuing" || card?.status === "activating";
  const header = (
    <PageHeader
      back={<BackLink href="/card">My Card</BackLink>}
      title={cardKinds.length || beingMade ? (test ? "Get a test card" : "Get a card") : "Add funds to your card"}
      description={test ? "Vibed's test system plays the card provider. Nothing here is real, and no USDC leaves your wallet." : "Move USDC from your wallet to your card. Your earliest sale proceeds are used first."}
    />
  );
  if (!connected.cards || (!card && !cardKinds.length)) return <>{header}<NotConnected what="Card funding" demo={config().environments.includes("demo")} /></>;
  const [wallet, fundings, summary] = await Promise.all([
    connected.trading ? tradingProvider(session.environment).getHoldings({ walletId: session.walletId, address: session.address }) : null,
    listFundings(scope, 10),
    getSummary(scope),
  ]);
  // Someone who comes back while their new card is still being paid for or made picks up where they were.
  const unfinished = card && beingMade ? fundings.find((f) => f.cardId === card.id && isOpen(f)) : undefined;
  return (
    <>
      {header}
      {connected.trading && <JourneyStrip step={currentStep(summary)} hints={{ 2: "Enter an amount, then review it before anything moves." }} />}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        {card?.status === "active" || cardKinds.length || unfinished ? (
          <FundForm walletUsdc={wallet && `${wallet.usdcMicro}`} environment={session.environment} cardKinds={cardKinds} unfinished={unfinished && viewOf(unfinished)} />
        ) : (
          <Notice tone="warn">{card?.status === "frozen" ? "Your card is frozen. Unfreeze it on the card page before adding funds." : card?.status === "closed" ? "Your card is closed, so it can't take any more funds." : "Your card isn't ready yet. You can add funds once it's switched on."}</Notice>
        )}
        <Panel className="overflow-hidden"><PanelHeader title="Funding history" /><div className="border-t"><FundingList items={fundings} /></div></Panel>
      </div>
    </>
  );
}

/** The same shape as the API answers with, where amounts are strings. */
const viewOf = (f: Funding): FundingView => ({
  id: f.id,
  status: f.status,
  requestedMicro: `${f.requestedMicro}`,
  estimatedFeeMicro: `${f.estimatedFeeMicro}`,
  issueFeeMicro: f.issueFeeMicro === null ? null : `${f.issueFeeMicro}`,
  creditedMicro: f.creditedMicro === null ? null : `${f.creditedMicro}`,
  actualFeeMicro: f.actualFeeMicro === null ? null : `${f.actualFeeMicro}`,
  failureReason: f.failureReason,
  evidence: f.evidence,
});
