import bs58 from "bs58";

/* Solana's three serialized transaction formats, read strictly: anything out of
 * place is refused rather than skipped, so two readers can't disagree about
 * what a signature covers.
 *   legacy, version 0   signatures, then the message
 *   version 1           the message, then the signatures (SIMD-0385) */

export class WireError extends Error {}

const MAX_BYTES = { early: 1232, v1: 4096 };
const V1 = 129;
/** Longest base64 text a transaction can take up. */
export const MAX_TRANSACTION_TEXT = Math.ceil(MAX_BYTES.v1 / 3) * 4;

export type WireInstruction = {
  programId: string;
  /** Null for an account named through a lookup table, whose address isn't in the transaction. */
  accounts: (string | null)[];
  data: Uint8Array;
};
export type WireTransaction = {
  version: "legacy" | 0 | 1;
  /** Exactly the bytes each signer signs. */
  message: Uint8Array;
  /** Addresses that have to sign, in order. The first one pays the network fee. */
  signers: string[];
  /** One for each signer. All zeros means it hasn't been given yet. */
  signatures: Uint8Array[];
  /** Addresses written in the transaction itself, in order. */
  keys: string[];
  instructions: WireInstruction[];
};

class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}
  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new WireError("The transaction is cut short");
    return this.bytes.slice(this.offset, (this.offset += length));
  }
  u8 = () => this.take(1)[0]!;
  u16 = () => this.u8() | (this.u8() << 8);
  /** Solana's compact length: 7 bits a byte, and only the shortest spelling counts. */
  length(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const byte = this.u8();
      value |= (byte & 0x7f) << (7 * i);
      if (byte & 0x80) continue;
      if ((i > 0 && byte === 0) || value > 0xffff) break;
      return value;
    }
    throw new WireError("The transaction has an invalid length");
  }
  list<T>(count: number, read: () => T): T[] {
    return Array.from({ length: count }, read);
  }
  address = () => bs58.encode(this.take(32));
  end() {
    if (this.offset !== this.bytes.length) throw new WireError("The transaction has extra bytes");
  }
}

export function decodeTransaction(base64: string): WireTransaction {
  const bytes = new Uint8Array(Buffer.from(base64, "base64"));
  // Buffer ignores what isn't base64, so compare the way back.
  if (!bytes.length || Buffer.from(bytes).toString("base64") !== base64) throw new WireError("The transaction isn't base64");
  const isV1 = bytes[0] === V1;
  if (bytes.length > (isV1 ? MAX_BYTES.v1 : MAX_BYTES.early)) throw new WireError("The transaction is too large");
  return isV1 ? decodeV1(bytes) : decodeEarly(bytes);
}

function decodeEarly(bytes: Uint8Array): WireTransaction {
  const all = new Reader(bytes);
  const signatures = all.list(all.length(), () => all.take(64));
  const message = bytes.slice(all.offset);

  const r = new Reader(message);
  let version: WireTransaction["version"] = "legacy";
  if (message[0]! & 0x80) {
    if (r.u8() !== 0x80) throw new WireError("The transaction has an unknown version");
    version = 0;
  }
  const header = readHeader(r);
  const keys = r.list(r.length(), r.address);
  r.take(32); // recent blockhash
  const raw = r.list(r.length(), () => ({ program: r.u8(), accounts: [...r.take(r.length())], data: r.take(r.length()) }));
  let lookedUp = 0;
  if (version === 0) {
    r.list(r.length(), () => {
      r.take(32); // the table's address
      lookedUp += r.take(r.length()).length + r.take(r.length()).length;
    });
  }
  r.end();
  return assemble({ version, message, signatures, header, keys, raw, lookedUp });
}

function decodeV1(bytes: Uint8Array): WireTransaction {
  const r = new Reader(bytes);
  r.u8(); // version
  const header = readHeader(r);
  const mask = r.u8() | (r.u8() << 8) | (r.u8() << 16) | (r.u8() << 24);
  // Bits 0 and 1 are the priority fee, then compute units, account data size and heap size.
  if (mask >>> 5 || (mask & 3) === 1 || (mask & 3) === 2) throw new WireError("The transaction has unknown settings");
  r.take(32); // lifetime: a recent blockhash
  const instructionCount = r.u8();
  const keys = r.list(r.u8(), r.address);
  for (let bit = 0; bit < 5; bit++) if (mask & (1 << bit)) r.take(4);
  const heads = r.list(instructionCount, () => ({ program: r.u8(), accounts: r.u8(), data: r.u16() }));
  const raw = heads.map((h) => ({ program: h.program, accounts: [...r.take(h.accounts)], data: r.take(h.data) }));
  const message = bytes.slice(0, r.offset);
  const signatures = r.list(header.signers, () => r.take(64));
  r.end();
  return assemble({ version: 1, message, signatures, header, keys, raw, lookedUp: 0 });
}

const readHeader = (r: Reader) => ({ signers: r.u8(), readonlySigners: r.u8(), readonlyOthers: r.u8() });

function assemble(t: {
  version: WireTransaction["version"];
  message: Uint8Array;
  signatures: Uint8Array[];
  header: ReturnType<typeof readHeader>;
  keys: string[];
  raw: { program: number; accounts: number[]; data: Uint8Array }[];
  lookedUp: number;
}): WireTransaction {
  const { header, keys, signatures } = t;
  const consistent =
    header.signers >= 1 &&
    header.signers === signatures.length &&
    header.readonlySigners < header.signers &&
    header.signers + header.readonlyOthers <= keys.length &&
    new Set(keys).size === keys.length &&
    // A program is never the fee payer, and never comes from a lookup table.
    t.raw.every((i) => i.program > 0 && i.program < keys.length && i.accounts.every((a) => a < keys.length + t.lookedUp));
  if (!consistent) throw new WireError("The transaction contradicts itself");
  return {
    version: t.version,
    message: t.message,
    signers: keys.slice(0, header.signers),
    signatures,
    keys,
    instructions: t.raw.map((i) => ({ programId: keys[i.program]!, accounts: i.accounts.map((a) => keys[a] ?? null), data: i.data })),
  };
}

export const isBlank = (signature: Uint8Array) => signature.every((b) => b === 0);

/** The transaction as base64, with these signatures in place of its own. */
export function encodeTransaction(tx: WireTransaction, signatures: Uint8Array[]): string {
  return Buffer.concat(tx.version === 1 ? [tx.message, ...signatures] : [Uint8Array.of(signatures.length), ...signatures, tx.message]).toString("base64");
}
