import { Unplug } from "lucide-react";
import { SwitchToDemoButton } from "./demo-tools";
import { EmptyState, Panel } from "./ui/panel";

/** Shown wherever an environment has no provider. Never replaced with sample data. */
export function NotConnected({ what, demo }: { what: string; demo: boolean }) {
  return (
    <Panel>
      <EmptyState icon={<Unplug />} title={`${what} isn't available yet`} action={demo ? <SwitchToDemoButton /> : undefined}>
        TRAZA is waiting on its provider connection for this environment, so nothing here can move real money yet.
        {demo && " You can try the full experience with sample data in the demo."}
      </EmptyState>
    </Panel>
  );
}
