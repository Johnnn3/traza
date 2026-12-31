"use client";
import bs58 from "bs58";
import { ArrowLeft, ArrowRight, Wallet } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import { api, errorMessage } from "@/lib/api";
import { ENVIRONMENT_LABEL } from "@/lib/evidence";
import { connect, isRejection, signMessage, SUGGESTED_WALLETS, UnsupportedWalletError, useSolanaWallets, WALLET_KEY, type SolanaWallet } from "@/lib/wallets";
import { Button } from "./ui/button";
import { Notice } from "./ui/panel";

type Step = { wallet: string; stage: "connecting" | "signing" | "verifying" };
const STAGE = { connecting: "Approve the connection in your wallet", signing: "Sign the message in your wallet", verifying: "Checking your signature" };

/**
 * `opens` is the environment a wallet sign-in leads to, if there is one.
 * `fromDemo` is for a demo visitor who wants to use a wallet of their own.
 */
export function SignIn({ demo, opens, fromDemo }: { demo: boolean; opens: "live" | "sandbox" | null; fromDemo?: boolean }) {
  const router = useRouter();
  const wallets = useSolanaWallets();
  // The page the server sends can't know which wallets this browser has.
  const looked = useSyncExternalStore(never, () => true, () => false);
  const [step, setStep] = useState<Step | null>(null);
  const [starting, setStarting] = useState<"empty" | "history" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = !!step || !!starting;

  const enter = () => {
    router.replace("/dashboard");
    router.refresh();
  };

  async function signIn(wallet: SolanaWallet) {
    setError(null);
    let signing = false;
    try {
      setStep({ wallet: wallet.name, stage: "connecting" });
      const account = await connect(wallet);
      if (!account) return setError(`${wallet.name} didn't share a Solana account. Choose one in the wallet, then try again.`);
      const { nonce, message } = await api<{ nonce: string; message: string }>("/api/auth/nonce", { address: account.address });
      setStep({ wallet: wallet.name, stage: "signing" });
      signing = true;
      const signature = bs58.encode(await signMessage(wallet, account, message));
      signing = false;
      setStep({ wallet: wallet.name, stage: "verifying" });
      await api("/api/auth/verify", { nonce, address: account.address, signature });
      localStorage.setItem(WALLET_KEY, wallet.name);
      enter();
    } catch (e) {
      if (signing && !isRejection(e)) console.warn(`${wallet.name} answered the signature request with:`, e);
      setError(
        isRejection(e)
          ? `${wallet.name} says the request was declined. Nothing was signed. If you didn't see a request, open ${wallet.name} and try again.`
          : e instanceof UnsupportedWalletError
            ? e.message
            : signing
              ? `${wallet.name} didn't sign the message. Try again. If this account is on a hardware wallet, use one that isn't, because some of them can't sign messages.`
              : errorMessage(e),
      );
    } finally {
      setStep(null);
    }
  }

  async function startDemo(withHistory: boolean) {
    setError(null);
    setStarting(withHistory ? "history" : "empty");
    try {
      await api("/api/auth/demo", { withHistory });
      enter();
    } catch (e) {
      setError(errorMessage(e));
      setStarting(null);
    }
  }

  return (
    <div className="space-y-8">
      {error && <Notice tone="bad"><span role="alert">{error}</span></Notice>}
      {opens && (
        <section aria-labelledby="wallet-heading">
          <h2 id="wallet-heading" className="font-semibold">Sign in with a Solana wallet</h2>
          <p className="mt-1 text-sm text-ink-2">You&apos;ll sign a message to prove the wallet is yours. It costs nothing, and TRAZA never asks for your recovery phrase.</p>
          {opens === "sandbox" && <Notice className="mt-4">This opens the Sandbox, for testing with a test card. No USDC leaves your wallet.</Notice>}
          {fromDemo && <Notice className="mt-4">Signing in opens your own {ENVIRONMENT_LABEL[opens]} workspace and ends this demo. Its sample activity won&apos;t be there when you come back.</Notice>}
          <div className="mt-4 space-y-2">
            {wallets.map((w) => {
              const active = step?.wallet === w.name;
              return (
                <Button key={w.name} variant="secondary" size="lg" className="w-full justify-start" disabled={busy} loading={active} onClick={() => signIn(w)}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- wallets supply their icon as a data URI */}
                  {!active && <img src={w.icon} alt="" className="size-6 rounded-md" />}
                  {active ? STAGE[step.stage] : w.name}
                </Button>
              );
            })}
            {wallets.length === 0 && (looked ? <NoWallet /> : <p className="flex h-12 items-center text-sm text-ink-2">Looking for your wallet…</p>)}
          </div>
        </section>
      )}
      {fromDemo && <Button asChild variant="quiet" className="-ml-4"><Link href="/dashboard"><ArrowLeft aria-hidden /> Back to the demo</Link></Button>}
      {demo && (
        <section aria-labelledby="demo-heading">
          <h2 id="demo-heading" className="font-semibold">Try the demo</h2>
          <p className="mt-1 text-sm text-ink-2">No wallet or money needed. Everything in it is sample data.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <Button size="lg" loading={starting === "history"} disabled={busy} onClick={() => startDemo(true)}>
              Open with activity {starting !== "history" && <ArrowRight aria-hidden />}
            </Button>
            <Button size="lg" variant="secondary" loading={starting === "empty"} disabled={busy} onClick={() => startDemo(false)}>Start from zero</Button>
          </div>
        </section>
      )}
    </div>
  );
}

const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const never = () => () => {};

/** On a phone, a wallet can only be reached from its own app's browser, which needs a public https address. */
function NoWallet() {
  const phone = useSyncExternalStore(never, isPhone, () => false);
  const site = useSyncExternalStore(never, () => window.location.origin, () => "");
  const canOpen = phone && site.startsWith("https://");
  return (
    <div className="flex gap-3 rounded-control border border-dashed border-line-strong px-4 py-3.5 text-sm text-ink-2">
      <Wallet className="mt-0.5 size-4.5 shrink-0" aria-hidden />
      <div>
        <p>{phone ? "This browser can't reach a Solana wallet. Open this page in your wallet app instead, using the browser inside it." : "No Solana wallet found in this browser. Install one, then reload this page."}</p>
        {(canOpen || !phone) && (
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {SUGGESTED_WALLETS.map((w) => (
              <a key={w.name} href={canOpen ? w.open(`${site}/sign-in`, site) : w.download} {...(canOpen ? {} : { target: "_blank", rel: "noreferrer" })} className="font-semibold text-ink underline underline-offset-2">
                {canOpen ? `Open in ${w.name}` : `Get ${w.name}`}
              </a>
            ))}
          </p>
        )}
      </div>
    </div>
  );
}
