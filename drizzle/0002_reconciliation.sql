CREATE TYPE "public"."balance_check_status" AS ENUM('reconciled', 'shortfall', 'incomplete', 'unavailable');--> statement-breakpoint
CREATE TYPE "public"."operation_check_status" AS ENUM('scheduled', 'settled', 'needs_review');--> statement-breakpoint
CREATE TYPE "public"."operation_kind" AS ENUM('trade', 'card_funding');--> statement-breakpoint
CREATE TYPE "public"."outflow_kind" AS ENUM('external', 'card_funding', 'trade');--> statement-breakpoint
CREATE TYPE "public"."sale_outcome" AS ENUM('verified', 'rejected', 'ambiguous', 'incomplete', 'unavailable');--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'withdraw';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'set_aside';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'put_back';--> statement-breakpoint
CREATE TABLE "job_heartbeats" (
	"job" text PRIMARY KEY NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"finished_at" timestamp (3) with time zone,
	"last_success_at" timestamp (3) with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"result" jsonb
);
--> statement-breakpoint
CREATE TABLE "operation_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "operation_kind" NOT NULL,
	"entity_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"status" "operation_check_status" DEFAULT 'scheduled' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone NOT NULL,
	"leased_until" timestamp (3) with time zone,
	"last_attempt_at" timestamp (3) with time zone,
	"last_result" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_checks_entity" UNIQUE("kind","entity_id"),
	CONSTRAINT "operation_checks_attempts" CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_conversions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"purchase_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"usd_micro" bigint NOT NULL,
	"exchange_rate" text,
	"conversion_fee_micro" bigint,
	"source" text,
	"evidence" "evidence_status" NOT NULL,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_conversions_purchase_id_unique" UNIQUE("purchase_id"),
	CONSTRAINT "purchase_conversions_provider_ref" UNIQUE("environment","provider","provider_ref"),
	CONSTRAINT "purchase_conversions_amounts" CHECK (usd_micro > 0 and (conversion_fee_micro is null or conversion_fee_micro >= 0)),
	CONSTRAINT "purchase_conversions_evidence_environment" CHECK ((environment = 'demo' and evidence in ('sample','pending','unable_to_verify'))
     or (environment = 'sandbox' and evidence in ('sandbox_test','pending','unable_to_verify'))
     or (environment = 'live' and evidence not in ('sample','sandbox_test')))
);
--> statement-breakpoint
CREATE TABLE "sale_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"trade_id" uuid NOT NULL,
	"signature" text,
	"outcome" "sale_outcome" NOT NULL,
	"reason" text,
	"slot" bigint,
	"net_usdc_micro" bigint,
	"token_amount" numeric(39,0),
	"venues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"usdc_accounts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sale_verifications_verified" CHECK (outcome <> 'verified' or (signature is not null and slot is not null and net_usdc_micro > 0 and token_amount > 0 and jsonb_array_length(usdc_accounts) > 0)),
	CONSTRAINT "sale_verifications_live_only" CHECK (environment = 'live')
);
--> statement-breakpoint
CREATE TABLE "wallet_balance_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"status" "balance_check_status" NOT NULL,
	"reason" text,
	"trigger" text NOT NULL,
	"source" text NOT NULL,
	"balance_micro" bigint,
	"slot" bigint,
	"as_of" timestamp (3) with time zone,
	"unused_before_micro" bigint NOT NULL,
	"withdrawn_micro" bigint NOT NULL,
	"unused_after_micro" bigint NOT NULL,
	"attributable_micro" bigint NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_balance_checks_scope" UNIQUE("id","wallet_id","environment"),
	CONSTRAINT "wallet_balance_checks_amounts" CHECK (withdrawn_micro >= 0 and unused_after_micro >= 0 and unused_before_micro - withdrawn_micro = unused_after_micro),
	CONSTRAINT "wallet_balance_checks_attributable" CHECK (attributable_micro >= 0 and attributable_micro <= unused_after_micro
        and (attributable_micro = 0 or (status = 'reconciled' and attributable_micro <= balance_micro))),
	CONSTRAINT "wallet_balance_checks_reconciled" CHECK (status not in ('reconciled', 'shortfall') or (balance_micro is not null and as_of is not null))
);
--> statement-breakpoint
CREATE TABLE "wallet_monitors" (
	"wallet_id" uuid PRIMARY KEY NOT NULL,
	"environment" "environment" NOT NULL,
	"status" "balance_check_status" NOT NULL,
	"reason" text,
	"balance_micro" bigint,
	"as_of" timestamp (3) with time zone,
	"attributable_micro" bigint NOT NULL,
	"cursor" jsonb,
	"failures" integer DEFAULT 0 NOT NULL,
	"checked_at" timestamp (3) with time zone NOT NULL,
	"reconciled_at" timestamp (3) with time zone,
	"last_check_id" uuid
);
--> statement-breakpoint
CREATE TABLE "wallet_outflows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"ref" text NOT NULL,
	"kind" "outflow_kind" NOT NULL,
	"funding_id" uuid,
	"trade_id" uuid,
	"amount_micro" bigint NOT NULL,
	"from_proceeds_micro" bigint NOT NULL,
	"slot" bigint,
	"occurred_at" timestamp (3) with time zone NOT NULL,
	"balance_check_id" uuid NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_outflows_once" UNIQUE("wallet_id","ref"),
	CONSTRAINT "wallet_outflows_amounts" CHECK (amount_micro > 0 and from_proceeds_micro >= 0 and from_proceeds_micro <= amount_micro),
	CONSTRAINT "wallet_outflows_kind" CHECK ((kind = 'card_funding') = (funding_id is not null) and (kind = 'trade') = (trade_id is not null) and (kind = 'external' or from_proceeds_micro = 0))
);
--> statement-breakpoint
ALTER TABLE "allocations" DROP CONSTRAINT "allocations_balance";--> statement-breakpoint
ALTER TABLE "ledger_entries" DROP CONSTRAINT "ledger_reversal_link";--> statement-breakpoint
ALTER TABLE "sale_proceeds" DROP CONSTRAINT "sale_proceeds_buckets_non_negative";--> statement-breakpoint
ALTER TABLE "sale_proceeds" DROP CONSTRAINT "sale_proceeds_buckets_balance";--> statement-breakpoint
ALTER TABLE "allocations" ADD COLUMN "set_aside_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD COLUMN "balance_check_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "balance_check_id" uuid;--> statement-breakpoint
ALTER TABLE "provider_events" ADD COLUMN "ignored_reason" text;--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD COLUMN "withdrawn_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD COLUMN "set_aside_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "operation_checks" ADD CONSTRAINT "operation_checks_wallet_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_conversions" ADD CONSTRAINT "purchase_conversions_purchase_fk" FOREIGN KEY ("purchase_id","wallet_id","environment") REFERENCES "public"."card_purchases"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_verifications" ADD CONSTRAINT "sale_verifications_trade_fk" FOREIGN KEY ("trade_id","wallet_id","environment") REFERENCES "public"."trades"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_balance_checks" ADD CONSTRAINT "wallet_balance_checks_wallet_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_monitors" ADD CONSTRAINT "wallet_monitors_wallet_fk" FOREIGN KEY ("wallet_id","environment") REFERENCES "public"."wallets"("id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_monitors" ADD CONSTRAINT "wallet_monitors_check_fk" FOREIGN KEY ("last_check_id","wallet_id","environment") REFERENCES "public"."wallet_balance_checks"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_outflows" ADD CONSTRAINT "wallet_outflows_check_fk" FOREIGN KEY ("balance_check_id","wallet_id","environment") REFERENCES "public"."wallet_balance_checks"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_outflows" ADD CONSTRAINT "wallet_outflows_funding_fk" FOREIGN KEY ("funding_id","wallet_id","environment") REFERENCES "public"."card_fundings"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_outflows" ADD CONSTRAINT "wallet_outflows_trade_fk" FOREIGN KEY ("trade_id","wallet_id","environment") REFERENCES "public"."trades"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "operation_checks_due" ON "operation_checks" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "sale_verifications_trade" ON "sale_verifications" USING btree ("trade_id","seq");--> statement-breakpoint
CREATE INDEX "sale_verifications_wallet" ON "sale_verifications" USING btree ("wallet_id","slot");--> statement-breakpoint
CREATE INDEX "wallet_balance_checks_wallet" ON "wallet_balance_checks" USING btree ("wallet_id","seq");--> statement-breakpoint
CREATE INDEX "wallet_monitors_checked" ON "wallet_monitors" USING btree ("checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_outflows_funding_once" ON "wallet_outflows" USING btree ("funding_id") WHERE funding_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_outflows_trade_once" ON "wallet_outflows" USING btree ("trade_id") WHERE trade_id is not null;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD CONSTRAINT "card_fundings_balance_check_fk" FOREIGN KEY ("balance_check_id","wallet_id","environment") REFERENCES "public"."wallet_balance_checks"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_balance_check_fk" FOREIGN KEY ("balance_check_id","wallet_id","environment") REFERENCES "public"."wallet_balance_checks"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_allocation" ON "ledger_entries" USING btree ("allocation_id");--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_balance" CHECK (amount_micro > 0 and reserved_micro >= 0 and held_micro >= 0 and consumed_micro >= 0 and released_micro >= 0 and set_aside_micro >= 0
        and reserved_micro + held_micro + consumed_micro + released_micro + set_aside_micro = amount_micro);--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_withdraw_link" CHECK ((type::text = 'withdraw') = (balance_check_id is not null));--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_reversal_link" CHECK ((type::text in ('release','restore','return','put_back')) = (reverses_id is not null));--> statement-breakpoint
ALTER TABLE "provider_events" ADD CONSTRAINT "provider_events_ignored" CHECK ((status = 'ignored') = (ignored_reason is not null));--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD CONSTRAINT "sale_proceeds_buckets_non_negative" CHECK (available_micro >= 0 and reserved_micro >= 0 and allocated_micro >= 0 and consumed_micro >= 0 and fees_micro >= 0 and redeployed_micro >= 0 and withdrawn_micro >= 0 and set_aside_micro >= 0);--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD CONSTRAINT "sale_proceeds_buckets_balance" CHECK (net_usdc_micro > 0 and available_micro + reserved_micro + allocated_micro + consumed_micro + fees_micro + redeployed_micro + withdrawn_micro + set_aside_micro = net_usdc_micro);