import { decodeBase58, signedBy } from "../solana/keys";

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

export function verifySolanaSignature(message: string, address: string, signatureBase58: string): boolean {
  const signature = decodeBase58(signatureBase58, 64);
  return signature !== null && signedBy(address, Buffer.from(message, "utf8"), signature);
}
