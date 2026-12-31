"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { BalanceCheckStatus } from "@/lib/evidence";
import { parseMicro } from "@/lib/money";
import { Button } from "./ui/button";
import { ConfirmDialog, Dialog } from "./ui/dialog";
import { Field } from "./ui/field";
import { useToast } from "./ui/toast";

export function LoadHistoryButton({ variant = "secondary" }: { variant?: "primary" | "secondary" }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant={variant}
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api("/api/demo/history");
          toast("Sample history added");
          router.refresh();
        } catch (e) {
          toast(errorMessage(e), "bad");
        } finally {
          setBusy(false);
        }
      }}
    >
      Add sample history
    </Button>
  );
}

/** Moves sample USDC out of the demo wallet the way someone might from their wallet app, so the balance check has something to find. */
export function SimulateTransferButton() {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const amount = parseMicro(text);
    if (!amount) return setError("Enter a valid amount.");
    setBusy(true);
    setError(null);
    try {
      const { status } = await api<{ status: BalanceCheckStatus }>("/api/demo/transfers", { amountMicro: `${amount}` });
      toast(status === "reconciled" ? "Transfer sent, and noticed by the balance check" : "Transfer sent");
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof ApiError ? (e.fields.amount ?? e.message) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant="secondary" onClick={() => { setText("20"); setError(null); setOpen(true); }}>Simulate a transfer out</Button>
      <Dialog open={open} onOpenChange={setOpen} locked={busy} title="Simulate a transfer out" description="Sends sample USDC out of the demo wallet without telling TRAZA, as if you had used your wallet app.">
        <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Field label="Amount" inputMode="decimal" autoComplete="off" value={text} error={error} suffix="USDC" hint="Sale proceeds are treated as leaving first, earliest sale first." onChange={(e) => { setText(e.target.value); setError(null); }} />
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" loading={busy}>Send sample USDC</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

export function ResetDemoButton() {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)}>Reset demo</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Reset the demo?"
        confirmLabel="Reset demo"
        danger
        onConfirm={async () => {
          await api("/api/demo/reset");
          toast("Demo reset");
          router.push("/dashboard");
          router.refresh();
        }}
      >
        <p>You&apos;ll get a new demo wallet with its opening sample balances. Your current sample sales, purchases and receipts will no longer be visible, and any public receipt links will stop working.</p>
      </ConfirmDialog>
    </>
  );
}

export function SwitchToDemoButton() {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api("/api/session/environment", { environment: "demo" });
          toast("You're in the demo. Use the menu at the top to go back.");
          router.refresh();
        } catch (e) {
          toast(errorMessage(e), "bad");
        } finally {
          setBusy(false);
        }
      }}
    >
      Try it in the demo
    </Button>
  );
}
