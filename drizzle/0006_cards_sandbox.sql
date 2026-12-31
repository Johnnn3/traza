ALTER TYPE "public"."card_status" ADD VALUE 'issuing';--> statement-breakpoint
ALTER TYPE "public"."card_status" ADD VALUE 'activating';--> statement-breakpoint
ALTER TYPE "public"."card_status" ADD VALUE 'failed';--> statement-breakpoint
ALTER TYPE "public"."funding_status" ADD VALUE 'awaiting_payment';--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "provider_ref" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "last4" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "balance_micro" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "balance_micro" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "balance_as_of" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "cards" ALTER COLUMN "balance_as_of" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD COLUMN "issue_fee_micro" bigint;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD COLUMN "payment_expires_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "cards" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "cards" ADD COLUMN "checked_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "card_fundings" ADD CONSTRAINT "card_fundings_awaiting_payment" CHECK (status::text <> 'awaiting_payment' or (provider_ref is not null and payment_expires_at is not null));--> statement-breakpoint
ALTER TABLE "card_fundings" ADD CONSTRAINT "card_fundings_issue_fee" CHECK (issue_fee_micro > 0 and issue_fee_micro <= estimated_fee_micro);--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_kind" CHECK (kind in ('standard', 'online'));--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_usable" CHECK (status::text not in ('active', 'frozen') or (provider_ref is not null and last4 is not null));