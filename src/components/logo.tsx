import { cn } from "@/lib/cn";

/**
 * Placeholder wordmark. To use a final logo, replace this component only.
 * The mark is the product's idea: one line that splits and arrives.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-[19px] font-extrabold tracking-[0.06em]", className)}>
      <svg viewBox="0 0 24 24" className="size-[1.25em]" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
        <path d="M3 5h5c6 0 3 14 9 14h4" />
        <path d="M3 5h18" opacity=".38" />
      </svg>
      TRAZA
    </span>
  );
}
