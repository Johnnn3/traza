import type { ReactNode } from "react";
import Link from "next/link";
import { Logo } from "@/components/logo";
import { BottomNav, SideNav } from "@/components/shell/nav";
import { AccountMenu, EnvironmentMenu, Notifications, PendingSync, WalletWatcher, type EnvironmentOption } from "@/components/shell/topbar";
import { ENVIRONMENTS } from "@/lib/evidence";
import { config } from "@/server/config";
import { scopeOf } from "@/server/money-trail/ledger";
import { getActivity } from "@/server/money-trail/queries";
import { pendingOperations } from "@/server/operations";
import { isConnected } from "@/server/providers";
import { requireSession } from "@/server/session";

const DESCRIPTION = { demo: "Sample data only", sandbox: "Provider test data", live: "Your real wallet" };

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  const scope = scopeOf(session);
  const [recent, pending] = await Promise.all([getActivity(scope, 6), pendingOperations(scope)]);
  const enabled = config().environments;
  const options: EnvironmentOption[] = ENVIRONMENTS.map((value) => {
    if (!enabled.includes(value)) return { value, enabled: false, reason: "Not set up on this server" };
    if (value === "sandbox" && !isConnected(value).trading && !isConnected(value).cards) return { value, enabled: false, reason: "Not connected to a provider yet" };
    if (value === "live" && !session.hasVerifiedWallet) return { value, enabled: false, reason: "Sign in with your Solana wallet to open it", href: "/sign-in?wallet=1" };
    if (value !== "demo" && !session.hasVerifiedWallet) return { value, enabled: false, reason: "Sign in with a Solana wallet to use this" };
    return { value, enabled: true, reason: DESCRIPTION[value] };
  });

  return (
    <div className="lg:grid lg:grid-cols-[236px_minmax(0,1fr)]">
      <a href="#main" className="sr-only z-50 rounded-control bg-primary px-4 py-2 text-on-primary focus:not-sr-only focus:fixed focus:top-3 focus:left-3">Skip to content</a>
      <aside className="sticky top-0 hidden h-dvh flex-col border-r px-3 py-5 lg:flex print:hidden">
        <Link href="/dashboard" className="mb-7 self-start rounded-md px-3"><Logo /></Link>
        <SideNav />
        <p className="mt-auto px-3 text-[13px] text-ink-3">Every spend has a story.</p>
      </aside>
      <div className="min-w-0">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-2 border-b bg-canvas px-4 sm:px-8 print:hidden">
          <div className="flex items-center gap-3">
            <Link href="/dashboard" className="flex lg:hidden" aria-label="TRAZA overview"><Logo className="text-base max-[430px]:[&]:gap-0 max-[430px]:text-[0px] max-[430px]:[&_svg]:size-6" /></Link>
            <EnvironmentMenu current={session.environment} options={options} />
            {session.environment !== "live" && <span className="hidden text-sm text-ink-2 md:inline">{session.environment === "demo" ? "Everything here is sample data" : "Test data only"}</span>}
          </div>
          <div className="flex items-center gap-1.5">
            <Notifications pending={pending.count} items={recent.map((a) => ({ id: a.id, title: a.title, status: a.status, at: a.at.toISOString(), href: a.href }))} />
            <AccountMenu address={session.address} environment={session.environment} />
          </div>
        </header>
        <main id="main" className="mx-auto max-w-6xl px-4 pt-7 pb-28 sm:px-8 lg:pb-12">{children}</main>
      </div>
      <BottomNav />
      <PendingSync pending={pending.count} />
      {session.environment !== "demo" && <WalletWatcher address={session.address} />}
    </div>
  );
}
