"use client";
import { Check, Search, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { EvidenceBadge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, inputClass } from "@/components/ui/field";
import { Notice, Panel, Row, Rows } from "@/components/ui/panel";
import { Segmented } from "@/components/ui/tabs";
import { api, ApiError, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { EvidenceStatus } from "@/lib/evidence";
import { formatUnits, formatUsd, mulDiv, parseMicro, parseUnits, unitsToDecimal } from "@/lib/money";

export type DeskToken = { mint: string; symbol: string; name: string; decimals: number; description: string | null; pricePico: string | null; held: string };
type Trade = {
  id: string;
  side: "sell" | "buy";
  status: string;
  tokenAmount: string;
  quotedUsdcMicro: string;
  minUsdcMicro: string | null;
  slippageBps: number | null;
  networkFeeLamports: string | null;
  quoteExpiresAt: string;
  actualUsdcMicro: string | null;
  failureReason: string | null;
  evidence: EvidenceStatus;
};

const priceText = (pico: string | null) => {
  if (!pico) return "No price";
  const v = BigInt(pico);
  return `$${formatUnits(v, 12, v >= 10n ** 11n ? { min: 2, max: 2 } : { max: 8 })}`;
};
const value = (amount: bigint, t: DeskToken) => (t.pricePico ? mulDiv(amount, BigInt(t.pricePico), 10n ** BigInt(t.decimals) * 1_000_000n) : null);

export function TradeDesk({ tokens: initial, usdcMicro, isDemo }: { tokens: DeskToken[]; usdcMicro: string; isDemo: boolean }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [mint, setMint] = useState(() => (initial.find((t) => BigInt(t.held) > 0n) ?? initial[0])?.mint);
  const [side, setSide] = useState<"sell" | "buy">("sell");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [trade, setTrade] = useState<Trade | null>(null);

  const shown = initial.filter((t) => `${t.symbol} ${t.name} ${t.mint}`.toLowerCase().includes(query.trim().toLowerCase()));
  const token = initial.find((t) => t.mint === mint);
  // Selling is entered in tokens, buying in USDC.
  const parsed = token ? (side === "sell" ? parseUnits(text, token.decimals) : parseMicro(text)) : null;
  const tokenAmount = useMemo(() => {
    if (!token || !parsed) return null;
    if (side === "sell") return parsed;
    return token.pricePico ? mulDiv(parsed, 10n ** BigInt(token.decimals) * 1_000_000n, BigInt(token.pricePico)) : null;
  }, [token, parsed, side]);
  const estimate = token && tokenAmount ? (side === "sell" ? value(tokenAmount, token) : tokenAmount) : null;

  const review = async () => {
    if (!token) return;
    if (!parsed || !tokenAmount) return setError(text.trim() ? `Enter a valid amount with up to ${side === "sell" ? token.decimals : 6} decimal places.` : "Enter an amount.");
    setError(null);
    setQuoting(true);
    try {
      setTrade((await api<{ trade: Trade }>("/api/trades", { side, mint: token.mint, tokenAmount: `${tokenAmount}` })).trade);
    } catch (e) {
      setError(e instanceof ApiError ? (e.fields.amount ?? e.message) : errorMessage(e));
    } finally {
      setQuoting(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
      <Panel className="order-2 overflow-hidden lg:order-1">
        <div className="relative p-4">
          <Search className="pointer-events-none absolute top-1/2 left-7 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, symbol or mint" aria-label="Search tokens" className={cn(inputClass, "pl-10")} />
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-4 border-y bg-sunken/60 px-5 py-2 text-[13px] font-semibold text-ink-2 sm:grid-cols-[minmax(0,1.4fr)_1fr_1fr]">
          <span>Token</span>
          <span className="hidden text-right sm:block">{isDemo ? "Sample price" : "Price"}</span>
          <span className="text-right">You hold</span>
        </div>
        <ul className="divide-y">
          {shown.map((t) => {
            const held = BigInt(t.held);
            const worth = value(held, t);
            return (
              <li key={t.mint}>
                <button
                  type="button"
                  aria-pressed={t.mint === mint}
                  onClick={() => { setMint(t.mint); setText(""); setError(null); }}
                  className={cn("grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-5 py-3 text-left hover:bg-sunken/60 focus-visible:-outline-offset-2 sm:grid-cols-[minmax(0,1.4fr)_1fr_1fr]", t.mint === mint && "bg-sunken shadow-[inset_3px_0_0_var(--sale)]")}
                >
                  <span className="min-w-0"><span className="block font-semibold">{t.symbol}</span><span className="block truncate text-[13px] text-ink-2">{t.name}</span></span>
                  <span className="hidden text-right sm:block">{priceText(t.pricePico)}</span>
                  <span className="text-right"><span className="block font-medium">{formatUnits(held, t.decimals, { max: 4 })}</span>{worth !== null && <span className="block text-[13px] text-ink-3">{formatUsd(worth)}</span>}</span>
                </button>
              </li>
            );
          })}
        </ul>
        {shown.length === 0 && <p className="px-5 py-10 text-center text-sm text-ink-2">No tokens match &ldquo;{query}&rdquo;. Try a symbol such as SOL.</p>}
      </Panel>

      {token && (
        <Panel className="order-1 p-5 lg:sticky lg:top-21 lg:order-2">
          <Segmented label="Trade side" value={side} onChange={(v) => { setSide(v); setText(""); setError(null); }} options={[{ value: "sell", label: "Sell" }, { value: "buy", label: "Buy" }]} />
          <div className="my-5">
            <h2 className="text-lg font-bold">{side === "sell" ? "Sell" : "Buy"} {token.symbol}</h2>
            <p className="text-sm text-ink-2">{token.description} {priceText(token.pricePico)} each{isDemo && " (sample price)"}.</p>
          </div>
          <form noValidate onSubmit={(e) => { e.preventDefault(); void review(); }}>
            <Field
              label={side === "sell" ? "Amount to sell" : "USDC to spend"}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              value={text}
              error={error}
              onChange={(e) => { setText(e.target.value); setError(null); }}
              suffix={side === "sell" ? token.symbol : "USDC"}
              className="h-14 text-2xl font-bold"
              action={<button type="button" className="text-sm font-semibold text-ink-2 underline underline-offset-2 hover:text-ink" onClick={() => { setText(side === "sell" ? unitsToDecimal(BigInt(token.held), token.decimals) : unitsToDecimal(BigInt(usdcMicro), 6)); setError(null); }}>Use max</button>}
              hint={side === "sell" ? `You hold ${formatUnits(token.held, token.decimals, { max: 4 })} ${token.symbol}` : `You hold ${formatUsd(usdcMicro)} in USDC`}
            />
            <Rows className="my-4 border-y">
              <Row label={isDemo ? "Demo estimate" : "Estimated to receive"} strong>
                {estimate === null ? "–" : side === "sell" ? `${formatUsd(estimate)} USDC` : `${formatUnits(estimate, token.decimals, { max: 4 })} ${token.symbol}`}
              </Row>
            </Rows>
            <Button type="submit" size="lg" className="w-full" loading={quoting}>Review {side === "sell" ? "sale" : "purchase"}</Button>
          </form>
          {side === "buy" && <p className="mt-3 text-[13px] text-ink-2">Sale proceeds you spend on tokens can no longer be attributed to card purchases.</p>}
        </Panel>
      )}
      {trade && token && <TradeDialog key={trade.id} initial={trade} token={token} isDemo={isDemo} onClose={() => { setTrade(null); setText(""); router.refresh(); }} />}
    </div>
  );
}

const STEPS = [
  { status: "submitted", label: "Submitted" },
  { status: "confirmed", label: "Confirmed by the network" },
  { status: "finalized", label: "Finalized" },
];
const ORDER = ["quoted", "signed", "submitted", "confirmed", "finalized"];

function TradeDialog({ initial, token, isDemo, onClose }: { initial: Trade; token: DeskToken; isDemo: boolean; onClose: () => void }) {
  const [trade, setTrade] = useState(initial);
  const [simulate, setSimulate] = useState<"success" | "fail">("success");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState(60);
  const reviewing = trade.status === "quoted";
  const running = ["signed", "submitted", "confirmed"].includes(trade.status);
  const expired = reviewing && left <= 0;
  const amount = `${formatUnits(trade.tokenAmount, token.decimals, { max: 6 })} ${token.symbol}`;
  const sell = trade.side === "sell";

  useEffect(() => {
    if (!reviewing) return;
    const tick = () => setLeft(Math.max(0, Math.ceil((new Date(trade.quoteExpiresAt).getTime() - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [reviewing, trade.quoteExpiresAt]);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(async () => {
      try {
        setTrade((await api<{ trade: Trade }>(`/api/trades/${trade.id}/sync`)).trade);
        setError(null);
      } catch (e) {
        setError(errorMessage(e));
      }
    }, 700);
    return () => clearInterval(timer);
  }, [running, trade.id]);

  const close = useCallback(() => {
    if (reviewing) void api(`/api/trades/${trade.id}/cancel`).catch(() => {});
    onClose();
  }, [reviewing, trade.id, onClose]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ trade: Trade; signThis?: string }>(`/api/trades/${trade.id}/confirm`, isDemo ? { simulate } : {});
      if (result.signThis) setError("This provider needs a wallet signature, which this version of TRAZA can't request yet. Nothing was sent.");
      setTrade(result.trade);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const title = reviewing ? `Review ${sell ? "sale" : "purchase"}` : trade.status === "finalized" ? (sell ? "Sale complete" : "Purchase complete") : trade.status === "failed" ? "Transaction failed" : "In progress";
  return (
    <Dialog open onOpenChange={(o) => !o && close()} title={title} locked={busy} description={reviewing ? "Check the details. Nothing happens until you confirm." : undefined}>
      {reviewing && (
        <>
          <Rows className="border-y">
            <Row label={sell ? "You sell" : "You receive"} strong>{amount}</Row>
            <Row label={sell ? (isDemo ? "Demo quote" : "Quoted proceeds") : "You pay"} strong>{formatUsd(trade.quotedUsdcMicro)} USDC</Row>
            {trade.minUsdcMicro && <Row label="Minimum after slippage">{formatUsd(trade.minUsdcMicro)} USDC</Row>}
            {trade.slippageBps !== null && <Row label="Slippage limit">{formatUnits(BigInt(trade.slippageBps), 2)}%</Row>}
            {trade.networkFeeLamports && <Row label={isDemo ? "Sample network fee" : "Network fee"}>{formatUnits(trade.networkFeeLamports, 9)} SOL</Row>}
          </Rows>
          <p className="mt-3 text-sm text-ink-2" role="timer">{expired ? "This quote expired." : `Quote valid for ${left} seconds.`} {sell && "Your sale proceeds are the amount you actually receive, which can differ from the quote."}</p>
          {isDemo && (
            <fieldset className="mt-4 rounded-control border border-dashed border-line-strong p-3">
              <legend className="px-1 text-[13px] font-semibold text-ink-2">Demo outcome</legend>
              <Segmented label="Demo outcome" value={simulate} onChange={setSimulate} options={[{ value: "success", label: "Succeeds" }, { value: "fail", label: "Fails" }]} />
            </fieldset>
          )}
        </>
      )}
      {running && (
        <ol className="space-y-3" aria-live="polite">
          {STEPS.map((s) => {
            const done = ORDER.indexOf(trade.status) >= ORDER.indexOf(s.status);
            return (
              <li key={s.status} className={cn("flex items-center gap-3", !done && "text-ink-3")}>
                <span className={cn("grid size-6 place-items-center rounded-full border-2", done ? "border-sale bg-sale text-white dark:text-[#08211b]" : "animate-pulse border-line-strong")}>{done && <Check className="size-3.5" aria-hidden />}</span>
                <span className="font-medium">{s.label}</span>
              </li>
            );
          })}
          <li className="pt-1 text-sm text-ink-2">You can close this window. TRAZA keeps checking and records the result when it&apos;s final.</li>
        </ol>
      )}
      {trade.status === "finalized" && (
        <div className="text-center">
          <span className="mx-auto grid size-12 place-items-center rounded-full bg-good-bg text-good"><Check aria-hidden /></span>
          <p className="mt-3 text-3xl font-bold">{sell ? formatUsd(trade.actualUsdcMicro ?? "0") : amount}</p>
          <p className="mt-1 text-sm text-ink-2">{sell ? `Actual sale proceeds. The quote was ${formatUsd(trade.quotedUsdcMicro)}.` : `You paid ${formatUsd(trade.actualUsdcMicro ?? "0")}.`}</p>
          <div className="mt-3"><EvidenceBadge status={trade.evidence} /></div>
        </div>
      )}
      {trade.status === "failed" && (
        <div className="flex gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-bad-bg text-bad"><X className="size-4.5" aria-hidden /></span>
          <p className="text-sm text-ink-2">{trade.failureReason} No sale proceeds were recorded.</p>
        </div>
      )}
      {error && <Notice tone="bad" className="mt-4"><span role="alert">{error}</span></Notice>}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        {reviewing && <Button variant="secondary" onClick={close} disabled={busy}>{expired ? "Back" : "Cancel"}</Button>}
        {reviewing && !expired && <Button loading={busy} onClick={confirm}>{isDemo ? "Confirm demo" : "Confirm"} {sell ? "sale" : "purchase"}</Button>}
        {!reviewing && <Button variant="secondary" onClick={close}>{trade.status === "failed" ? "Try again" : "Close"}</Button>}
        {trade.status === "finalized" && sell && <Button asChild><Link href="/card/fund">Add funds to card</Link></Button>}
      </div>
    </Dialog>
  );
}
