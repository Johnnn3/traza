"use client";
import bs58 from "bs58";
import { ArrowRight, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { connect, isRejection, signMessage, UnsupportedWalletError, useSolanaWallets, WALLET_KEY, type SolanaWallet } from "@/lib/wallets";
import { Button } from "./ui/button";
import { Notice } from "./ui/panel";

type Step = { wallet: string; stage: "connecting" | "signing" | "verifying" };
const STAGE = { connecting: "Approve the connection in your wallet", signing: "Sign the message in your wallet", verifying: "Checking your signature" };

export function SignIn({ demo, live }: { demo: boolean; live: boolean }) {
  const router = useRouter();
  const wallets = useSolanaWallets();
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
      setError(
        isRejection(e)
          ? "You declined the request in your wallet. Nothing was signed. You can try again."
          : e instanceof UnsupportedWalletError
            ? e.message
            : signing
              ? `${wallet.name} couldn't sign the message. Some hardware wallets can't sign messages like this one. If yours is one of them, try an account that isn't on it.`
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
      {live && (
        <section aria-labelledby="wallet-heading">
          <h2 id="wallet-heading" className="font-semibold">Sign in with a Solana wallet</h2>
          <p className="mt-1 text-sm text-ink-2">You&apos;ll sign a message to prove the wallet is yours. It costs nothing, and TRAZA never asks for your recovery phrase.</p>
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
            {wallets.length === 0 && (
              <div className="flex gap-3 rounded-control border border-dashed border-line-strong px-4 py-3.5 text-sm text-ink-2">
                <Wallet className="mt-0.5 size-4.5 shrink-0" aria-hidden />
                <p>No Solana wallet found in this browser. Install one such as Phantom, Solflare or Backpack, then reload. On a phone, open this page in your wallet&apos;s browser.</p>
              </div>
            )}
          </div>
        </section>
      )}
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
