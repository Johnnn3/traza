import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { ATTRIBUTION_STATUSES, ENVIRONMENTS, EVIDENCE_STATUSES } from "../../lib/evidence";

/* ---------- column helpers ---------- */

const id = () => uuid("id").primaryKey().defaultRandom();
const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date", precision: 3 });
const createdAt = () => at("created_at").notNull().defaultNow();
/** Integer micro-USDC (or micro-USD). */
const micro = (name: string) => bigint(name, { mode: "bigint" });
/** Token base units. numeric because a Solana u64 does not fit a signed bigint. */
const baseUnits = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(39,0)",
  fromDriver: (v) => BigInt(v),
  toDriver: (v) => v.toString(),
});

/* ---------- enums ---------- */

export const environmentEnum = pgEnum("environment", ENVIRONMENTS);
export const evidenceEnum = pgEnum("evidence_status", EVIDENCE_STATUSES);
export const attributionEnum = pgEnum("attribution_status", ATTRIBUTION_STATUSES);
export const walletKindEnum = pgEnum("wallet_kind", ["solana", "demo"]);
export const tradeSideEnum = pgEnum("trade_side", ["sell", "buy"]);
export const tradeStatusEnum = pgEnum("trade_status", [
  "quoted",
  "signed",
  "submitted",
  "confirmed",
  "finalized",
  "failed",
  "cancelled",
  "expired",
]);
export const cardStatusEnum = pgEnum("card_status", ["active", "frozen", "closed"]);
export const fundingStatusEnum = pgEnum("funding_status", [
  "reserved",
  "processing",
  "unknown",
  "confirmed",
  "failed",
  "cancelled",
]);
export const purchaseStatusEnum = pgEnum("purchase_status", ["pending", "completed", "declined"]);
export const allocationKindEnum = pgEnum("allocation_kind", ["principal", "fee"]);
export const ledgerTypeEnum = pgEnum("ledger_entry_type", [
  "proceeds_recorded",
  "reserve",
  "release",
  "commit",
  "fee_spent",
  "redeploy",
  "consume",
  "restore",
  "return",
]);
export const receiptStatusEnum = pgEnum("receipt_status", ["draft", "published", "unpublished"]);
export const providerEventStatusEnum = pgEnum("provider_event_status", ["received", "processed", "ignored"]);

/** Demo rows can only hold demo evidence, and live rows can never hold it. */
const evidenceMatches = (name: string) =>
  check(
    `${name}_evidence_environment`,
    sql`(environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test'))`,
  );

/* ---------- identity ---------- */

export const users = pgTable("users", { id: id(), createdAt: createdAt() });

export const wallets = pgTable(
  "wallets",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id),
    environment: environmentEnum("environment").notNull(),
    kind: walletKindEnum("kind").notNull(),
    address: text("address").notNull(),
    verifiedAt: at("verified_at"),
    /** Set when a demo workspace is reset. Its history is kept, never deleted. */
    retiredAt: at("retired_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("wallets_address_environment").on(t.environment, t.address),
    // Target of the composite keys that pin every financial row to one wallet and one environment.
    unique("wallets_id_environment").on(t.id, t.environment),
    uniqueIndex("wallets_one_active").on(t.userId, t.environment).where(sql`retired_at is null`),
    check("wallets_demo_kind", sql`(kind = 'demo') = (environment = 'demo')`),
    check("wallets_verified", sql`kind = 'demo' or verified_at is not null`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    /** SHA-256 of the cookie token. The token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    userId: uuid("user_id").notNull().references(() => users.id),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    expiresAt: at("expires_at").notNull(),
    revokedAt: at("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    index("sessions_user").on(t.userId),
  ],
);

export const walletAuthNonces = pgTable(
  "wallet_auth_nonces",
  {
    id: id(),
    nonce: text("nonce").notNull().unique(),
    address: text("address").notNull(),
    domain: text("domain").notNull(),
    message: text("message").notNull(),
    /** SHA-256 of a cookie set with the challenge, so only the same browser can redeem it. */
    browserHash: text("browser_hash").notNull(),
    expiresAt: at("expires_at").notNull(),
    consumedAt: at("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("nonces_expires").on(t.expiresAt)],
);

export const rateLimits = pgTable(
  "rate_limits",
  { key: text("key").notNull(), windowStart: at("window_start").notNull(), count: integer("count").notNull() },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);

/* ---------- trading ---------- */

export const tokens = pgTable(
  "tokens",
  {
    id: id(),
    environment: environmentEnum("environment").notNull(),
    mint: text("mint").notNull(),
    symbol: text("symbol").notNull(),
    name: text("name").notNull(),
    decimals: smallint("decimals").notNull(),
    description: text("description"),
    /** Demo only: price of one whole token in 1e-12 USDC. Always null outside the demo. */
    samplePricePico: bigint("sample_price_pico", { mode: "bigint" }),
  },
  (t) => [
    unique("tokens_mint_environment").on(t.environment, t.mint),
    unique("tokens_id_environment").on(t.id, t.environment),
    check("tokens_sample_price_demo_only", sql`sample_price_pico is null or environment = 'demo'`),
  ],
);

export const trades = pgTable(
  "trades",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    tokenId: uuid("token_id").notNull(),
    side: tradeSideEnum("side").notNull(),
    status: tradeStatusEnum("status").notNull().default("quoted"),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    tokenAmount: baseUnits("token_amount").notNull(),
    quotedUsdcMicro: micro("quoted_usdc_micro").notNull(),
    minUsdcMicro: micro("min_usdc_micro"),
    networkFeeLamports: bigint("network_fee_lamports", { mode: "bigint" }),
    slippageBps: integer("slippage_bps"),
    quoteExpiresAt: at("quote_expires_at").notNull(),
    /** Actual net USDC moved. Only set once the transaction is finalized. */
    actualUsdcMicro: micro("actual_usdc_micro"),
    actualTokenAmount: baseUnits("actual_token_amount"),
    signature: text("signature"),
    failureReason: text("failure_reason"),
    evidence: evidenceEnum("evidence").notNull().default("pending"),
    submittedAt: at("submitted_at"),
    confirmedAt: at("confirmed_at"),
    finalizedAt: at("finalized_at"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    foreignKey({ columns: [t.tokenId, t.environment], foreignColumns: [tokens.id, tokens.environment] }),
    unique("trades_scope").on(t.id, t.walletId, t.environment),
    unique("trades_signature").on(t.environment, t.signature),
    index("trades_wallet_created").on(t.walletId, t.createdAt),
    check("trades_amounts", sql`token_amount > 0 and quoted_usdc_micro > 0 and (actual_usdc_micro is null or actual_usdc_micro > 0)`),
    check("trades_finalized_has_actuals", sql`status <> 'finalized' or (actual_usdc_micro is not null and finalized_at is not null)`),
    evidenceMatches("trades"),
  ],
);

/**
 * One lot of sale proceeds. The bucket columns are a projection of the ledger:
 * they change only in the same transaction as an appended ledger entry, and
 * they must always add up to the net proceeds.
 */
export const saleProceeds = pgTable(
  "sale_proceeds",
  {
    id: id(),
    seq: bigserial("seq", { mode: "bigint" }).notNull(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    tradeId: uuid("trade_id").notNull().unique(),
    tokenMint: text("token_mint").notNull(),
    tokenSymbol: text("token_symbol").notNull(),
    tokenDecimals: smallint("token_decimals").notNull(),
    tokenAmount: baseUnits("token_amount").notNull(),
    netUsdcMicro: micro("net_usdc_micro").notNull(),
    signature: text("signature"),
    provider: text("provider").notNull(),
    evidence: evidenceEnum("evidence").notNull(),
    soldAt: at("sold_at").notNull(),
    availableMicro: micro("available_micro").notNull(),
    reservedMicro: micro("reserved_micro").notNull(),
    allocatedMicro: micro("allocated_micro").notNull(),
    consumedMicro: micro("consumed_micro").notNull(),
    feesMicro: micro("fees_micro").notNull(),
    redeployedMicro: micro("redeployed_micro").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.tradeId, t.walletId, t.environment],
      foreignColumns: [trades.id, trades.walletId, trades.environment],
    }),
    unique("sale_proceeds_scope").on(t.id, t.walletId, t.environment),
    index("sale_proceeds_fifo").on(t.walletId, t.soldAt, t.seq),
    check(
      "sale_proceeds_buckets_non_negative",
      sql`available_micro >= 0 and reserved_micro >= 0 and allocated_micro >= 0 and consumed_micro >= 0 and fees_micro >= 0 and redeployed_micro >= 0`,
    ),
    check(
      "sale_proceeds_buckets_balance",
      sql`net_usdc_micro > 0 and available_micro + reserved_micro + allocated_micro + consumed_micro + fees_micro + redeployed_micro = net_usdc_micro`,
    ),
    evidenceMatches("sale_proceeds"),
  ],
);

/* ---------- cards ---------- */

/** Holds display data only. There is deliberately no column for a PAN, CVV or OTP. */
export const cards = pgTable(
  "cards",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    last4: text("last4").notNull(),
    currency: text("currency").notNull(),
    status: cardStatusEnum("status").notNull().default("active"),
    /** Balance last reported by the provider. Not derived from the Money Trail. */
    balanceMicro: micro("balance_micro").notNull().default(sql`0`),
    balanceAsOf: at("balance_as_of").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    unique("cards_scope").on(t.id, t.walletId, t.environment),
    unique("cards_provider_ref").on(t.environment, t.provider, t.providerRef),
    check("cards_last4", sql`last4 ~ '^[0-9]{4}$'`),
    check("cards_balance", sql`balance_micro >= 0`),
  ],
);

export const cardFundings = pgTable(
  "card_fundings",
  {
    id: id(),
    seq: bigserial("seq", { mode: "bigint" }).notNull(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    cardId: uuid("card_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: fundingStatusEnum("status").notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    /** What the user typed: the amount they want on the card. */
    requestedMicro: micro("requested_micro").notNull(),
    estimatedFeeMicro: micro("estimated_fee_micro").notNull(),
    /** What the provider confirmed. Null until confirmed. */
    creditedMicro: micro("credited_micro"),
    actualFeeMicro: micro("actual_fee_micro"),
    returnedMicro: micro("returned_micro").notNull().default(sql`0`),
    failureReason: text("failure_reason"),
    evidence: evidenceEnum("evidence").notNull().default("pending"),
    initiatedAt: at("initiated_at").notNull(),
    confirmedAt: at("confirmed_at"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.cardId, t.walletId, t.environment],
      foreignColumns: [cards.id, cards.walletId, cards.environment],
    }),
    unique("card_fundings_scope").on(t.id, t.walletId, t.environment),
    unique("card_fundings_idempotency").on(t.walletId, t.idempotencyKey),
    unique("card_fundings_provider_ref").on(t.environment, t.provider, t.providerRef),
    index("card_fundings_wallet").on(t.walletId, t.initiatedAt),
    check("card_fundings_amounts", sql`requested_micro > 0 and estimated_fee_micro >= 0 and returned_micro >= 0`),
    check(
      "card_fundings_confirmed",
      sql`(status = 'confirmed') = (credited_micro is not null and actual_fee_micro is not null and confirmed_at is not null)`,
    ),
    check("card_fundings_returned", sql`returned_micro <= coalesce(credited_micro, 0)`),
    evidenceMatches("card_fundings"),
  ],
);

export const cardPurchases = pgTable(
  "card_purchases",
  {
    id: id(),
    seq: bigserial("seq", { mode: "bigint" }).notNull(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    cardId: uuid("card_id").notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    merchant: text("merchant").notNull(),
    status: purchaseStatusEnum("status").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    /** Null when the provider supplied no reliable USD equivalent. Never inferred. */
    usdMicro: micro("usd_micro"),
    exchangeRate: text("exchange_rate"),
    conversionFeeMicro: micro("conversion_fee_micro"),
    conversionSource: text("conversion_source"),
    attribution: attributionEnum("attribution").notNull(),
    evidence: evidenceEnum("evidence").notNull(),
    occurredAt: at("occurred_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.cardId, t.walletId, t.environment],
      foreignColumns: [cards.id, cards.walletId, cards.environment],
    }),
    unique("card_purchases_scope").on(t.id, t.walletId, t.environment),
    unique("card_purchases_provider_ref").on(t.environment, t.provider, t.providerRef),
    index("card_purchases_wallet").on(t.walletId, t.occurredAt),
    check("card_purchases_amounts", sql`amount_minor > 0 and (usd_micro is null or usd_micro > 0)`),
    check("card_purchases_currency", sql`currency ~ '^[A-Z]{3}$'`),
    check("card_purchases_no_usd", sql`usd_micro is not null or attribution in ('unable_to_verify','pending','unattributed')`),
    evidenceMatches("card_purchases"),
  ],
);

/* ---------- Money Trail ---------- */

/**
 * A slice of one card funding, backed by one sale lot (or by no recorded sale
 * when saleProceedsId is null). Purchases consume slices in position order.
 */
export const allocations = pgTable(
  "allocations",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    fundingId: uuid("funding_id").notNull(),
    saleProceedsId: uuid("sale_proceeds_id"),
    kind: allocationKindEnum("kind").notNull(),
    position: integer("position").notNull(),
    amountMicro: micro("amount_micro").notNull(),
    reservedMicro: micro("reserved_micro").notNull(),
    heldMicro: micro("held_micro").notNull(),
    consumedMicro: micro("consumed_micro").notNull(),
    releasedMicro: micro("released_micro").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.fundingId, t.walletId, t.environment],
      foreignColumns: [cardFundings.id, cardFundings.walletId, cardFundings.environment],
    }),
    foreignKey({
      columns: [t.saleProceedsId, t.walletId, t.environment],
      foreignColumns: [saleProceeds.id, saleProceeds.walletId, saleProceeds.environment],
    }),
    unique("allocations_scope").on(t.id, t.walletId, t.environment),
    unique("allocations_position").on(t.fundingId, t.position),
    index("allocations_sale").on(t.saleProceedsId),
    check(
      "allocations_balance",
      sql`amount_micro > 0 and reserved_micro >= 0 and held_micro >= 0 and consumed_micro >= 0 and released_micro >= 0
        and reserved_micro + held_micro + consumed_micro + released_micro = amount_micro`,
    ),
  ],
);

export const moneyTrails = pgTable(
  "money_trails",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    purchaseId: uuid("purchase_id").notNull().unique(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.purchaseId, t.walletId, t.environment],
      foreignColumns: [cardPurchases.id, cardPurchases.walletId, cardPurchases.environment],
    }),
    unique("money_trails_scope").on(t.id, t.walletId, t.environment),
  ],
);

export const refunds = pgTable(
  "refunds",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    purchaseId: uuid("purchase_id").notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    usdMicro: micro("usd_micro"),
    /** Portion returned to the original allocations. */
    restoredMicro: micro("restored_micro").notNull(),
    evidence: evidenceEnum("evidence").notNull(),
    occurredAt: at("occurred_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.purchaseId, t.walletId, t.environment],
      foreignColumns: [cardPurchases.id, cardPurchases.walletId, cardPurchases.environment],
    }),
    unique("refunds_scope").on(t.id, t.walletId, t.environment),
    unique("refunds_provider_ref").on(t.environment, t.provider, t.providerRef),
    index("refunds_purchase").on(t.purchaseId),
    check("refunds_amounts", sql`amount_minor > 0 and (usd_micro is null or usd_micro > 0) and restored_micro >= 0 and restored_micro <= coalesce(usd_micro, 0)`),
    evidenceMatches("refunds"),
  ],
);

/** A provider undoing a purchase or a card load, as opposed to a merchant refund. */
export const reversals = pgTable(
  "reversals",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    purchaseId: uuid("purchase_id"),
    fundingId: uuid("funding_id"),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    amountMicro: micro("amount_micro"),
    restoredMicro: micro("restored_micro").notNull(),
    reason: text("reason").notNull(),
    evidence: evidenceEnum("evidence").notNull(),
    occurredAt: at("occurred_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.purchaseId, t.walletId, t.environment],
      foreignColumns: [cardPurchases.id, cardPurchases.walletId, cardPurchases.environment],
    }),
    foreignKey({
      columns: [t.fundingId, t.walletId, t.environment],
      foreignColumns: [cardFundings.id, cardFundings.walletId, cardFundings.environment],
    }),
    unique("reversals_scope").on(t.id, t.walletId, t.environment),
    unique("reversals_provider_ref").on(t.environment, t.provider, t.providerRef),
    uniqueIndex("reversals_purchase_once").on(t.purchaseId).where(sql`purchase_id is not null`),
    check("reversals_one_target", sql`num_nonnulls(purchase_id, funding_id) = 1`),
    evidenceMatches("reversals"),
  ],
);

/** Append-only. Triggers reject UPDATE and DELETE and cap reversals at the original amount. */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: id(),
    seq: bigserial("seq", { mode: "bigint" }).notNull().unique(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    type: ledgerTypeEnum("type").notNull(),
    amountMicro: micro("amount_micro").notNull(),
    saleProceedsId: uuid("sale_proceeds_id"),
    allocationId: uuid("allocation_id"),
    fundingId: uuid("funding_id"),
    purchaseId: uuid("purchase_id"),
    tradeId: uuid("trade_id"),
    refundId: uuid("refund_id"),
    reversalId: uuid("reversal_id"),
    /** The entry this one undoes, in whole or in part. */
    reversesId: uuid("reverses_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    occurredAt: at("occurred_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    unique("ledger_scope").on(t.id, t.walletId, t.environment),
    foreignKey({ columns: [t.reversesId, t.walletId, t.environment], foreignColumns: [t.id, t.walletId, t.environment] }),
    foreignKey({
      columns: [t.saleProceedsId, t.walletId, t.environment],
      foreignColumns: [saleProceeds.id, saleProceeds.walletId, saleProceeds.environment],
    }),
    foreignKey({
      columns: [t.allocationId, t.walletId, t.environment],
      foreignColumns: [allocations.id, allocations.walletId, allocations.environment],
    }),
    foreignKey({
      columns: [t.fundingId, t.walletId, t.environment],
      foreignColumns: [cardFundings.id, cardFundings.walletId, cardFundings.environment],
    }),
    foreignKey({
      columns: [t.purchaseId, t.walletId, t.environment],
      foreignColumns: [cardPurchases.id, cardPurchases.walletId, cardPurchases.environment],
    }),
    foreignKey({
      columns: [t.tradeId, t.walletId, t.environment],
      foreignColumns: [trades.id, trades.walletId, trades.environment],
    }),
    foreignKey({
      columns: [t.refundId, t.walletId, t.environment],
      foreignColumns: [refunds.id, refunds.walletId, refunds.environment],
    }),
    foreignKey({
      columns: [t.reversalId, t.walletId, t.environment],
      foreignColumns: [reversals.id, reversals.walletId, reversals.environment],
    }),
    unique("ledger_idempotency").on(t.environment, t.idempotencyKey),
    index("ledger_wallet").on(t.walletId, t.seq),
    index("ledger_purchase").on(t.purchaseId),
    index("ledger_reverses").on(t.reversesId),
    check("ledger_amount", sql`amount_micro > 0`),
    check("ledger_reversal_link", sql`(type in ('release','restore','return')) = (reverses_id is not null)`),
  ],
);

/* ---------- receipts ---------- */

export const receipts = pgTable(
  "receipts",
  {
    id: id(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull(),
    trailId: uuid("trail_id").notNull(),
    /** Short human reference printed on the receipt. Not a capability. */
    number: text("number").notNull().unique(),
    /** 128-bit random identifier in the public URL. Replaced on every publish. */
    publicId: text("public_id").unique(),
    status: receiptStatusEnum("status").notNull().default("draft"),
    note: text("note"),
    publishedAt: at("published_at"),
    unpublishedAt: at("unpublished_at"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.trailId, t.walletId, t.environment],
      foreignColumns: [moneyTrails.id, moneyTrails.walletId, moneyTrails.environment],
    }),
    index("receipts_wallet").on(t.walletId, t.createdAt),
    check("receipts_published", sql`status <> 'published' or (public_id is not null and published_at is not null)`),
  ],
);

/** Every flag that would reveal something sensitive defaults to false. */
export const receiptPrivacySettings = pgTable("receipt_privacy_settings", {
  receiptId: uuid("receipt_id").primaryKey().references(() => receipts.id, { onDelete: "cascade" }),
  showMerchant: boolean("show_merchant").notNull().default(true),
  showAmounts: boolean("show_amounts").notNull().default(true),
  showTokenAmount: boolean("show_token_amount").notNull().default(false),
  showExactTimes: boolean("show_exact_times").notNull().default(false),
  showFees: boolean("show_fees").notNull().default(false),
  showWalletAddress: boolean("show_wallet_address").notNull().default(false),
  showSignatures: boolean("show_signatures").notNull().default(false),
});

/* ---------- provenance and audit ---------- */

export const providerEvents = pgTable(
  "provider_events",
  {
    id: id(),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    walletId: uuid("wallet_id").references(() => wallets.id),
    /** Normalised event. Card credentials are rejected before this is written. */
    payload: jsonb("payload").notNull(),
    status: providerEventStatusEnum("status").notNull().default("received"),
    receivedAt: at("received_at").notNull().defaultNow(),
    processedAt: at("processed_at"),
  },
  (t) => [unique("provider_events_once").on(t.environment, t.provider, t.eventId)],
);

/** Append-only. */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    seq: bigserial("seq", { mode: "bigint" }).notNull(),
    userId: uuid("user_id").references(() => users.id),
    walletId: uuid("wallet_id").references(() => wallets.id),
    environment: environmentEnum("environment"),
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: uuid("entity_id"),
    detail: jsonb("detail"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_wallet").on(t.walletId, t.seq), index("audit_entity").on(t.entityType, t.entityId)],
);

/* ---------- demo provider state ---------- */

/** What the demo "chain" says a demo wallet holds. */
export const demoHoldings = pgTable(
  "demo_holdings",
  {
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull().default("demo"),
    /** Token mint, or "USDC". */
    asset: text("asset").notNull(),
    amount: baseUnits("amount").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.walletId, t.asset] }),
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    check("demo_holdings_demo_only", sql`environment = 'demo'`),
    check("demo_holdings_non_negative", sql`amount >= 0`),
  ],
);

/** The demo providers' own book of submitted operations, separate from TRAZA's records. */
export const demoOperations = pgTable(
  "demo_operations",
  {
    ref: text("ref").primaryKey(),
    walletId: uuid("wallet_id").notNull(),
    environment: environmentEnum("environment").notNull().default("demo"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    payload: jsonb("payload").notNull(),
    outcome: text("outcome").notNull(),
    settled: boolean("settled").notNull().default(false),
    submittedAt: at("submitted_at").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.walletId, t.environment], foreignColumns: [wallets.id, wallets.environment] }),
    check("demo_operations_demo_only", sql`environment = 'demo'`),
  ],
);
