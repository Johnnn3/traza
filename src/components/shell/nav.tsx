"use client";
import { ArrowLeftRight, CreditCard, LayoutDashboard, ReceiptText, Settings, Spline } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";

const ITEMS = [
  { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
  { href: "/trade", label: "Trade", icon: ArrowLeftRight },
  { href: "/card", label: "My Card", icon: CreditCard },
  { href: "/trail", label: "Money Trail", icon: Spline },
  { href: "/receipts", label: "Receipts", icon: ReceiptText },
  { href: "/settings", label: "Settings", icon: Settings },
];
const useActive = () => {
  const path = usePathname();
  return (href: string) => path === href || path.startsWith(`${href}/`);
};

export function SideNav() {
  const active = useActive();
  return (
    <nav aria-label="Main" className="space-y-0.5">
      {ITEMS.map(({ href, label, icon: Icon }) => (
        <Link
          key={href}
          href={href}
          aria-current={active(href) ? "page" : undefined}
          className={cn("flex h-10 items-center gap-3 rounded-control px-3 text-[15px] font-medium text-ink-2 hover:bg-sunken hover:text-ink", active(href) && "bg-sunken font-semibold text-ink")}
        >
          <Icon className="size-4.5" aria-hidden /> {label}
        </Link>
      ))}
    </nav>
  );
}

/** Settings lives in the account menu on small screens. */
export function BottomNav() {
  const active = useActive();
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden print:hidden">
      {ITEMS.slice(0, 5).map(({ href, label, icon: Icon }) => (
        <Link
          key={href}
          href={href}
          aria-current={active(href) ? "page" : undefined}
          className={cn("flex h-16 flex-col items-center justify-center gap-1 text-[12px] font-medium text-ink-3", active(href) && "font-semibold text-ink")}
        >
          <Icon className="size-5" aria-hidden /> {label}
        </Link>
      ))}
    </nav>
  );
}
