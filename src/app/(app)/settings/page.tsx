import type { Metadata } from "next";
import { LoadHistoryButton, ResetDemoButton } from "@/components/demo-tools";
import { SignOutButton, ThemeSetting } from "@/components/settings-controls";
import { EvidenceBadge } from "@/components/ui/badge";
import { PageHeader, Panel, PanelHeader, Row, Rows } from "@/components/ui/panel";
import { Reference } from "@/components/ui/refs";
import { Time } from "@/components/ui/time";
import { ENVIRONMENT_LABEL, EVIDENCE, EVIDENCE_STATUSES } from "@/lib/evidence";
import { config } from "@/server/config";
import { scopeOf } from "@/server/money-trail/ledger";
import { getSummary } from "@/server/money-trail/queries";
import { isConnected } from "@/server/providers";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const session = await requireSession();
  const isDemo = session.environment === "demo";
  const connected = isConnected(session.environment);
  const summary = isDemo ? await getSummary(scopeOf(session)) : null;
  const provider = (on: boolean) => (on ? (isDemo ? "Demo provider" : "Connected") : "Not connected");
  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-2">
        <div className="space-y-5">
          <Panel>
            <PanelHeader title="Wallet and session" />
            <Rows className="border-t px-5">
              <Row label="Wallet"><Reference value={session.address} label="wallet address" /></Row>
              <Row label="Sign-in">{isDemo ? "Demo wallet, not on Solana" : "Verified by signature"}</Row>
              <Row label="Session ends"><Time at={session.expiresAt} /></Row>
            </Rows>
            <div className="border-t px-5 py-4"><SignOutButton /></div>
          </Panel>
          <Panel>
            <PanelHeader title="Environment" description="Switch environments from the menu at the top of the page." />
            <Rows className="border-t px-5">
              <Row label="Current">{ENVIRONMENT_LABEL[session.environment]}</Row>
              <Row label="Trading">{provider(connected.trading)}</Row>
              <Row label="Card">{provider(connected.cards)}</Row>
              <Row label="Solana verification">{config().solanaRpcUrl ? "Configured" : "Not configured"}</Row>
            </Rows>
          </Panel>
          <Panel className="p-5"><h2 className="mb-3 font-semibold">Appearance</h2><ThemeSetting /></Panel>
          {isDemo && summary && (
            <Panel className="border-dashed border-line-strong">
              <PanelHeader title="Demo tools" description="Start over with a new demo wallet, or fill an empty demo with a week of sample activity." />
              <div className="flex flex-wrap gap-2 px-5 pb-5">{summary.sales.count === 0 && <LoadHistoryButton />}<ResetDemoButton /></div>
            </Panel>
          )}
        </div>
        <Panel>
          <PanelHeader title="Evidence labels" description="Every event says where its information comes from." />
          <dl className="divide-y border-t">
            {EVIDENCE_STATUSES.map((s) => (
              <div key={s} className="px-5 py-3.5"><dt><EvidenceBadge status={s} /></dt><dd className="mt-1.5 text-sm text-ink-2">{EVIDENCE[s].detail}</dd></div>
            ))}
          </dl>
        </Panel>
      </div>
    </>
  );
}
