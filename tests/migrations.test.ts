import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginFunding, strandFunding } from "@/server/money-trail/engine";
import { reconcile, type Scope } from "@/server/money-trail/ledger";
import { getSummary } from "@/server/money-trail/queries";
import { bucket, lot, slices, t, usd } from "./helpers/factory";
import { ownDatabase } from "./helpers/own-database";

type Row = Record<string, unknown>;
/** Readable ids, so that a difference says which row it is about. */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WALLET = id(1);
const scope: Scope = { walletId: WALLET, environment: "demo" };
const [SALE_1, SALE_2, LOAD_1, LOAD_2, CARD] = [id(21), id(22), id(41), id(42), id(3)];
const mine = { wallet_id: WALLET, environment: "demo" };

/**
 * A wallet as an earlier version left it: every kind of ledger entry that
 * existed then, and one load still in flight. Written out by hand because the
 * engine can only write to the current tables.
 */
const HISTORY: [table: string, rows: Row[]][] = [
  ["users", [{ id: id(2) }]],
  ["wallets", [{ id: WALLET, user_id: id(2), environment: "demo", kind: "demo", address: "demo-upgrade" }]],
  ["tokens", [{ id: id(4), environment: "demo", mint: "mint", symbol: "OLD", name: "Old token", decimals: 6 }]],
  ["cards", [{ ...mine, id: CARD, provider: "test", provider_ref: "card-1", last4: "0000", currency: "USD", balance_micro: usd(25) }]],
  [
    "trades",
    ([[id(11), "sell", usd(100), 0], [id(12), "sell", usd(40), 1], [id(13), "buy", usd(7), 9]] as const).map(([trade, side, micro, minute]) => ({
      ...mine, id: trade, token_id: id(4), side, status: "finalized", provider: "test", token_amount: "1000000", quoted_usdc_micro: micro, actual_usdc_micro: micro, quote_expires_at: t(minute), finalized_at: t(minute), evidence: "sample",
    })),
  ],
  [
    "sale_proceeds",
    [
      { ...mine, id: SALE_1, trade_id: id(11), net_usdc_micro: usd(100), sold_at: t(0), available_micro: usd(7), reserved_micro: usd(31), allocated_micro: usd(25), consumed_micro: usd(25), fees_micro: usd(1), redeployed_micro: usd(7), withdrawn_micro: usd(4), set_aside_micro: 0n },
      { ...mine, id: SALE_2, trade_id: id(12), net_usdc_micro: usd(40), sold_at: t(1), available_micro: usd(40), reserved_micro: 0n, allocated_micro: 0n, consumed_micro: 0n, fees_micro: 0n, redeployed_micro: 0n, withdrawn_micro: 0n, set_aside_micro: 0n },
    ].map((s) => ({ ...s, token_mint: "mint", token_symbol: "OLD", token_decimals: 6, token_amount: "1000000", provider: "test", evidence: "sample" })),
  ],
  ["wallet_balance_checks", [{ ...mine, id: id(31), status: "reconciled", trigger: "background", source: "test", balance_micro: usd(80), as_of: t(10), unused_before_micro: usd(42), withdrawn_micro: usd(4), unused_after_micro: usd(38), attributable_micro: usd(38) }]],
  [
    "card_fundings",
    [
      { ...mine, id: LOAD_1, card_id: CARD, idempotency_key: "load-1", status: "confirmed", provider: "test", provider_ref: "ref-1", requested_micro: usd(60), estimated_fee_micro: usd(1), credited_micro: usd(58), actual_fee_micro: usd(1), returned_micro: usd(8), evidence: "sample", initiated_at: t(2), confirmed_at: t(3) },
      { ...mine, id: LOAD_2, card_id: CARD, idempotency_key: "load-2", status: "processing", provider: "test", provider_ref: "ref-2", requested_micro: usd(30), estimated_fee_micro: usd(1), evidence: "pending", initiated_at: t(11) },
    ],
  ],
  [
    "card_purchases",
    [
      { ...mine, id: id(51), card_id: CARD, provider: "test", provider_ref: "buy-1", merchant: "One", status: "completed", amount_minor: 2000n, currency: "USD", usd_micro: usd(20), attribution: "attributed", evidence: "sample", occurred_at: t(4) },
      { ...mine, id: id(52), card_id: CARD, provider: "test", provider_ref: "buy-2", merchant: "Two", status: "completed", amount_minor: 900n, currency: "EUR", usd_micro: usd(10), attribution: "attributed", evidence: "sample", occurred_at: t(6) },
    ],
  ],
  ["purchase_conversions", [{ ...mine, id: id(61), purchase_id: id(52), provider: "test", provider_ref: "price-2", usd_micro: usd(10), evidence: "sample", occurred_at: t(7) }]],
  ["refunds", [{ ...mine, id: id(71), purchase_id: id(51), provider: "test", provider_ref: "refund-1", amount_minor: 500n, currency: "USD", usd_micro: usd(5), restored_micro: usd(5), evidence: "sample", occurred_at: t(5) }]],
  ["reversals", [{ ...mine, id: id(81), funding_id: LOAD_1, provider: "test", provider_ref: "return-1", amount_micro: usd(8), restored_micro: usd(8), reason: "void", evidence: "sample", occurred_at: t(8) }]],
  [
    "allocations",
    [
      { id: id(91), funding_id: LOAD_1, kind: "principal", position: 0, amount_micro: usd(60), reserved_micro: 0n, held_micro: usd(25), consumed_micro: usd(25), released_micro: usd(10) },
      { id: id(92), funding_id: LOAD_1, kind: "fee", position: 1, amount_micro: usd(1), reserved_micro: 0n, held_micro: 0n, consumed_micro: usd(1), released_micro: 0n },
      { id: id(93), funding_id: LOAD_2, kind: "principal", position: 0, amount_micro: usd(30), reserved_micro: usd(30), held_micro: 0n, consumed_micro: 0n, released_micro: 0n },
      { id: id(94), funding_id: LOAD_2, kind: "fee", position: 1, amount_micro: usd(1), reserved_micro: usd(1), held_micro: 0n, consumed_micro: 0n, released_micro: 0n },
    ].map((a) => ({ ...mine, sale_proceeds_id: SALE_1, ...a })),
  ],
  [
    "ledger_entries",
    (
      [
        [101, "proceeds_recorded", 100, 0, { trade_id: id(11) }],
        [102, "proceeds_recorded", 40, 1, { sale_proceeds_id: SALE_2, trade_id: id(12) }],
        [103, "reserve", 60, 2, { allocation_id: id(91), funding_id: LOAD_1 }],
        [104, "reserve", 1, 2, { allocation_id: id(92), funding_id: LOAD_1 }],
        [105, "commit", 58, 3, { allocation_id: id(91), funding_id: LOAD_1 }],
        [106, "release", 2, 3, { allocation_id: id(91), funding_id: LOAD_1, reverses_id: id(103) }],
        [107, "fee_spent", 1, 3, { allocation_id: id(92), funding_id: LOAD_1 }],
        [108, "consume", 20, 4, { allocation_id: id(91), funding_id: LOAD_1, purchase_id: id(51) }],
        [109, "restore", 5, 5, { allocation_id: id(91), funding_id: LOAD_1, purchase_id: id(51), refund_id: id(71), reverses_id: id(108) }],
        [110, "set_aside", 43, 6, { allocation_id: id(91), funding_id: LOAD_1, purchase_id: id(52) }],
        [111, "put_back", 43, 6, { allocation_id: id(91), funding_id: LOAD_1, purchase_id: id(52), reverses_id: id(110) }],
        [112, "consume", 10, 6, { allocation_id: id(91), funding_id: LOAD_1, purchase_id: id(52) }],
        [113, "return", 8, 8, { allocation_id: id(91), funding_id: LOAD_1, reversal_id: id(81), reverses_id: id(105) }],
        [114, "redeploy", 7, 9, { trade_id: id(13) }],
        [115, "withdraw", 4, 10, { balance_check_id: id(31) }],
        [116, "reserve", 30, 11, { allocation_id: id(93), funding_id: LOAD_2 }],
        [117, "reserve", 1, 11, { allocation_id: id(94), funding_id: LOAD_2 }],
      ] as [number, string, number, number, Row][]
    ).map(([n, type, micro, minute, links]) => ({ ...mine, id: id(n), type, amount_micro: usd(micro), sale_proceeds_id: SALE_1, idempotency_key: `old:${n}`, occurred_at: t(minute), ...links })),
  ],
];

/** The migrations up to and including `last`, as a folder of their own. */
function migrationsUpTo(last: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "traza-migrations-"));
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: { tag: string }[] };
  const entries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === last) + 1);
  mkdirSync(path.join(dir, "meta"));
  writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) copyFileSync(`drizzle/${tag}.sql`, path.join(dir, `${tag}.sql`));
  return dir;
}

describe("upgrading a database that already has records", () => {
  let client: Client;
  let drop: () => Promise<void>;
  const folder = migrationsUpTo("0004_trade_preparations");
  /** Every row of every table, as the database itself prints it. */
  const everything = async () => {
    const rows: Record<string, Row[]> = {};
    for (const [table] of HISTORY) rows[table] = (await client.query(`select to_jsonb(x) as row from ${table} x order by id`)).rows.map((r) => r.row as Row);
    return rows;
  };

  beforeAll(async () => {
    drop = await ownDatabase(folder);
    client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    for (const [table, rows] of HISTORY) {
      for (const row of rows) {
        const columns = Object.keys(row);
        await client.query(`insert into ${table} (${columns.join(", ")}) values (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
      }
    }
  });
  afterAll(async () => {
    await client.end();
    await drop();
    rmSync(folder, { recursive: true });
  });

  it("keeps every row, adds an empty unresolved bucket, and carries on in FIFO order", async () => {
    const before = await everything();
    await migrate(drizzle(client), { migrationsFolder: "drizzle" });
    const after = await everything();

    // Nothing that was there has changed. Columns can only have been added.
    for (const [table] of HISTORY) {
      expect(after[table]).toHaveLength(before[table]!.length);
      for (const [i, row] of after[table]!.entries()) expect(row, table).toMatchObject(before[table]![i]!);
    }
    for (const row of [...after.sale_proceeds!, ...after.allocations!]) expect(row.unresolved_micro).toBe(0);
    for (const row of after.card_fundings!) expect(row).toMatchObject({ received_micro: null, unresolved_at: null, issue_fee_micro: null, payment_expires_at: null });
    for (const row of after.cards!) expect(row).toMatchObject({ kind: null, checked_at: null });

    // The current code reads the old ledger the same way.
    expect(await reconcile(scope)).toEqual([]);
    expect((await getSummary(scope)).sales).toMatchObject({ net: usd(140), unused: usd(47), reserved: usd(31), allocated: usd(25), consumed: usd(25), fees: usd(1), redeployed: usd(7), withdrawn: usd(4), setAside: 0n, unresolved: 0n });

    // The load that was in flight during the upgrade can end up unresolved, and the next one starts where the last left off.
    await strandFunding(scope, LOAD_2, { receivedMicro: null, reason: "Test", at: t(20) });
    expect(await lot(SALE_1)).toEqual(bucket({ available: usd(7), allocated: usd(25), consumed: usd(25), fees: usd(1), redeployed: usd(7), withdrawn: usd(4), unresolved: usd(31) }));
    const { funding } = await beginFunding(scope, { cardId: CARD, idempotencyKey: "after", requestedMicro: usd(10), estimatedFeeMicro: 0n, provider: "test", initiatedAt: t(30), attributableMicro: usd(47), balanceCheckId: null });
    expect((await slices(funding.id)).map((s) => [s.saleProceedsId, s.amountMicro])).toEqual([[SALE_1, usd(7)], [SALE_2, usd(3)]]);
    expect(await reconcile(scope)).toEqual([]);
  });
  it("lets a card and a payment be unfinished, but never usable or payable without what that takes", async () => {
    const add = (table: string, row: Row) => {
      const values = { ...mine, provider: "test", ...row };
      return client.query(`insert into ${table} (${Object.keys(values).join(", ")}) values (${Object.keys(values).map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(values));
    };
    const refused = (constraint: string) => expect.objectContaining({ constraint });

    await add("cards", { id: id(300), currency: "USD", status: "issuing", kind: "online" });
    const [unfinished] = (await client.query("select provider_ref, last4, balance_micro, balance_as_of from cards where id = $1", [id(300)])).rows;
    // Nothing is known about it yet, and that isn't the same as an empty balance.
    expect(unfinished).toEqual({ provider_ref: null, last4: null, balance_micro: null, balance_as_of: null });
    const card = { currency: "USD", provider_ref: "card-2", last4: "0000" };
    for (const missing of [{ last4: null }, { provider_ref: null }]) {
      for (const status of ["active", "frozen"]) await expect(add("cards", { ...card, ...missing, id: id(301), status })).rejects.toEqual(refused("cards_usable"));
    }
    await expect(add("cards", { ...card, id: id(301), kind: "metal" })).rejects.toEqual(refused("cards_kind"));

    const payment = { card_id: CARD, idempotency_key: "payment", status: "awaiting_payment", provider_ref: "ref-3", payment_expires_at: t(90), requested_micro: usd(25), estimated_fee_micro: usd(11), issue_fee_micro: usd(10), initiated_at: t(40) };
    for (const missing of [{ provider_ref: null }, { payment_expires_at: null }]) await expect(add("card_fundings", { ...payment, ...missing })).rejects.toEqual(refused("card_fundings_awaiting_payment"));
    for (const issue_fee_micro of [0n, usd(12)]) await expect(add("card_fundings", { ...payment, issue_fee_micro })).rejects.toEqual(refused("card_fundings_issue_fee"));
    await add("card_fundings", payment);
  });
});
