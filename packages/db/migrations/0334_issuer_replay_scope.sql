-- ocmgr:lock-ok receipts live only until their assertion expires (minutes) and are pruned by oauth.sweep, so the table is small
-- Freeze the mapping while converting existing receipts, including ones written
-- by a previous process version. Trust deletions used to cascade into this table.
LOCK TABLE public.auth_trusted_issuer IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE public.auth_trusted_issuer_jti
  DROP CONSTRAINT auth_trusted_issuer_jti_issuer_id_auth_trusted_issuer_id_fk,
  ADD COLUMN issuer_key text DEFAULT '' NOT NULL;
--> statement-breakpoint
UPDATE public.auth_trusted_issuer_jti r
SET issuer_key = encode(sha256(convert_to(t.issuer, 'UTF8')), 'hex')
FROM public.auth_trusted_issuer t WHERE t.id = r.issuer_id;
--> statement-breakpoint
-- Earlier writers could accept the same issuer/JTI in several workspaces.
-- Keep it spent until the last of those acceptance windows ends.
WITH ranked AS (
  SELECT issuer_id, jti, row_number() OVER (
    PARTITION BY issuer_key, jti ORDER BY expires_at DESC, issuer_id
  ) AS position FROM public.auth_trusted_issuer_jti
)
DELETE FROM public.auth_trusted_issuer_jti r USING ranked d
WHERE d.position > 1 AND (r.issuer_id, r.jti) = (d.issuer_id, d.jti);
--> statement-breakpoint
ALTER TABLE public.auth_trusted_issuer_jti
  ADD CONSTRAINT auth_trusted_issuer_jti_issuer_key_jti UNIQUE (issuer_key, jti);
--> statement-breakpoint
-- Derive the fixed-size key in the DB even for writers deployed before this
-- migration. Keep the trust-row ID for diagnostics and the expiry sweep.
CREATE FUNCTION public.set_trusted_issuer_jti_key() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  SELECT encode(sha256(convert_to(t.issuer, 'UTF8')), 'hex') INTO NEW.issuer_key
  FROM public.auth_trusted_issuer t WHERE t.id = NEW.issuer_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assertion receipt requires a current trusted issuer' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER set_trusted_issuer_jti_key BEFORE INSERT ON public.auth_trusted_issuer_jti
FOR EACH ROW EXECUTE FUNCTION public.set_trusted_issuer_jti_key();
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.set_trusted_issuer_jti_key() FROM PUBLIC;
