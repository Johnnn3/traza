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

export const solanaAccounts = (accounts: readonly WalletAccount[]) => accounts.filter((a) => a.chains.some((c) => c.startsWith("solana:")));

export async function connect(wallet: SolanaWallet, silent = false): Promise<WalletAccount | undefined> {
  const { accounts } = await wallet.features["standard:connect"].connect(silent ? { silent } : undefined);
  return solanaAccounts(accounts)[0];
}

/**
 * Whether a signed-in page has lost the account its session belongs to.
 * Sharing a different account means the person switched. Sharing none only
 * counts once this account was `seen`, because a locked wallet shares none
 * either.
 */
export const accountLost = (shared: readonly { address: string }[], address: string, seen: boolean) =>
  !shared.some((a) => a.address === address) && (shared.length > 0 || seen);

/** A wallet that can't produce the signature TRAZA needs. The message can be shown as is. */
export class UnsupportedWalletError extends Error {}

export async function signMessage(wallet: SolanaWallet, account: WalletAccount, message: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(message);
  const [output] = await wallet.features["solana:signMessage"].signMessage({ account, message: bytes });
  if (!output) throw new Error("The wallet returned no signature");
  // The standard lets a wallet change a message before signing it, as hardware wallets do. TRAZA only accepts its exact text.
  const signed = output.signedMessage;
  if (signed && (signed.length !== bytes.length || signed.some((b, i) => b !== bytes[i]))) {
    throw new UnsupportedWalletError(`${wallet.name} changed the message before signing it, so TRAZA can't accept the signature. This can happen with hardware wallets. Try an account that isn't on one.`);
  }
  return new Uint8Array(output.signature);
}

/** Wallets report a declined request in different ways: code 4001, or only in the text. */
export const isRejection = (e: unknown) => {
  const { code, message = "" } = (e ?? {}) as { code?: number; message?: string };
  return code === 4001 || /reject|denied|declin|cancel/i.test(message);
};

export const WALLET_KEY = "traza.wallet";

/** Wallets TRAZA can point someone to who has none here. Each can open a site in its own phone app, through the link its documentation gives. */
export const SUGGESTED_WALLETS = [
  { name: "Phantom", download: "https://phantom.com/download", open: (url: string, site: string) => `https://phantom.com/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(site)}` },
  { name: "Solflare", download: "https://www.solflare.com/download/", open: (url: string, site: string) => `https://solflare.com/ul/v1/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(site)}` },
] as const;
