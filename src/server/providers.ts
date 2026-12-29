import type { Environment } from "@/lib/evidence";
import { DemoCardsProvider } from "./demo/cards-provider";
import { DemoTradingProvider } from "./demo/trading-provider";
import { AppError } from "./errors";
import type { CardsProvider } from "./cards/provider";
import type { TradingProvider } from "./trading/provider";

/**
 * The only place that maps an environment to a provider. Vibed's
 * implementations will be registered here for sandbox and live.
 */
const trading: Partial<Record<Environment, TradingProvider>> = { demo: new DemoTradingProvider() };
const cards: Partial<Record<Environment, CardsProvider>> = { demo: new DemoCardsProvider() };

function pick<T extends { environment: Environment }>(providers: Partial<Record<Environment, T>>, environment: Environment, what: string): T {
  const provider = providers[environment];
  if (!provider) throw new AppError("provider_unavailable", `${what} isn't connected in this environment yet.`);
  // Guards against a registration mistake sending live operations to the demo, or the reverse.
  if (provider.environment !== environment) throw new Error(`Provider registered for the wrong environment: ${environment}`);
  return provider;
}

export const tradingProvider = (e: Environment) => pick(trading, e, "Trading");
export const cardsProvider = (e: Environment) => pick(cards, e, "Card service");
export const isConnected = (e: Environment) => ({ trading: !!trading[e], cards: !!cards[e] });
