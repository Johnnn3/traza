import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { Logo } from "@/components/logo";
import { ReceiptArtifact } from "@/components/receipt/receipt-artifact";
import { Button } from "@/components/ui/button";
import { receiptView } from "@/lib/receipt-view";
import { AppError } from "@/server/errors";
import { getPublicReceipt } from "@/server/receipts/service";

const load = cache(async (publicId: string) => {
  await connection();
  try {
    return await getPublicReceipt(publicId);
  } catch (e) {
    if (e instanceof AppError && e.code === "gone") return null;
    if (e instanceof AppError && e.code === "not_found") notFound();
    throw e;
  }
});

export async function generateMetadata({ params }: PageProps<"/r/[publicId]">): Promise<Metadata> {
  const receipt = await load((await params).publicId);
  const robots = { index: false, follow: false };
  if (!receipt) return { title: "Receipt unavailable", robots };
  return { title: `${receipt.purchase.merchant ?? "Card purchase"} receipt`, description: receiptView(receipt).story, robots };
}

export default async function PublicReceiptPage({ params }: PageProps<"/r/[publicId]">) {
  const receipt = await load((await params).publicId);
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-5 py-5 print:hidden">
        <Link href="/" aria-label="TRAZA home"><Logo /></Link>
        <Button asChild variant="secondary" size="sm"><Link href="/sign-in">Try TRAZA</Link></Button>
      </header>
      <main className="flex flex-1 flex-col items-center justify-center px-4 pt-4 pb-14">
        {receipt ? (
          <ReceiptArtifact receipt={receipt} />
        ) : (
          <div className="max-w-md text-center">
            <h1 className="text-3xl font-bold">This receipt isn&apos;t available</h1>
            <p className="mt-2 text-ink-2">The person who made it took it down.</p>
          </div>
        )}
      </main>
    </div>
  );
}
