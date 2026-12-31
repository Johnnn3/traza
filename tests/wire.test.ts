import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { signedBy } from "@/server/solana/keys";
import { decodeTransaction, encodeTransaction, isBlank, MAX_TRANSACTION_TEXT, WireError } from "@/server/solana/wire";
import { keypair } from "./helpers/http";
import { newAddress } from "./helpers/solana";
import { buildTransaction, type Draft } from "./helpers/transaction";

const [payer, other] = [keypair(), keypair()];
const [program, account] = [newAddress(), newAddress()];
const draft = (over: Partial<Draft> = {}): Draft => ({
  version: 0,
  signers: [payer.address, other.address],
  steps: [
    { programId: program, accounts: [payer.address, account], data: Buffer.from("first") },
    { programId: program, accounts: [], data: Buffer.alloc(200, 9) }, // Long enough for a two-byte length.
  ],
  blockhash: newAddress(),
  ...over,
});
/** Changes the raw bytes of a transaction. */
const edit = (base64: string, change: (bytes: Buffer) => Buffer | void) => {
  const bytes = Buffer.from(base64, "base64");
  return (change(bytes) ?? bytes).toString("base64");
};
const refused = (base64: string) => expect(() => decodeTransaction(base64)).toThrow(WireError);

describe.each(["legacy", 0, 1] as const)("a version %s transaction", (version) => {
  const base64 = buildTransaction(draft({ version }), payer);

  it("is read as it was written", () => {
    const tx = decodeTransaction(base64);
    expect(tx).toMatchObject({ version, signers: [payer.address, other.address], keys: [payer.address, other.address, account, program] });
    expect(tx.instructions.map((i) => ({ ...i, data: Buffer.from(i.data) }))).toEqual(draft().steps);
    expect(signedBy(payer.address, tx.message, tx.signatures[0]!)).toBe(true);
    expect(signedBy(other.address, tx.message, tx.signatures[0]!)).toBe(false);
    expect(isBlank(tx.signatures[1]!)).toBe(true);
    expect(encodeTransaction(tx, tx.signatures)).toBe(base64);
  });
  it("is refused when bytes are missing, added or not base64", () => {
    const { length } = Buffer.from(base64, "base64");
    for (const n of [0, 1, 40, 150, length - 1]) refused(edit(base64, (b) => b.subarray(0, n)));
    refused(edit(base64, (b) => Buffer.concat([b, Buffer.of(0)])));
    refused(`${base64} `);
    refused("not base64!");
  });
  it("is refused when it lists an account twice", () => {
    refused(edit(base64, (b) => { Buffer.from(bs58.decode(payer.address)).copy(b, b.indexOf(bs58.decode(other.address))); }));
  });
  it("is refused when an instruction points at the fee payer or past the last account", () => {
    const one = buildTransaction(draft({ version, signers: [payer.address], steps: [{ programId: program, accounts: [], data: Buffer.from("x") }] }));
    // Program 1 of 2, no accounts, one byte of data.
    const at = Buffer.from(one, "base64").lastIndexOf(Buffer.from([1, 0, 1, ...(version === 1 ? [0] : []), ...Buffer.from("x")]));
    expect(at).toBeGreaterThan(100);
    expect(decodeTransaction(one).instructions[0]!.programId).toBe(program);
    for (const index of [0, 2, 255]) refused(edit(one, (b) => { b[at] = index; }));
  });
  it("is refused above the network's size limit", () => {
    const limit = version === 1 ? 4096 : 1232;
    const sized = (n: number) => buildTransaction(draft({ version, steps: [{ programId: program, accounts: [], data: Buffer.alloc(n) }] }));
    const most = 200 + limit - Buffer.from(sized(200), "base64").length;
    expect(decodeTransaction(sized(most)).version).toBe(version);
    expect(sized(most).length).toBeLessThanOrEqual(MAX_TRANSACTION_TEXT);
    refused(sized(most + 1));
  });
});

describe("parts only some versions have", () => {
  it("refuses a length spelled the long way, so one transaction has one reading", () => {
    // Two signatures, because one spelled this way would begin like a version 1 transaction.
    refused(edit(buildTransaction(draft()), (b) => Buffer.concat([Buffer.of(0x82, 0x00), b.subarray(1)])));
  });
  it("refuses versions and settings it doesn't know", () => {
    refused(edit(buildTransaction(draft()), (b) => { b[1 + 2 * 64] = 0x82; }));
    const v1 = buildTransaction(draft({ version: 1, priorityFee: 5_000n }));
    expect(decodeTransaction(v1).instructions).toHaveLength(2);
    for (const mask of [0b01, 0b10, 0b100011]) refused(edit(v1, (b) => { b[4] = mask; }));
  });
  it("doesn't guess the address of an account named through a lookup table", () => {
    const tx = decodeTransaction(buildTransaction(draft({ lookedUp: [account] })));
    expect(tx.keys).not.toContain(account);
    expect(tx.instructions[0]!.accounts).toEqual([payer.address, null]);
    // A program can't come from one.
    refused(buildTransaction(draft({ lookedUp: [program] })));
  });
});
