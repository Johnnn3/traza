import type { schema } from "../db";

/** Sample prices. They are not market data and are labelled "Sample price" wherever they appear. */
export const DEMO_TOKENS: Omit<typeof schema.tokens.$inferInsert, "environment">[] = [
  { mint: "demo-mint-sol", symbol: "SOL", name: "Solana", decimals: 9, samplePricePico: 148_200_000_000_000n, description: "Pays for transactions on Solana." },
  { mint: "demo-mint-bonk", symbol: "BONK", name: "Bonk", decimals: 5, samplePricePico: 21_400_000n, description: "A community token on Solana." },
  { mint: "demo-mint-jup", symbol: "JUP", name: "Jupiter", decimals: 6, samplePricePico: 620_000_000_000n, description: "Governance token for Jupiter." },
  { mint: "demo-mint-wif", symbol: "WIF", name: "dogwifhat", decimals: 6, samplePricePico: 1_380_000_000_000n, description: "A community token on Solana." },
  { mint: "demo-mint-pyth", symbol: "PYTH", name: "Pyth Network", decimals: 6, samplePricePico: 310_000_000_000n, description: "Governance token for the Pyth oracle network." },
];

export const USDC = "USDC";
export const CARD_BALANCE = "CARD_BALANCE";

/** Opening balances for a new demo wallet, in base units. */
export const DEMO_HOLDINGS: Record<string, bigint> = {
  "demo-mint-sol": 12_500_000_000n,
  "demo-mint-bonk": 3_800_000_000_000n,
  "demo-mint-jup": 4_200_000_000n,
  "demo-mint-wif": 310_000_000n,
  "demo-mint-pyth": 2_600_000_000n,
  [USDC]: 40_000_000n,
  [CARD_BALANCE]: 0n,
};

export const DEMO_FEE = { flatMicro: 500_000n, bps: 100n, description: "Demo pricing: $0.50 plus 1%" };

/** Fictional merchants. `usdRate` is micro-USD per minor unit. */
export const DEMO_MERCHANTS = [
  { id: "kettle", name: "Copper Kettle Coffee", category: "Café", currency: "USD", suggestedMinor: 1_480n, usdRate: 10_000n, reportsUsd: true },
  { id: "harbor", name: "Harbor & Pine Outfitters", category: "Clothing", currency: "USD", suggestedMinor: 8_600n, usdRate: 10_000n, reportsUsd: true },
  { id: "lumen", name: "Lumen Audio", category: "Electronics", currency: "USD", suggestedMinor: 12_900n, usdRate: 10_000n, reportsUsd: true },
  { id: "atelier", name: "Atelier Nord", category: "Homeware, paid in euros", currency: "EUR", suggestedMinor: 4_200n, usdRate: 10_800n, reportsUsd: true },
  { id: "adunni", name: "Adunni Fabrics", category: "Paid in naira, no USD figure supplied", currency: "NGN", suggestedMinor: 1_850_000n, usdRate: 6n, reportsUsd: false },
] as const;
export type DemoMerchant = (typeof DEMO_MERCHANTS)[number];
