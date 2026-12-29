CREATE TYPE "public"."allocation_kind" AS ENUM('principal', 'fee');--> statement-breakpoint
CREATE TYPE "public"."attribution_status" AS ENUM('pending', 'attributed', 'partial', 'unattributed', 'unable_to_verify');--> statement-breakpoint
CREATE TYPE "public"."card_status" AS ENUM('active', 'frozen', 'closed');--> statement-breakpoint
CREATE TYPE "public"."environment" AS ENUM('demo', 'sandbox', 'live');--> statement-breakpoint
CREATE TYPE "public"."evidence_status" AS ENUM('verified_solana', 'confirmed_vibed', 'reported_vibed', 'pending', 'unable_to_verify', 'sandbox_test', 'sample');--> statement-breakpoint
CREATE TYPE "public"."funding_status" AS ENUM('reserved', 'processing', 'unknown', 'confirmed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."ledger_entry_type" AS ENUM('proceeds_recorded', 'reserve', 'release', 'commit', 'fee_spent', 'redeploy', 'consume', 'restore', 'return');--> statement-breakpoint
CREATE TYPE "public"."provider_event_status" AS ENUM('received', 'processed', 'ignored');--> statement-breakpoint
CREATE TYPE "public"."purchase_status" AS ENUM('pending', 'completed', 'declined');--> statement-breakpoint
CREATE TYPE "public"."receipt_status" AS ENUM('draft', 'published', 'unpublished');--> statement-breakpoint
CREATE TYPE "public"."trade_side" AS ENUM('sell', 'buy');--> statement-breakpoint
CREATE TYPE "public"."trade_status" AS ENUM('quoted', 'signed', 'submitted', 'confirmed', 'finalized', 'failed', 'cancelled', 'expired');--> statement-breakpoint
CREATE TYPE "public"."wallet_kind" AS ENUM('solana', 'demo');--> statement-breakpoint
CREATE TABLE "allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"funding_id" uuid NOT NULL,
	"sale_proceeds_id" uuid,
	"kind" "allocation_kind" NOT NULL,
	"position" integer NOT NULL,
	"amount_micro" bigint NOT NULL,
	"reserved_micro" bigint NOT NULL,
	"held_micro" bigint NOT NULL,
	"consumed_micro" bigint NOT NULL,
	"released_micro" bigint NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocations_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "allocations_position" UNIQUE("funding_id","position"),
	CONSTRAINT "allocations_balance" CHECK (amount_micro > 0 and reserved_micro >= 0 and held_micro >= 0 and consumed_micro >= 0 and released_micro >= 0
        and reserved_micro + held_micro + consumed_micro + released_micro = amount_micro)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"user_id" uuid,
	"wallet_id" uuid,
	"environment" "environment",
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" uuid,
	"detail" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_fundings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"card_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" "funding_status" NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"requested_micro" bigint NOT NULL,
	"estimated_fee_micro" bigint NOT NULL,
	"credited_micro" bigint,
	"actual_fee_micro" bigint,
	"returned_micro" bigint DEFAULT 0 NOT NULL,
	"failure_reason" text,
	"evidence" "evidence_status" DEFAULT 'pending' NOT NULL,
	"initiated_at" timestamp (3) with time zone NOT NULL,
	"confirmed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_fundings_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "card_fundings_idempotency" UNIQUE("wallet_id","idempotency_key"),
	CONSTRAINT "card_fundings_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "card_fundings_amounts" CHECK (requested_micro > 0 and estimated_fee_micro >= 0 and returned_micro >= 0),
	CONSTRAINT "card_fundings_confirmed" CHECK ((status = 'confirmed') = (credited_micro is not null and actual_fee_micro is not null and confirmed_at is not null)),
	CONSTRAINT "card_fundings_returned" CHECK (returned_micro <= coalesce(credited_micro, 0)),
	CONSTRAINT "card_fundings_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "card_purchases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"card_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"merchant" text NOT NULL,
	"status" "purchase_status" NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"usd_micro" bigint,
	"exchange_rate" text,
	"conversion_fee_micro" bigint,
	"conversion_source" text,
	"attribution" "attribution_status" NOT NULL,
	"evidence" "evidence_status" NOT NULL,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_purchases_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "card_purchases_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "card_purchases_amounts" CHECK (amount_minor > 0 and (usd_micro is null or usd_micro > 0)),
	CONSTRAINT "card_purchases_currency" CHECK (currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "card_purchases_no_usd" CHECK (usd_micro is not null or attribution in ('unable_to_verify','pending','unattributed')),
	CONSTRAINT "card_purchases_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"last4" text NOT NULL,
	"currency" text NOT NULL,
	"status" "card_status" DEFAULT 'active' NOT NULL,
	"balance_micro" bigint DEFAULT 0 NOT NULL,
	"balance_as_of" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cards_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "cards_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "cards_last4" CHECK (last4 ~ '^[0-9]{4}$'),
	CONSTRAINT "cards_balance" CHECK (balance_micro >= 0)
);
--> statement-breakpoint
CREATE TABLE "demo_holdings" (
	"wallet_id" uuid NOT NULL,
	"environment" "environment" DEFAULT 'demo' NOT NULL,
	"asset" text NOT NULL,
	"amount" numeric(39,0) NOT NULL,
	CONSTRAINT "demo_holdings_wallet_id_asset_pk" PRIMARY KEY("wallet_id","asset"),
	CONSTRAINT "demo_holdings_demo_only" CHECK (environment = 'demo'),
	CONSTRAINT "demo_holdings_non_negative" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "demo_operations" (
	"ref" text PRIMARY KEY NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" DEFAULT 'demo' NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"outcome" text NOT NULL,
	"settled" boolean DEFAULT false NOT NULL,
	"submitted_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "demo_operations_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "demo_operations_demo_only" CHECK (environment = 'demo')
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"type" "ledger_entry_type" NOT NULL,
	"amount_micro" bigint NOT NULL,
	"sale_proceeds_id" uuid,
	"allocation_id" uuid,
	"funding_id" uuid,
	"purchase_id" uuid,
	"trade_id" uuid,
	"refund_id" uuid,
	"reversal_id" uuid,
	"reverses_id" uuid,
	"idempotency_key" text NOT NULL,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_seq_unique" UNIQUE("seq"),
	CONSTRAINT "ledger_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "ledger_idempotency" UNIQUE("environment","idempotency_key"),
	CONSTRAINT "ledger_amount" CHECK (amount_micro > 0),
	CONSTRAINT "ledger_reversal_link" CHECK ((type in ('release','restore','return')) = (reverses_id is not null))
);
--> statement-breakpoint
CREATE TABLE "money_trails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"purchase_id" uuid NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "money_trails_purchase_id_unique" UNIQUE("purchase_id"),
	CONSTRAINT "money_trails_scope" UNIQUE("id","wallet_id","environment")
);
--> statement-breakpoint
CREATE TABLE "provider_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "environment" NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"wallet_id" uuid,
	"payload" jsonb NOT NULL,
	"status" "provider_event_status" DEFAULT 'received' NOT NULL,
	"received_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp (3) with time zone,
	CONSTRAINT "provider_events_once" UNIQUE("environment","provider","event_id")
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" text NOT NULL,
	"window_start" timestamp (3) with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "rate_limits_key_window_start_pk" PRIMARY KEY("key","window_start")
);
--> statement-breakpoint
CREATE TABLE "receipt_privacy_settings" (
	"receipt_id" uuid PRIMARY KEY NOT NULL,
	"show_merchant" boolean DEFAULT true NOT NULL,
	"show_amounts" boolean DEFAULT true NOT NULL,
	"show_token_amount" boolean DEFAULT false NOT NULL,
	"show_exact_times" boolean DEFAULT false NOT NULL,
	"show_fees" boolean DEFAULT false NOT NULL,
	"show_wallet_address" boolean DEFAULT false NOT NULL,
	"show_signatures" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"trail_id" uuid NOT NULL,
	"number" text NOT NULL,
	"public_id" text,
	"status" "receipt_status" DEFAULT 'draft' NOT NULL,
	"note" text,
	"published_at" timestamp (3) with time zone,
	"unpublished_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipts_number_unique" UNIQUE("number"),
	CONSTRAINT "receipts_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "receipts_published" CHECK (status <> 'published' or (public_id is not null and published_at is not null))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"purchase_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"usd_micro" bigint,
	"restored_micro" bigint NOT NULL,
	"evidence" "evidence_status" NOT NULL,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "refunds_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "refunds_amounts" CHECK (amount_minor > 0 and (usd_micro is null or usd_micro > 0) and restored_micro >= 0 and restored_micro <= coalesce(usd_micro, 0)),
	CONSTRAINT "refunds_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "reversals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"purchase_id" uuid,
	"funding_id" uuid,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"amount_micro" bigint,
	"restored_micro" bigint NOT NULL,
	"reason" text NOT NULL,
	"evidence" "evidence_status" NOT NULL,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reversals_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "reversals_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "reversals_one_target" CHECK (num_nonnulls(purchase_id, funding_id) = 1),
	CONSTRAINT "reversals_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "sale_proceeds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"trade_id" uuid NOT NULL,
	"token_mint" text NOT NULL,
	"token_symbol" text NOT NULL,
	"token_decimals" smallint NOT NULL,
	"token_amount" numeric(39,0) NOT NULL,
	"net_usdc_micro" bigint NOT NULL,
	"signature" text,
	"provider" text NOT NULL,
	"evidence" "evidence_status" NOT NULL,
	"sold_at" timestamp (3) with time zone NOT NULL,
	"available_micro" bigint NOT NULL,
	"reserved_micro" bigint NOT NULL,
	"allocated_micro" bigint NOT NULL,
	"consumed_micro" bigint NOT NULL,
	"fees_micro" bigint NOT NULL,
	"redeployed_micro" bigint NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sale_proceeds_trade_id_unique" UNIQUE("trade_id"),
	CONSTRAINT "sale_proceeds_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "sale_proceeds_buckets_non_negative" CHECK (available_micro >= 0 and reserved_micro >= 0 and allocated_micro >= 0 and consumed_micro >= 0 and fees_micro >= 0 and redeployed_micro >= 0),
	CONSTRAINT "sale_proceeds_buckets_balance" CHECK (net_usdc_micro > 0 and available_micro + reserved_micro + allocated_micro + consumed_micro + fees_micro + redeployed_micro = net_usdc_micro),
	CONSTRAINT "sale_proceeds_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"revoked_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" "environment" NOT NULL,
	"mint" text NOT NULL,
	"symbol" text NOT NULL,
	"name" text NOT NULL,
	"decimals" smallint NOT NULL,
	"description" text,
	"sample_price_pico" bigint,
	CONSTRAINT "tokens_mint_environment" UNIQUE("environment","mint"),
	CONSTRAINT "tokens_id_environment" UNIQUE("id","environment"),
	CONSTRAINT "tokens_sample_price_demo_only" CHECK (sample_price_pico is null or environment = 'demo')
);
--> statement-breakpoint
CREATE TABLE "trades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"token_id" uuid NOT NULL,
	"side" "trade_side" NOT NULL,
	"status" "trade_status" DEFAULT 'quoted' NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"token_amount" numeric(39,0) NOT NULL,
	"quoted_usdc_micro" bigint NOT NULL,
	"min_usdc_micro" bigint,
	"network_fee_lamports" bigint,
	"slippage_bps" integer,
	"quote_expires_at" timestamp (3) with time zone NOT NULL,
	"actual_usdc_micro" bigint,
	"actual_token_amount" numeric(39,0),
	"signature" text,
	"failure_reason" text,
	"evidence" "evidence_status" DEFAULT 'pending' NOT NULL,
	"submitted_at" timestamp (3) with time zone,
	"confirmed_at" timestamp (3) with time zone,
	"finalized_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trades_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "trades_signature" UNIQUE("environment","signature"),
	CONSTRAINT "trades_amounts" CHECK (token_amount > 0 and quoted_usdc_micro > 0 and (actual_usdc_micro is null or actual_usdc_micro > 0)),
	CONSTRAINT "trades_finalized_has_actuals" CHECK (status <> 'finalized' or (actual_usdc_micro is not null and finalized_at is not null)),
	CONSTRAINT "trades_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallet_auth_nonces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"nonce" text NOT NULL,
	"address" text NOT NULL,
	"domain" text NOT NULL,
	"message" text NOT NULL,
	"browser_hash" text NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"consumed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_auth_nonces_nonce_unique" UNIQUE("nonce")
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"kind" "wallet_kind" NOT NULL,
	"address" text NOT NULL,
	"verified_at" timestamp (3) with time zone,
	"retired_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_address_environment" UNIQUE("environment","address"),
	CONSTRAINT "wallets_id_environment" UNIQUE("id","environment"),
	CONSTRAINT "wallets_demo_kind" CHECK ((kind = 'demo') = (environment = 'demo')),
	CONSTRAINT "wallets_verified" CHECK (kind = 'demo' or verified_at is not null)
);
--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_funding_id_wallet_id_environment_card_fundings_id_wallet_id_environment_fk" FOREIGN KEY ("funding_id","wallet_id","environment") REFERENCES "public"."card_fundings"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_sale_proceeds_id_wallet_id_environment_sale_proceeds_id_wallet_id_environment_fk" FOREIGN KEY ("sale_proceeds_id","wallet_id","environment") REFERENCES "public"."sale_proceeds"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD CONSTRAINT "card_fundings_card_id_wallet_id_environment_cards_id_wallet_id_environment_fk" FOREIGN KEY ("card_id","wallet_id","environment") REFERENCES "public"."cards"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_purchases" ADD CONSTRAINT "card_purchases_card_id_wallet_id_environment_cards_id_wallet_id_environment_fk" FOREIGN KEY ("card_id","wallet_id","environment") REFERENCES "public"."cards"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_holdings" ADD CONSTRAINT "demo_holdings_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_operations" ADD CONSTRAINT "demo_operations_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_reverses_id_wallet_id_environment_ledger_entries_id_wallet_id_environment_fk" FOREIGN KEY ("reverses_id","wallet_id","environment") REFERENCES "public"."ledger_entries"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_sale_proceeds_id_wallet_id_environment_sale_proceeds_id_wallet_id_environment_fk" FOREIGN KEY ("sale_proceeds_id","wallet_id","environment") REFERENCES "public"."sale_proceeds"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_allocation_id_wallet_id_environment_allocations_id_wallet_id_environment_fk" FOREIGN KEY ("allocation_id","wallet_id","environment") REFERENCES "public"."allocations"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_funding_id_wallet_id_environment_card_fundings_id_wallet_id_environment_fk" FOREIGN KEY ("funding_id","wallet_id","environment") REFERENCES "public"."card_fundings"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_purchase_id_wallet_id_environment_card_purchases_id_wallet_id_environment_fk" FOREIGN KEY ("purchase_id","wallet_id","environment") REFERENCES "public"."card_purchases"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_trade_id_wallet_id_environment_trades_id_wallet_id_environment_fk" FOREIGN KEY ("trade_id","wallet_id","environment") REFERENCES "public"."trades"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_refund_id_wallet_id_environment_refunds_id_wallet_id_environment_fk" FOREIGN KEY ("refund_id","wallet_id","environment") REFERENCES "public"."refunds"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_reversal_id_wallet_id_environment_reversals_id_wallet_id_environment_fk" FOREIGN KEY ("reversal_id","wallet_id","environment") REFERENCES "public"."reversals"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_trails" ADD CONSTRAINT "money_trails_purchase_id_wallet_id_environment_card_purchases_id_wallet_id_environment_fk" FOREIGN KEY ("purchase_id","wallet_id","environment") REFERENCES "public"."card_purchases"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_events" ADD CONSTRAINT "provider_events_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_privacy_settings" ADD CONSTRAINT "receipt_privacy_settings_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_trail_id_wallet_id_environment_money_trails_id_wallet_id_environment_fk" FOREIGN KEY ("trail_id","wallet_id","environment") REFERENCES "public"."money_trails"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_purchase_id_wallet_id_environment_card_purchases_id_wallet_id_environment_fk" FOREIGN KEY ("purchase_id","wallet_id","environment") REFERENCES "public"."card_purchases"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reversals" ADD CONSTRAINT "reversals_purchase_id_wallet_id_environment_card_purchases_id_wallet_id_environment_fk" FOREIGN KEY ("purchase_id","wallet_id","environment") REFERENCES "public"."card_purchases"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reversals" ADD CONSTRAINT "reversals_funding_id_wallet_id_environment_card_fundings_id_wallet_id_environment_fk" FOREIGN KEY ("funding_id","wallet_id","environment") REFERENCES "public"."card_fundings"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD CONSTRAINT "sale_proceeds_trade_id_wallet_id_environment_trades_id_wallet_id_environment_fk" FOREIGN KEY ("trade_id","wallet_id","environment") REFERENCES "public"."trades"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_wallet_id_environment_wallets_id_environment_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_token_id_environment_tokens_id_environment_fk" FOREIGN KEY ("token_id","environment") REFERENCES "public"."tokens"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "allocations_sale" ON "allocations" USING btree ("sale_proceeds_id");--> statement-breakpoint
CREATE INDEX "audit_wallet" ON "audit_logs" USING btree ("wallet_id","seq");--> statement-breakpoint
CREATE INDEX "audit_entity" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "card_fundings_wallet" ON "card_fundings" USING btree ("wallet_id","initiated_at");--> statement-breakpoint
CREATE INDEX "card_purchases_wallet" ON "card_purchases" USING btree ("wallet_id","occurred_at");--> statement-breakpoint
CREATE INDEX "ledger_wallet" ON "ledger_entries" USING btree ("wallet_id","seq");--> statement-breakpoint
CREATE INDEX "ledger_purchase" ON "ledger_entries" USING btree ("purchase_id");--> statement-breakpoint
CREATE INDEX "ledger_reverses" ON "ledger_entries" USING btree ("reverses_id");--> statement-breakpoint
CREATE INDEX "receipts_wallet" ON "receipts" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE INDEX "refunds_purchase" ON "refunds" USING btree ("purchase_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reversals_purchase_once" ON "reversals" USING btree ("purchase_id") WHERE purchase_id is not null;--> statement-breakpoint
CREATE INDEX "sale_proceeds_fifo" ON "sale_proceeds" USING btree ("wallet_id","sold_at","seq");--> statement-breakpoint
CREATE INDEX "sessions_user" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "trades_wallet_created" ON "trades" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE INDEX "nonces_expires" ON "wallet_auth_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "wallets_one_active" ON "wallets" USING btree ("user_id","environment") WHERE retired_at is null;