import { ArrowRight, Unplug } from "lucide-react";
import Link from "next/link";
import { SwitchToDemoButton } from "./demo-tools";
import { Button } from "./ui/button";
import { EmptyState, Panel, PanelHeader, Row, Rows } from "./ui/panel";

/** Shown wherever an environment has no provider. Never replaced with sample data. */
export function NotConnected({ what, demo }: { what: string; demo: boolean }) {
  return (
    <Panel>
      <EmptyState
        icon={<Unplug />}
        title={`${what} isn't available yet`}
        action={<>{demo && <SwitchToDemoButton />}<Button asChild variant="secondary"><Link href="/dashboard">Back to Overview</Link></Button></>}
      >
        TRAZA isn&apos;t connected to a provider for this yet, so nothing here can move real money.
        {demo && " The demo shows how it works with sample data, and you can switch back at any time."}
      </EmptyState>
    </Panel>
  );
}

/** What the Sandbox is for, since only the card can be tested in it. */
export function SandboxIntro({ hasCard }: { hasCard: boolean }) {
  return (
    <Panel className="mb-5">
      <PanelHeader
        title="Here you can test the card"
        description="Vibed's test system plays the card provider, so no card is real and no USDC leaves your wallet. It has no test version of token sales. That's why purchases here aren't attributed to a sale."
        action={<Button asChild><Link href={hasCard ? "/card" : "/card/fund"}>{hasCard ? "Go to My Card" : "Get a test card"} <ArrowRight aria-hidden /></Link></Button>}
      />
    </Panel>
  );
}

/** What someone can and can't do in an environment that is only partly connected, in place of steps they couldn't finish. */
export function ConnectionStatus({ environment, trading, cards, demo }: { environment: string; trading: boolean; cards: boolean; demo: boolean }) {
  const label = (on: boolean) => (on ? "Ready" : <span className="text-ink-2">Not connected yet</span>);
  const missing = !trading && !cards ? "Trading and cards aren't" : trading ? "The card isn't" : "Trading isn't";
  return (
    <Panel className="mb-5">
      <PanelHeader title={`${environment} isn't fully set up yet`} description={`Your wallet is signed in. ${missing} connected yet, so a Money Trail can't be completed here for now.`} />
      <Rows className="border-t px-5">
        <Row label="Wallet sign-in">Ready</Row>
        <Row label="Selling tokens">{label(trading)}</Row>
        <Row label="Virtual card">{label(cards)}</Row>
      </Rows>
      {demo && (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t px-5 py-4">
          <p className="max-w-[52ch] text-sm text-ink-2">You can go through every step in the demo. It uses sample data only, and your {environment} records stay separate.</p>
          <SwitchToDemoButton />
        </div>
      )}
    </Panel>
  );
}
