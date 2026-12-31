"use client";
import { ArrowRight, Bell, ChevronDown, LogOut, Monitor, Moon, Settings, Sun } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { DropdownMenu as M, Popover } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ENVIRONMENT_LABEL, type Environment } from "@/lib/evidence";
import { shortAddress } from "@/lib/labels";
import { accountLost, connect, solanaAccounts, useSolanaWallets, WALLET_KEY, type SolanaWallet } from "@/lib/wallets";
import { StatusBadge } from "../ui/badge";
import { Time } from "../ui/time";
import { useToast } from "../ui/toast";

const itemClass = "flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm outline-none data-[disabled]:cursor-default data-[disabled]:opacity-60 data-[highlighted]:bg-sunken [&_svg]:size-4";
const menuClass = "z-50 min-w-60 rounded-xl border bg-surface p-1.5 shadow-float";
const trigger = "relative flex h-9 items-center gap-2 rounded-control px-2.5 text-sm font-semibold hover:bg-sunken after:absolute after:-inset-1";

export type EnvironmentOption = { value: Environment; enabled: boolean; reason: string | null; /** Where to go to be able to use it. */ href?: string };

export function EnvironmentMenu({ current, options }: { current: Environment; options: EnvironmentOption[] }) {
  const router = useRouter();
  const toast = useToast();
  const change = async (environment: Environment) => {
    try {
      await api("/api/session/environment", { environment });
      router.push("/dashboard");
      router.refresh();
    } catch (e) {
      toast(errorMessage(e), "bad");
    }
  };
  return (
    <M.Root>
      <M.Trigger className={cn(trigger, "border", current === "live" ? "border-line-strong" : "border-dashed border-line-strong bg-warn-bg text-warn hover:bg-warn-bg")}>
        <span className="sr-only">Environment: </span>{ENVIRONMENT_LABEL[current]}
        <ChevronDown className="size-3.5" aria-hidden />
      </M.Trigger>
      <M.Portal>
        <M.Content align="start" sideOffset={6} className={cn(menuClass, "w-72")}>
          <M.Label className="px-2.5 pt-1.5 pb-1 text-[13px] text-ink-3">Records never mix between environments</M.Label>
          <M.RadioGroup value={current} onValueChange={(v) => change(v as Environment)}>
            {options.map((o) => {
              const text = (
                <span className="flex-1">
                  <span className="block font-semibold">{ENVIRONMENT_LABEL[o.value]}</span>
                  {o.reason && <span className="block text-[13px] text-ink-2">{o.reason}</span>}
                </span>
              );
              const circle = "mt-1 grid size-3.5 shrink-0 place-items-center rounded-full border border-line-strong";
              return o.href ? (
                <M.Item key={o.value} asChild><Link href={o.href} className={cn(itemClass, "items-start")}><span className={circle} aria-hidden />{text}<ArrowRight className="mt-0.5" aria-hidden /></Link></M.Item>
              ) : (
                <M.RadioItem key={o.value} value={o.value} disabled={!o.enabled} className={cn(itemClass, "items-start")}>
                  <span className={circle}><M.ItemIndicator className="size-2 rounded-full bg-ink" /></span>{text}
                </M.RadioItem>
              );
            })}
          </M.RadioGroup>
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}

export async function signOut(query = "") {
  await api("/api/auth/logout").catch(() => {});
  localStorage.removeItem(WALLET_KEY);
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load drops cached private pages
  window.location.assign(`/sign-in${query}`);
}

export function AccountMenu({ address, environment }: { address: string; environment: Environment }) {
  const { theme, setTheme } = useTheme();
  return (
    <M.Root>
      <M.Trigger className={cn(trigger, "border border-line-strong")} aria-label={`Account, wallet ${shortAddress(address)}`}>
        <span className="size-2 rounded-full bg-sale" aria-hidden />
        <span className="font-mono text-[13px]">{shortAddress(address)}</span>
        <ChevronDown className="size-3.5" aria-hidden />
      </M.Trigger>
      <M.Portal>
        <M.Content align="end" sideOffset={6} className={menuClass}>
          <M.Label className="px-2.5 pt-1.5 pb-2 text-[13px] text-ink-2">{environment === "demo" ? "Demo wallet, not on Solana" : "Signed in with your wallet"}</M.Label>
          <M.Item asChild><Link href="/settings" className={itemClass}><Settings aria-hidden /> Settings</Link></M.Item>
          <M.Separator className="my-1.5 h-px bg-line" />
          <M.RadioGroup value={theme} onValueChange={setTheme} aria-label="Theme">
            {([["light", "Light", Sun], ["dark", "Dark", Moon], ["system", "Match device", Monitor]] as const).map(([value, label, Icon]) => (
              <M.RadioItem key={value} value={value} className={itemClass} onSelect={(e) => e.preventDefault()}>
                <Icon aria-hidden /> <span className="flex-1">{label}</span>
                <M.ItemIndicator><span className="block size-2 rounded-full bg-ink" /></M.ItemIndicator>
              </M.RadioItem>
            ))}
          </M.RadioGroup>
          <M.Separator className="my-1.5 h-px bg-line" />
          <M.Item className={itemClass} onSelect={() => signOut()}><LogOut aria-hidden /> Sign out</M.Item>
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}

export type Notification = { id: string; title: string; status: string; at: string; href: string };

export function Notifications({ items, pending }: { items: Notification[]; pending: number }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className={cn(trigger, "px-2")} aria-label={pending ? `Notifications, ${pending} in progress` : "Notifications"}>
        <Bell className="size-4.5" aria-hidden />
        {pending > 0 && <span className="absolute top-1 right-1 size-2.5 rounded-full bg-purchase ring-2 ring-canvas" aria-hidden />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={12} className="z-50 w-80 rounded-xl border bg-surface p-1.5 shadow-float">
          <p className="px-2.5 pt-1.5 pb-2 text-sm font-semibold">{pending ? `${pending} in progress` : "Recent updates"}</p>
          {items.length === 0 && <p className="px-2.5 pb-3 text-sm text-ink-2">Nothing yet. Updates on your sales, card funding and purchases appear here.</p>}
          {items.map((n) => (
            <Link key={n.id} href={n.href} onClick={() => setOpen(false)} className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 hover:bg-sunken">
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{n.title}</span>
                <span className="block text-[13px] text-ink-3"><Time at={n.at} /></span>
              </span>
              <StatusBadge status={n.status} />
            </Link>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Finishes operations left in progress by a closed tab, then refreshes the page's data. */
export function PendingSync({ pending, unpaid }: { pending: number; /** How many of them only wait for the person to pay. */ unpaid: number }) {
  const router = useRouter();
  const every = unpaid === pending ? 15_000 : 2_500;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(async () => {
      const result = await api<{ pending: number }>("/api/operations/sync").catch(() => null);
      if (result && result.pending !== pending) router.refresh();
    }, every);
    return () => clearInterval(timer);
  }, [pending, every, router]);
  return null;
}

/**
 * Signs out when the wallet behind a live session disconnects or switches
 * account, including a switch made while TRAZA was closed.
 */
export function WalletWatcher({ address }: { address: string }) {
  const wallets = useSolanaWallets();
  const seen = useRef(false);
  useEffect(() => {
    const wallet = wallets.find((w) => w.name === localStorage.getItem(WALLET_KEY));
    const events = wallet?.features["standard:events"];
    if (!wallet || !events) return;
    const check = (accounts: SolanaWallet["accounts"]) => {
      const shared = solanaAccounts(accounts);
      if (accountLost(shared, address, seen.current)) void signOut("?disconnected=1");
      else if (shared.length) seen.current = true;
    };
    const off = events.on("change", ({ accounts }) => accounts && check(accounts));
    connect(wallet, true).then(() => check(wallet.accounts)).catch(() => {});
    return off;
  }, [wallets, address]);
  return null;
}
