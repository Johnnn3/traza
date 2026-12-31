import { LoaderCircle, Snowflake } from "lucide-react";
import { Logo } from "@/components/logo";
import { CARD_STATUS, type CardStatus } from "@/lib/cards";
import { cn } from "@/lib/cn";
import type { Environment } from "@/lib/evidence";

const BADGE: Record<Environment, string> = { demo: "Sample card", sandbox: "Test card", live: "Virtual" };

/** Drawn from display data only. TRAZA never holds the full number, expiry or CVV. */
export function CardVisual({ last4, status, environment }: { last4: string | null; status: CardStatus; environment: Environment }) {
  const usable = status === "active";
  const label = CARD_STATUS[status];
  return (
    <div role="img" aria-label={`Virtual card${last4 ? ` ending ${last4}` : ""}${usable ? "" : `, ${label.toLowerCase()}`}`} className="relative aspect-[1.586] w-full max-w-[380px] overflow-hidden rounded-2xl bg-[#0b2c24] text-[#eaf5f0] shadow-float">
      <svg viewBox="0 0 380 240" preserveAspectRatio="none" className={cn("absolute inset-0 size-full transition-[filter]", !usable && "grayscale")} aria-hidden>
        <path d="M0 92C130 92 150 172 380 172V226C150 226 130 146 0 146Z" fill="#3ecb9c" opacity=".5" />
        <path d="M0 146C130 146 170 112 380 112V172C170 172 130 176 0 176Z" fill="#7ea2f7" opacity=".5" />
        <path d="M0 176C140 176 200 72 380 72V112C200 112 140 200 0 200Z" fill="#ff8a5e" opacity=".6" />
      </svg>
      <div className="relative flex h-full flex-col justify-between p-5">
        <div className="flex items-start justify-between">
          <Logo className="text-base" />
          <span className="rounded-full bg-[#0b2c24] px-2.5 py-0.5 text-[12.5px] font-bold">{BADGE[environment]}</span>
        </div>
        <p className="self-start rounded-md bg-[#0b2c24] px-2 py-0.5 text-lg font-semibold tracking-[0.12em]">•••• {last4 ?? "••••"}</p>
      </div>
      {!usable && (
        <div className="absolute inset-0 grid place-items-center bg-[#0b2c24]/70">
          <span className="flex items-center gap-2 rounded-full bg-[#eaf5f0] px-4 py-1.5 text-sm font-bold text-[#0b2c24]">{status === "frozen" ? <Snowflake className="size-4" aria-hidden /> : <LoaderCircle className="size-4" aria-hidden />} {label}</span>
        </div>
      )}
    </div>
  );
}
