import Link from "next/link";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6">
      <Logo />
      <h1 className="mt-8 text-3xl font-bold">We couldn&apos;t find that page</h1>
      <p className="mt-2 text-ink-2">The link may be wrong, or the page may belong to another workspace.</p>
      <Button asChild className="mt-6 self-start"><Link href="/dashboard">Go to your overview</Link></Button>
    </main>
  );
}
