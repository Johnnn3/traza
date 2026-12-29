"use client";
import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/cn";

export const inputClass =
  "h-11 w-full rounded-control border border-line-strong bg-surface px-3 text-[15px] text-ink placeholder:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-0 aria-invalid:border-bad";

export function Field({
  label,
  hint,
  error,
  action,
  suffix,
  className,
  ...props
}: ComponentProps<"input"> & { label: string; hint?: ReactNode; error?: string | null; action?: ReactNode; suffix?: ReactNode }) {
  const id = useId();
  const described = [error ? `${id}-error` : null, hint ? `${id}-hint` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-sm font-semibold">{label}</label>
        {action}
      </div>
      <div className="relative">
        <input id={id} aria-invalid={!!error || undefined} aria-describedby={described} className={cn(inputClass, suffix && "pr-20", className)} {...props} />
        {suffix && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm font-semibold text-ink-2">{suffix}</span>}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="mt-1.5 text-sm text-bad">{error}</p>}
      {hint && <div id={`${id}-hint`} className="mt-1.5 text-sm text-ink-3">{hint}</div>}
    </div>
  );
}
