import { ArrowLeft } from "lucide-react";
import Link from "next/link";

export const BackLink = ({ href, children }: { href: string; children: string }) => (
  <Link href={href} className="mb-3 inline-flex items-center gap-1.5 text-sm font-semibold text-ink-2 hover:text-ink"><ArrowLeft className="size-4" aria-hidden /> {children}</Link>
);
