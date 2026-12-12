ALTER TABLE "auth_sso_provider" ADD COLUMN "require_sso" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Auth mutations execute as ocmgr_auth. These are invoker functions, never
-- SECURITY DEFINER: no tenant or system authority crosses this boundary.
CREATE FUNCTION clear_invalid_sso_requirement() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT NEW.enabled OR NOT NEW.domain_verified THEN
    NEW.require_sso := false;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER auth_sso_requirement_guard BEFORE INSERT OR UPDATE ON auth_sso_provider
FOR EACH ROW EXECUTE FUNCTION clear_invalid_sso_requirement();
--> statement-breakpoint
CREATE FUNCTION revoke_sso_domain() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE auth_sso_provider SET domain_verified = false, require_sso = false
      WHERE organization_id = OLD.organization_id AND domain = OLD.domain;
    RETURN OLD;
  END IF;
  IF NOT NEW.domain_verified THEN
    UPDATE auth_sso_provider SET domain_verified = false, require_sso = false
      WHERE organization_id = OLD.organization_id AND domain = OLD.domain;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER auth_sso_domain_revoked AFTER UPDATE OF domain_verified OR DELETE ON auth_sso_domain
FOR EACH ROW EXECUTE FUNCTION revoke_sso_domain();
--> statement-breakpoint
CREATE FUNCTION end_removed_member_sessions() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM auth_session WHERE user_id = OLD.user_id AND active_organization_id = OLD.organization_id;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER auth_member_end_sessions AFTER DELETE ON auth_member
FOR EACH ROW EXECUTE FUNCTION end_removed_member_sessions();
--> statement-breakpoint
REVOKE ALL ON FUNCTION clear_invalid_sso_requirement(), revoke_sso_domain(), end_removed_member_sessions() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION clear_invalid_sso_requirement(), revoke_sso_domain(), end_removed_member_sessions() TO ocmgr_auth;
