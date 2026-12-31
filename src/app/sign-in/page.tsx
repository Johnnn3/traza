import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { ReceiptArtifact } from "@/components/receipt/receipt-artifact";
import { SignIn } from "@/components/sign-in";
import { Notice } from "@/components/ui/panel";
import { SAMPLE_RECEIPT } from "@/lib/sample-receipt";
import { walletSignIn } from "@/server/auth/service";
import { config } from "@/server/config";
import { currentSession } from "@/server/session";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const [session, { ended, disconnected, wallet }] = await Promise.all([currentSession(), searchParams]);
  const { environments } = config();
  const opens = walletSignIn();
  // Someone in the demo may still want to sign in with a wallet. Anyone else signed in has no use for this page.
  const fromDemo = !!wallet && !!opens && session?.environment === "demo" && !session.hasVerifiedWallet;
  if (session && !fromDemo) redirect("/dashboard");
  return (
    <main className="mx-auto grid min-h-dvh max-w-6xl items-center gap-x-16 gap-y-12 px-5 py-8 sm:px-8 lg:grid-cols-[minmax(0,1fr)_440px]">
      <div className="max-w-lg">
        <Logo />
        <h1 className="mt-10 text-[40px] leading-[1.05] font-bold tracking-[-0.03em] sm:text-[52px]">Every spend has a story.</h1>
        <p className="mt-4 mb-9 max-w-[46ch] text-lg text-ink-2">Sell Solana tokens, fund a virtual card, and get a receipt that shows which sales a purchase is attributed to.</p>
        {(ended || disconnected) && (
          <Notice className="mb-6">{disconnected ? "Your wallet disconnected or changed accounts, so we signed you out." : "Your session ended. Sign in again to continue."}</Notice>
        )}
        <SignIn demo={!fromDemo && environments.includes("demo")} opens={opens} fromDemo={fromDemo} />
      </div>
      <div className="mx-auto w-full max-w-[440px] lg:mx-0">
        <ReceiptArtifact receipt={SAMPLE_RECEIPT} />
      </div>
    </main>
  );
}
