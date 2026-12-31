-- The records reconciliation leaves behind are append-only, like the ledger.
CREATE TRIGGER sale_verifications_append_only BEFORE UPDATE OR DELETE ON sale_verifications FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER wallet_balance_checks_append_only BEFORE UPDATE OR DELETE ON wallet_balance_checks FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER wallet_outflows_append_only BEFORE UPDATE OR DELETE ON wallet_outflows FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER purchase_conversions_append_only BEFORE UPDATE OR DELETE ON purchase_conversions FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
-- Same rule as before, with one more pair: credit set aside for an unpriced purchase can be put back.
CREATE OR REPLACE FUNCTION check_ledger_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original ledger_entries%ROWTYPE;
  already bigint;
BEGIN
  IF NEW.reverses_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO original FROM ledger_entries WHERE id = NEW.reverses_id FOR UPDATE;
  IF original.allocation_id IS DISTINCT FROM NEW.allocation_id
     OR original.sale_proceeds_id IS DISTINCT FROM NEW.sale_proceeds_id
     OR (NEW.type, original.type) NOT IN (('release','reserve'), ('restore','consume'), ('return','commit'), ('put_back','set_aside')) THEN
    RAISE EXCEPTION 'reversal does not match the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_micro), 0) INTO already FROM ledger_entries WHERE reverses_id = NEW.reverses_id;
  IF already + NEW.amount_micro > original.amount_micro THEN
    RAISE EXCEPTION 'reversal exceeds the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- What a completed purchase cost can't be rewritten. A missing USD figure may be supplied once, never replaced.
CREATE FUNCTION protect_completed_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'completed' AND (
       (NEW.status, NEW.amount_minor, NEW.currency, NEW.occurred_at, NEW.card_id, NEW.provider, NEW.provider_ref, NEW.evidence)
         IS DISTINCT FROM (OLD.status, OLD.amount_minor, OLD.currency, OLD.occurred_at, OLD.card_id, OLD.provider, OLD.provider_ref, OLD.evidence)
       OR (OLD.usd_micro IS NOT NULL AND NEW.usd_micro IS DISTINCT FROM OLD.usd_micro)
     ) THEN
    RAISE EXCEPTION 'the amounts of a completed purchase cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER card_purchases_protect_completed BEFORE UPDATE ON card_purchases FOR EACH ROW EXECUTE FUNCTION protect_completed_purchase();
