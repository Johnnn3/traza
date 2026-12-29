"use client";
import { Button } from "@/components/ui/button";
import { EmptyState, Panel } from "@/components/ui/panel";
import { CircleAlert } from "lucide-react";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <Panel>
      <EmptyState icon={<CircleAlert />} title="This page didn't load" action={<Button onClick={reset}>Try again</Button>}>
        Your records are safe. Try again, and if it keeps happening, quote reference {error.digest ?? "unknown"}.
      </EmptyState>
    </Panel>
  );
}
