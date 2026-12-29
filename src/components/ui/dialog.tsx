"use client";
import { X } from "lucide-react";
import { Dialog as D } from "radix-ui";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import { Button } from "./button";
import { Notice } from "./panel";

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  locked,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  /** Prevents closing while something can't be interrupted. */
  locked?: boolean;
  className?: string;
}) {
  return (
    <D.Root open={open} onOpenChange={(next) => (!locked || next) && onOpenChange(next)}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-[#06100d]/55 [animation:overlay-in_.15s_ease-out]" />
        <D.Content
          {...(description ? {} : { "aria-describedby": undefined })}
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 max-h-[92dvh] overflow-y-auto rounded-t-2xl border bg-surface p-5 shadow-float [animation:dialog-in_.2s_ease-out] sm:inset-auto sm:top-1/2 sm:left-1/2 sm:w-[calc(100vw-2rem)] sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:p-6",
            className,
          )}
        >
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <D.Title className="text-lg font-bold">{title}</D.Title>
              {description && <D.Description className="mt-1 text-sm text-ink-2">{description}</D.Description>}
            </div>
            {!locked && (
              <D.Close className="-m-2 grid size-9 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-sunken" aria-label="Close">
                <X className="size-4.5" aria-hidden />
              </D.Close>
            )}
          </div>
          {children}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/** Asks before something consequential. Stays open and shows the error if it fails. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel,
  danger,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => { setError(null); onOpenChange(o); }} title={title} locked={busy}>
      <div className="space-y-3 text-sm text-ink-2">{children}</div>
      {error && <Notice tone="bad" className="mt-4">{error}</Notice>}
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
        <Button variant={danger ? "danger" : "primary"} loading={busy} onClick={run}>{confirmLabel}</Button>
      </div>
    </Dialog>
  );
}
