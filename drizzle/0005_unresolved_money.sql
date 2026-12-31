ALTER TYPE "public"."funding_status" ADD VALUE 'unresolved';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'strand';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'unstrand';--> statement-breakpoint
ALTER TABLE "allocations" DROP CONSTRAINT "allocations_balance";--> statement-breakpoint
ALTER TABLE "ledger_entries" DROP CONSTRAINT "ledger_reversal_link";--> statement-breakpoint
ALTER TABLE "sale_proceeds" DROP CONSTRAINT "sale_proceeds_buckets_non_negative";--> statement-breakpoint
ALTER TABLE "sale_proceeds" DROP CONSTRAINT "sale_proceeds_buckets_balance";--> statement-breakpoint
ALTER TABLE "allocations" ADD COLUMN "unresolved_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD COLUMN "received_micro" bigint;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD COLUMN "unresolved_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD COLUMN "unresolved_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_balance" CHECK (amount_micro > 0 and reserved_micro >= 0 and held_micro >= 0 and consumed_micro >= 0 and released_micro >= 0 and set_aside_micro >= 0 and unresolved_micro >= 0
        and reserved_micro + held_micro + consumed_micro + released_micro + set_aside_micro + unresolved_micro = amount_micro);--> statement-breakpoint
ALTER TABLE "card_fundings" ADD CONSTRAINT "card_fundings_unresolved" CHECK ((status::text <> 'unresolved' or unresolved_at is not null)
        and (unresolved_at is null or status::text in ('unresolved','confirmed'))
        and (received_micro is null or (received_micro > 0 and unresolved_at is not null)));--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_reversal_link" CHECK ((type::text in ('release','restore','return','put_back','unstrand')) = (reverses_id is not null));--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD CONSTRAINT "sale_proceeds_buckets_non_negative" CHECK (available_micro >= 0 and reserved_micro >= 0 and allocated_micro >= 0 and consumed_micro >= 0 and fees_micro >= 0 and redeployed_micro >= 0 and withdrawn_micro >= 0 and set_aside_micro >= 0 and unresolved_micro >= 0);--> statement-breakpoint
ALTER TABLE "sale_proceeds" ADD CONSTRAINT "sale_proceeds_buckets_balance" CHECK (net_usdc_micro > 0 and available_micro + reserved_micro + allocated_micro + consumed_micro + fees_micro + redeployed_micro + withdrawn_micro + set_aside_micro + unresolved_micro = net_usdc_micro);--> statement-breakpoint
-- Same rule as before, with one more pair: unresolved money can leave its bucket when the card is credited after all.
-- It can never be released: an amount that was ever stranded counts against what may still be given back.
CREATE OR REPLACE FUNCTION check_ledger_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original ledger_entries%ROWTYPE;
  already bigint;
BEGIN
  IF NEW.reverses_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO original FROM ledger_entries WHERE id = NEW.reverses_id FOR UPDATE;
  IF original.allocation_id IS DISTINCT FROM NEW.allocation_id
     OR original.sale_proceeds_id IS DISTINCT FROM NEW.sale_proceeds_id
     OR (NEW.type, original.type) NOT IN (('release','reserve'), ('restore','consume'), ('return','commit'), ('put_back','set_aside'), ('unstrand','strand')) THEN
    RAISE EXCEPTION 'reversal does not match the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_micro), 0) INTO already FROM ledger_entries
    WHERE reverses_id = NEW.reverses_id OR (NEW.type = 'release' AND type = 'strand' AND allocation_id = NEW.allocation_id);
  IF already + NEW.amount_micro > original.amount_micro THEN
    RAISE EXCEPTION 'reversal exceeds the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
