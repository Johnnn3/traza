import type { Metadata } from "next";
import { NotConnected } from "@/components/not-connected";
import { TradeDesk } from "@/components/trade/trade-desk";
import { PageHeader } from "@/components/ui/panel";
import { config } from "@/server/config";
import { isConnected, tradingProvider } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Trade" };

export default async function TradePage() {
  const session = await requireSession();
  const header = <PageHeader title="Trade" description="Sell tokens for USDC. Each completed sale adds proceeds your card purchases can be attributed to." />;
  if (!isConnected(session.environment).trading) {
    return <>{header}<NotConnected what="Trading" demo={config().environments.includes("demo")} /></>;
  }
  const provider = tradingProvider(session.environment);
  const [tokens, holdings] = await Promise.all([provider.searchTokens(""), provider.getHoldings({ walletId: session.walletId, address: session.address })]);
  return (
    <>
      {header}
      <TradeDesk
        isDemo={session.environment === "demo"}
        usdcMicro={`${holdings.usdcMicro}`}
        tokens={tokens.map((t) => ({ ...t, pricePico: t.pricePico === null ? null : `${t.pricePico}`, held: `${holdings.tokens[t.mint] ?? 0n}` }))}
      />
    </>
  );
}
