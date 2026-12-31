CREATE TABLE "trade_preparations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"wallet_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"trade_id" uuid NOT NULL,
	"transaction" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trade_preparations_never_demo" CHECK (environment <> 'demo')
);
--> statement-breakpoint
ALTER TABLE "trade_preparations" ADD CONSTRAINT "trade_preparations_trade_fk" FOREIGN KEY ("trade_id","wallet_id","environment") REFERENCES "public"."trades"("id","wallet_id","environment") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trade_preparations_trade" ON "trade_preparations" USING btree ("trade_id","seq");--> statement-breakpoint
CREATE TRIGGER trade_preparations_append_only BEFORE UPDATE OR DELETE ON trade_preparations FOR EACH ROW EXECUTE FUNCTION reject_mutation();
