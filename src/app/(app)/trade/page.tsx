import type { Metadata } from "next";
import { JourneyStrip } from "@/components/journey";
import { NotConnected } from "@/components/not-connected";
import { TradeDesk } from "@/components/trade/trade-desk";
import { PageHeader } from "@/components/ui/panel";
import { currentStep } from "@/lib/journey";
import { config } from "@/server/config";
import { scopeOf } from "@/server/money-trail/ledger";
import { getSummary } from "@/server/money-trail/queries";
import { isConnected, tradingProvider } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Trade" };

export default async function TradePage() {
  const session = await requireSession();
  const header = <PageHeader title="Trade" description="Sell a token for USDC. What you receive is your sale proceeds, ready to add to your card." />;
  const connected = isConnected(session.environment);
  if (!connected.trading) {
    return <>{header}<NotConnected what="Trading" demo={config().environments.includes("demo")} /></>;
  }
  const provider = tradingProvider(session.environment);
  const [tokens, holdings, summary] = await Promise.all([provider.searchTokens(""), provider.getHoldings({ walletId: session.walletId, address: session.address }), getSummary(scopeOf(session))]);
  return (
    <>
      {header}
      {connected.cards && <JourneyStrip step={currentStep(summary)} hints={{ 1: "Choose a token, enter how much to sell, then review the sale." }} />}
      <TradeDesk
        isDemo={session.environment === "demo"}
        usdcMicro={`${holdings.usdcMicro}`}
        tokens={tokens.map((t) => ({ ...t, pricePico: t.pricePico === null ? null : `${t.pricePico}`, held: `${holdings.tokens[t.mint] ?? 0n}` }))}
      />
    </>
  );
}
