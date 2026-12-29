-- The ledger, audit log, refunds and reversals are append-only.
CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER refunds_append_only BEFORE UPDATE OR DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
CREATE TRIGGER reversals_append_only BEFORE UPDATE OR DELETE ON reversals FOR EACH ROW EXECUTE FUNCTION reject_mutation();
--> statement-breakpoint
-- A reversing entry must undo the matching kind of entry on the same allocation,
-- and all entries reversing one original can never exceed its amount.
CREATE FUNCTION check_ledger_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original ledger_entries%ROWTYPE;
  already bigint;
BEGIN
  IF NEW.reverses_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO original FROM ledger_entries WHERE id = NEW.reverses_id FOR UPDATE;
  IF original.allocation_id IS DISTINCT FROM NEW.allocation_id
     OR original.sale_proceeds_id IS DISTINCT FROM NEW.sale_proceeds_id
     OR (NEW.type, original.type) NOT IN (('release','reserve'), ('restore','consume'), ('return','commit')) THEN
    RAISE EXCEPTION 'reversal does not match the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_micro), 0) INTO already FROM ledger_entries WHERE reverses_id = NEW.reverses_id;
  IF already + NEW.amount_micro > original.amount_micro THEN
    RAISE EXCEPTION 'reversal exceeds the original ledger entry' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_check_reversal BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION check_ledger_reversal();
