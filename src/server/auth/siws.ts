import { createPublicKey, verify } from "node:crypto";
import bs58 from "bs58";

/** Decodes a base58 string that must hold exactly `length` bytes. */
export function decodeBase58(value: string, length: number): Uint8Array | null {
  try {
    const bytes = bs58.decode(value);
    return bytes.length === length ? bytes : null;
  } catch {
    return null;
  }
}

export const isSolanaAddress = (value: string) => value.length <= 44 && decodeBase58(value, 32) !== null;

/** Sign In With Solana message. The wallet shows this text to the user verbatim. */
export function buildSignInMessage(m: { domain: string; origin: string; address: string; nonce: string; issuedAt: Date; expiresAt: Date }) {
  return [
    `${m.domain} wants you to sign in with your Solana account:`,
    m.address,
    "",
    "Sign in to TRAZA. This doesn't start a transaction or cost anything.",
    "",
    `URI: ${m.origin}`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${m.nonce}`,
    `Issued At: ${m.issuedAt.toISOString()}`,
    `Expiration Time: ${m.expiresAt.toISOString()}`,
  ].join("\n");
}

// Fixed DER prefix that wraps a raw 32-byte Ed25519 public key as SPKI.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function verifySolanaSignature(message: string, address: string, signatureBase58: string): boolean {
  const publicKey = decodeBase58(address, 32);
  const signature = decodeBase58(signatureBase58, 64);
  if (!publicKey || !signature) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: "der", type: "spki" });
    return verify(null, Buffer.from(message, "utf8"), key, signature);
  } catch {
    return false;
  }
}
