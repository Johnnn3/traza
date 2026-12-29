"use client";
import { ReceiptText } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

export function CreateReceiptButton({ trailId }: { trailId: string }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          router.push(`/receipts/${(await api<{ id: string }>("/api/receipts", { trailId })).id}`);
        } catch (e) {
          toast(errorMessage(e), "bad");
          setBusy(false);
        }
      }}
    >
      {!busy && <ReceiptText aria-hidden />} Create receipt
    </Button>
  );
}
