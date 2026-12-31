"use client";
import { Search } from "lucide-react";
import { useState } from "react";
import { inputClass } from "@/components/ui/field";
import { cn } from "@/lib/cn";
import { formatUnits, formatUsd, mulDiv } from "@/lib/money";

export type DeskToken = { mint: string; symbol: string; name: string; decimals: number; description: string | null; pricePico: string | null; held: string };

export const priceText = (pico: string | null) => {
  if (!pico) return "No price available";
  const v = BigInt(pico);
  return `$${formatUnits(v, 12, v >= 10n ** 11n ? { min: 2, max: 2 } : { max: 8 })}`;
};
/** What `amount` base units are worth in micro-USDC, or null without a price. */
export const worth = (amount: bigint, t: DeskToken) => (t.pricePico ? mulDiv(amount, BigInt(t.pricePico), 10n ** BigInt(t.decimals) * 1_000_000n) : null);

/** Every token with its price and what the wallet holds. The price moves under the name where there's no room for a column. */
export function TokenList({ tokens, selected, onSelect, isDemo }: { tokens: DeskToken[]; selected?: string; onSelect: (mint: string) => void; isDemo: boolean }) {
  const [query, setQuery] = useState("");
  const shown = tokens.filter((t) => `${t.symbol} ${t.name} ${t.mint}`.toLowerCase().includes(query.trim().toLowerCase()));
  const priceLabel = isDemo ? "Sample price" : "Price";
  const columns = "grid grid-cols-[minmax(0,1fr)_auto] gap-4 px-5 @min-[440px]:grid-cols-[minmax(0,1.4fr)_1fr_1fr]";
  return (
    <div className="@container">
      <div className="relative p-4">
        <Search className="pointer-events-none absolute top-1/2 left-7 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, symbol or mint" aria-label="Search tokens" className={cn(inputClass, "pl-10")} />
      </div>
      <div className={cn(columns, "border-y bg-sunken/60 py-2 text-[13px] font-semibold text-ink-2")}>
        <span>Token<span className="@min-[440px]:hidden"> and {priceLabel.toLowerCase()}</span></span>
        <span className="hidden text-right @min-[440px]:block">{priceLabel}</span>
        <span className="text-right">You hold</span>
      </div>
      <ul className="divide-y">
        {shown.map((t) => {
          const held = BigInt(t.held);
          const total = worth(held, t);
          return (
            <li key={t.mint}>
              <button
                type="button"
                aria-pressed={t.mint === selected}
                onClick={() => onSelect(t.mint)}
                className={cn(columns, "w-full items-center py-3 text-left hover:bg-sunken/60 focus-visible:-outline-offset-2", t.mint === selected && "bg-sunken shadow-[inset_3px_0_0_var(--sale)]")}
              >
                <span className="min-w-0">
                  <span className="block font-semibold">{t.symbol}</span>
                  <span className="block truncate text-[13px] text-ink-2">{t.name}</span>
                  <span className="block text-[13px] text-ink-2 @min-[440px]:hidden">{priceText(t.pricePico)}</span>
                </span>
                <span className="hidden text-right @min-[440px]:block">{priceText(t.pricePico)}</span>
                <span className="text-right">
                  <span className="block font-medium">{formatUnits(held, t.decimals, { max: 4 })}</span>
                  {total !== null && <span className="block text-[13px] text-ink-3">{formatUsd(total)}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {shown.length === 0 && <p className="px-5 py-10 text-center text-sm text-ink-2">No tokens match &ldquo;{query}&rdquo;. Try a symbol such as SOL.</p>}
    </div>
  );
}
