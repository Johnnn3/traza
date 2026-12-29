"use client";
import { useId } from "react";
import { EvidenceBadge } from "@/components/ui/badge";
import { Logo } from "@/components/logo";
import { Time } from "@/components/ui/time";
import { cn } from "@/lib/cn";
import { ATTRIBUTION, ENVIRONMENT_LABEL } from "@/lib/evidence";
import { layoutFlow, ribbonPath, type Tone } from "@/lib/flow";
import { formatUsd } from "@/lib/money";
import { receiptView, WITHHELD_LABEL } from "@/lib/receipt-view";
import type { PublicReceipt } from "@/server/receipts/projection";

/** The river sits on a dark ground in both themes, so its colours are fixed. */
const RIVER: Record<Tone, string> = { sale: "#3ecb9c", funding: "#7ea2f7", purchase: "#ff8a5e", muted: "#7d928b" };
const DOT: Record<Tone, string> = { sale: "bg-sale", funding: "bg-funding", purchase: "bg-purchase", muted: "bg-muted-mark" };

/** The shareable receipt. It only ever receives the public projection, so the owner's preview can't differ from what a visitor sees. */
export function ReceiptArtifact({ receipt, className }: { receipt: PublicReceipt; className?: string }) {
  const id = useId();
  const v = receiptView(receipt);
  const { placed, ribbons } = layoutFlow(v.columns, v.links, { length: 100, gap: 4, min: v.columns[0]!.nodes.length > 3 ? 14 : 24 });
  const isLive = receipt.environment === "live";

  return (
    <article data-print-receipt aria-label={`Receipt ${receipt.number}`} className={cn("w-full max-w-[440px] text-ink drop-shadow-[0_18px_30px_rgb(18_32_28/0.18)]", className)}>
      <div className="rounded-t-[20px] bg-[#0b2c24] px-6 pt-6 text-[#eaf5f0]">
        <div className="flex items-center justify-between gap-3">
          <Logo className="text-base" />
          <span className={cn("rounded-full px-2.5 py-0.5 text-[12.5px] font-bold", isLive ? "bg-[#1b463b]" : "border border-dashed border-[#8fb3a6]")}>
            {isLive ? "Live" : receipt.environment === "demo" ? "Sample" : ENVIRONMENT_LABEL[receipt.environment]}
          </span>
        </div>
        <h2 className="mt-7 text-[22px] leading-tight font-semibold break-words">{receipt.purchase.merchant ?? "Card purchase"}</h2>
        {v.headline && <p className="mt-1 text-[44px] leading-none font-bold tracking-[-0.03em] break-words">{v.headline}</p>}
        {v.usdNote && <p className="mt-2 text-sm text-[#a9c7bc]">{v.usdNote}</p>}
        <p className="mt-3 text-[15px] text-[#c9dfd6]">{v.story}</p>
        {receipt.note && <p className="mt-4 border-l-2 border-[#ff8a5e] pl-3 text-[15px] break-words">{receipt.note}</p>}

        <div className="mt-7 [animation:pour-in_.9s_cubic-bezier(.3,0,.1,1)]" role="img" aria-label={`Money Trail: ${v.story}`}>
          {placed.map((row, i) => (
            <div key={v.columns[i]!.title}>
              {i > 0 && (
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="block h-16 w-full" aria-hidden>
                  <defs>
                    {ribbons.map((r, k) => (
                      <linearGradient key={k} id={`${id}-${k}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor={RIVER[r.from]} />
                        <stop offset="1" stopColor={RIVER[r.to]} />
                      </linearGradient>
                    ))}
                  </defs>
                  {ribbons.map((r, k) => r.column === i - 1 && <path key={k} d={ribbonPath(r, true)} fill={`url(#${id}-${k})`} opacity={0.62} />)}
                </svg>
              )}
              <div className="relative h-[46px]">
                {row.map(({ node, start, size }) => (
                  <div key={node.id} className="absolute inset-y-0 overflow-hidden rounded-md px-2 py-1 text-center text-[#08211b]" style={{ left: `${start}%`, width: `${size}%`, background: RIVER[node.tone] }}>
                    <span className="block truncate text-[13px] leading-[19px] font-bold">{node.label}</span>
                    {node.sub && <span className="block truncate text-[13px] leading-[19px] font-medium">{node.sub}</span>}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="h-7" />
      </div>

      <div className="relative bg-surface px-6 pt-6 pb-5">
        <span className="absolute -top-2.5 -left-2.5 size-5 rounded-full bg-canvas print:hidden" aria-hidden />
        <span className="absolute -top-2.5 -right-2.5 size-5 rounded-full bg-canvas print:hidden" aria-hidden />
        <span className="absolute inset-x-5 top-0 border-t-2 border-dashed border-line-strong" aria-hidden />
        <ol>
          {v.events.map((e, i) => (
            <li key={i} className="relative pb-5 pl-6 last:pb-2">
              {i < v.events.length - 1 && <span className="absolute top-3 bottom-[-6px] left-[5px] w-0.5 bg-line" aria-hidden />}
              <span className={cn("absolute top-1.5 left-0 size-3 rounded-full ring-4 ring-surface", DOT[e.tone])} aria-hidden />
              <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                <div className="min-w-0">
                  <p className="font-semibold break-words">{e.title}</p>
                  {e.detail && <p className="text-sm text-ink-2">{e.detail}</p>}
                  <p className="text-[13px] text-ink-3"><Time at={e.at} dateOnly={e.at.length === 10} /></p>
                  {e.signature && (
                    <p className="font-mono text-[12.5px] break-all text-ink-2">
                      {e.explorerUrl ? <a className="underline underline-offset-2" href={e.explorerUrl} rel="noreferrer noopener" target="_blank">{e.signature}</a> : e.signature}
                    </p>
                  )}
                </div>
                <EvidenceBadge status={e.evidence} />
              </div>
            </li>
          ))}
        </ol>

        <div className="mt-3 border-t pt-4 text-[13px] text-ink-2">
          <p className="font-semibold text-ink">{ATTRIBUTION[receipt.purchase.attribution].label}</p>
          <p className="mt-0.5">
            {ATTRIBUTION[receipt.purchase.attribution].short}
            {receipt.unattributedMicro && ` ${formatUsd(receipt.unattributedMicro)} has no recorded sale behind it.`} Attribution links these events by accounting rules, earliest sale first. It doesn&apos;t trace individual USDC.{receipt.attributedMicro && " Amounts are rounded down to the cent."}
          </p>
          {receipt.walletAddress && <p className="mt-3 font-mono text-[12.5px] break-all">{receipt.walletAddress}</p>}
          {receipt.withheld.length > 0 && <p className="mt-3">Not shared by the owner: {receipt.withheld.map((f) => WITHHELD_LABEL[f]).join(", ")}.</p>}
          <div className="mt-4 flex justify-between gap-4 border-t pt-3">
            <span className="font-mono">{receipt.number}</span>
            <span>Created <Time at={receipt.createdOn} dateOnly /></span>
          </div>
          {v.note && <p className="mt-2 font-semibold text-ink">{v.note}</p>}
        </div>
      </div>
      <svg viewBox="0 0 440 10" preserveAspectRatio="none" className="block h-2.5 w-full text-surface" aria-hidden>
        <path fill="currentColor" d={`M0 0H440${Array.from({ length: 22 }, (_, i) => `L${440 - i * 20 - 10} 10L${440 - (i + 1) * 20} 0`).join("")}Z`} />
      </svg>
    </article>
  );
}
