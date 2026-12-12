-- CF-zhbukznh: clearing an organisation custom value writes a null-valued row,
-- and that row kept an otherwise-orphaned company from dissolving forever:
-- `unprotectedOrphan` counted any row as protection, and the app role could not
-- delete one (0113 granted SELECT, INSERT, UPDATE) while the foreign key is
-- ON DELETE NO ACTION. A cleared value is no value. Dissolution now ignores it
-- and deletes it in the statement that deletes the company, as the app role,
-- the way its sibling assignment tables (`organisation_tags`,
-- `organisation_members`, `member_custom_values`) are removed. No cascade, so
-- no other path can take a value somebody wrote along with its company.
--
-- The grant is table-wide because a privilege cannot name a value; the trigger
-- narrows it to exactly that: only a cleared row is ever deleted. A value
-- somebody wrote still protects its company and cannot be deleted.
GRANT DELETE ON organisation_custom_values TO ocmgr_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION organisation_custom_values_delete_cleared_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.value IS NOT NULL THEN
    RAISE EXCEPTION 'organisation custom value % is set; only a cleared value is deleted', OLD.field_id
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'Clear the value (set it to null); dissolving the organisation removes cleared rows.';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS organisation_custom_values_delete_cleared_only ON organisation_custom_values;
--> statement-breakpoint
CREATE TRIGGER organisation_custom_values_delete_cleared_only
  BEFORE DELETE ON organisation_custom_values
  FOR EACH ROW EXECUTE FUNCTION organisation_custom_values_delete_cleared_only();
