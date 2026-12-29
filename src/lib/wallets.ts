"use client";
import type { SolanaSignMessageFeature } from "@solana/wallet-standard-features";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import type { StandardConnectFeature, StandardEventsFeature } from "@wallet-standard/features";
import { useSyncExternalStore } from "react";

export type SolanaWallet = Omit<Wallet, "features"> & {
  features: StandardConnectFeature & SolanaSignMessageFeature & Partial<StandardEventsFeature>;
};

const isSolanaWallet = (w: Wallet): boolean =>
  w.chains.some((c) => c.startsWith("solana:")) && "standard:connect" in w.features && "solana:signMessage" in w.features;

let snapshot: readonly SolanaWallet[] = [];
const EMPTY: readonly SolanaWallet[] = [];

function subscribe(notify: () => void) {
  const { get, on } = getWallets();
  const update = () => {
    snapshot = get().filter(isSolanaWallet) as unknown as SolanaWallet[];
    notify();
  };
  update();
  const off = [on("register", update), on("unregister", update)];
  return () => off.forEach((f) => f());
}

/** Wallet Standard wallets in this browser, including ones that load late. */
export const useSolanaWallets = () => useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);

export async function connect(wallet: SolanaWallet, silent = false): Promise<WalletAccount | undefined> {
  const { accounts } = await wallet.features["standard:connect"].connect(silent ? { silent } : undefined);
  return accounts.find((a) => a.chains.some((c) => c.startsWith("solana:")));
}

export async function signMessage(wallet: SolanaWallet, account: WalletAccount, message: string): Promise<Uint8Array> {
  const [output] = await wallet.features["solana:signMessage"].signMessage({ account, message: new TextEncoder().encode(message) });
  if (!output) throw new Error("The wallet returned no signature");
  return new Uint8Array(output.signature);
}

/** Wallets report a declined request in different ways: code 4001, or only in the text. */
export const isRejection = (e: unknown) => {
  const { code, message = "" } = (e ?? {}) as { code?: number; message?: string };
  return code === 4001 || /reject|denied|declin|cancel/i.test(message);
};

export const WALLET_KEY = "traza.wallet";
