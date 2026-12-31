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

// Fixed DER prefix that wraps a raw 32-byte Ed25519 public key as SPKI.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Whether `address` signed exactly these bytes. */
export function signedBy(address: string, message: Uint8Array, signature: Uint8Array): boolean {
  const publicKey = decodeBase58(address, 32);
  if (!publicKey || signature.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: "der", type: "spki" });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}
