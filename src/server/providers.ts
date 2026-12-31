import { ENVIRONMENT_LABEL, type Environment } from "@/lib/evidence";
import type { CardsProvider } from "./cards/provider";
import { DemoBalanceSource } from "./demo/balance-source";
import { DemoCardsProvider } from "./demo/cards-provider";
import { DemoTradingProvider } from "./demo/trading-provider";
import { AppError } from "./errors";
import type { TradingProvider } from "./trading/provider";
import { SolanaBalanceSource } from "./wallet/solana-source";
import type { BalanceSource } from "./wallet/source";

type Registered = { readonly id: string; readonly environment: Environment };

/**
 * Checks a set of providers once, when the server starts. Each one says which
 * environment it is for, so a registration mistake stops the server instead of
 * sending live operations to the demo, or the reverse.
 */
export function register<T extends Registered>(what: string, providers: Partial<Record<Environment, T>>) {
  for (const [environment, provider] of Object.entries(providers) as [Environment, T][]) {
    if (provider.environment !== environment) throw new Error(`${provider.id} is a ${provider.environment} provider and can't be registered for ${environment}`);
  }
  return {
    has: (environment: Environment) => environment in providers,
    find: (environment: Environment): T | undefined => providers[environment],
    /** The provider, or an error that says plainly what is missing. Never another environment's provider. */
    get(environment: Environment): T {
      const provider = providers[environment];
      if (!provider) throw new AppError("provider_unavailable", `${what} isn't connected in the ${ENVIRONMENT_LABEL[environment]} environment yet.`);
      return provider;
    },
  };
}

/**
 * The only place that maps an environment to a provider. Vibed's
 * implementations will be registered here for sandbox and live.
 */
const trading = register<TradingProvider>("Trading", { demo: new DemoTradingProvider() });
const cards = register<CardsProvider>("The card service", { demo: new DemoCardsProvider() });
/** What a sandbox balance would mean depends on Vibed's sandbox, so there is no source for it yet. */
const balanceSources = register<BalanceSource>("Wallet balance checks", { demo: new DemoBalanceSource(), live: new SolanaBalanceSource() });

export const tradingProvider = trading.get;
export const cardsProvider = cards.get;
export const balanceSource = balanceSources.find;
export const isConnected = (e: Environment) => ({ trading: trading.has(e), cards: cards.has(e) });
