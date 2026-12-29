"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/dialog";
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
