import { sign } from "node:crypto";
import bs58 from "bs58";
import type { keypair } from "./http";

export type Step = { programId: string; accounts: string[]; data: Uint8Array };
export type Draft = {
  version: "legacy" | 0 | 1;
  /** The first one pays the fee. */
  signers: string[];
  steps: Step[];
  blockhash: string;
  /** Version 1 only: the priority fee in its settings. */
  priorityFee?: bigint;
  /** Version 0 only: accounts to name through a lookup table instead of writing them out. */
  lookedUp?: string[];
};
export type Keypair = ReturnType<typeof keypair>;

const address = (a: string) => Buffer.from(bs58.decode(a));
const compact = (n: number) => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, n >> 7]);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
export const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };

/**
 * Serialises a transaction from the published formats, on its own and not with
 * TRAZA's code, so the two can disagree. Without keys to sign with, a signature
 * is left blank, the way a provider would hand it over.
 */
export function buildTransaction({ version, signers, steps, blockhash, priorityFee, lookedUp = [] }: Draft, ...keys: Keypair[]): string {
  const written = [...new Set([...signers, ...steps.flatMap((s) => [...s.accounts, s.programId])])].filter((a) => !lookedUp.includes(a));
  const index = (a: string) => [...written, ...lookedUp].indexOf(a);
  const header = [signers.length, 0, 0];
  const addresses = Buffer.concat(written.map(address));
  const message =
    version === 1
      ? Buffer.concat([
          Buffer.of(0x81, ...header),
          u32(priorityFee === undefined ? 0 : 0b11),
          address(blockhash),
          Buffer.of(steps.length, written.length),
          addresses,
          ...(priorityFee === undefined ? [] : [u64(priorityFee)]),
          ...steps.map((s) => Buffer.of(index(s.programId), s.accounts.length, s.data.length & 0xff, s.data.length >> 8)),
          ...steps.map((s) => Buffer.from([...s.accounts.map(index), ...s.data])),
        ])
      : Buffer.concat([
          Buffer.of(...(version === 0 ? [0x80] : []), ...header, ...compact(written.length)),
          addresses,
          address(blockhash),
          Buffer.from(compact(steps.length)),
          ...steps.map((s) => Buffer.from([index(s.programId), ...compact(s.accounts.length), ...s.accounts.map(index), ...compact(s.data.length), ...s.data])),
          ...(version !== 0 ? [] : lookedUp.length ? [Buffer.of(1), Buffer.alloc(32, 7), Buffer.from([...compact(lookedUp.length), ...lookedUp.keys(), 0])] : [Buffer.of(0)]),
        ]);
  const signatures = signers.map((s) => {
    const key = keys.find((k) => k.address === s);
    return key ? sign(null, message, key.privateKey) : Buffer.alloc(64);
  });
  return Buffer.concat(version === 1 ? [message, ...signatures] : [Buffer.from(compact(signers.length)), ...signatures, message]).toString("base64");
}
