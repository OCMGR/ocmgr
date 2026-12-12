CREATE TABLE "auth_scim_connection_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"connection_key" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"decommissioned_at" timestamp with time zone,
	"decommission_status" text NOT NULL,
	"decommission_cursor_user_id" text,
	"decommission_reconciled_user_count" integer NOT NULL,
	"decommission_batch_count" integer NOT NULL,
	"decommission_revision" integer NOT NULL,
	"decommission_completed_at" timestamp with time zone,
	"decommission_lease_id" text,
	"decommission_lease_expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "auth_scim_group" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"revision" integer NOT NULL,
	"display_name" text NOT NULL,
	"display_name_key" text NOT NULL,
	"external_id" text,
	"external_id_key" text,
	"order_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_group_member" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"group_id" text NOT NULL,
	"scim_user_id" text NOT NULL,
	"membership_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_identity_tombstone" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"external_id" text NOT NULL,
	"external_id_key" text NOT NULL,
	"user_id" text NOT NULL,
	"profile" text NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_managed_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"creation_request_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"status" text NOT NULL,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"decommission_started_at" timestamp with time zone,
	"decommission_started_by" text,
	"decommissioned_at" timestamp with time zone,
	"decommissioned_by" text
);
--> statement-breakpoint
CREATE TABLE "auth_scim_managed_connection_event" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_record_id" text NOT NULL,
	"event_key" text NOT NULL,
	"sequence" integer NOT NULL,
	"type" text NOT NULL,
	"actor_id" text NOT NULL,
	"credential_id" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_managed_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_record_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"token_digest" text NOT NULL,
	"hash_version" text NOT NULL,
	"active_slot_key" text NOT NULL,
	"status" text NOT NULL,
	"serialized_scopes" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"decommissioned_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "auth_scim_projection_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"scim_user_id" text NOT NULL,
	"user_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"source_value" text,
	"role" text NOT NULL,
	"grant_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_subject" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"profile_source_id" text,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_scim_user" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"provisioning_domain_id" text NOT NULL,
	"user_id" text NOT NULL,
	"connection_user_key" text NOT NULL,
	"user_name" text NOT NULL,
	"user_name_key" text NOT NULL,
	"primary_email" text NOT NULL,
	"work_email_value_index" text NOT NULL,
	"email_value_index" text NOT NULL,
	"display_name" text NOT NULL,
	"formatted_name" text NOT NULL,
	"given_name" text,
	"family_name" text,
	"serialized_emails" text NOT NULL,
	"serialized_attributes" text,
	"external_id" text,
	"external_id_key" text,
	"active" boolean NOT NULL,
	"order_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_scim_group_member" ADD CONSTRAINT "auth_scim_group_member_group_id_auth_scim_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."auth_scim_group"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_group_member" ADD CONSTRAINT "auth_scim_group_member_scim_user_id_auth_scim_user_id_fk" FOREIGN KEY ("scim_user_id") REFERENCES "public"."auth_scim_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_identity_tombstone" ADD CONSTRAINT "auth_scim_identity_tombstone_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_managed_connection_event" ADD CONSTRAINT "auth_scim_managed_connection_event_connection_record_id_auth_scim_managed_connection_id_fk" FOREIGN KEY ("connection_record_id") REFERENCES "public"."auth_scim_managed_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_managed_credential" ADD CONSTRAINT "auth_scim_managed_credential_connection_record_id_auth_scim_managed_connection_id_fk" FOREIGN KEY ("connection_record_id") REFERENCES "public"."auth_scim_managed_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_projection_grant" ADD CONSTRAINT "auth_scim_projection_grant_scim_user_id_auth_scim_user_id_fk" FOREIGN KEY ("scim_user_id") REFERENCES "public"."auth_scim_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_projection_grant" ADD CONSTRAINT "auth_scim_projection_grant_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_subject" ADD CONSTRAINT "auth_scim_subject_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_scim_user" ADD CONSTRAINT "auth_scim_user_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_scim_connection_binding_connection_id_idx" ON "auth_scim_connection_binding" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_connection_binding_connection_key_key" ON "auth_scim_connection_binding" USING btree ("connection_key");--> statement-breakpoint
CREATE INDEX "auth_scim_group_connection_id_idx" ON "auth_scim_group" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_group_provisioning_domain_id_idx" ON "auth_scim_group" USING btree ("provisioning_domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_group_display_name_key_key" ON "auth_scim_group" USING btree ("display_name_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_group_external_id_key_key" ON "auth_scim_group" USING btree ("external_id_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_group_order_key_key" ON "auth_scim_group" USING btree ("order_key");--> statement-breakpoint
CREATE INDEX "auth_scim_group_member_connection_id_idx" ON "auth_scim_group_member" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_group_member_group_id_idx" ON "auth_scim_group_member" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "auth_scim_group_member_scim_user_id_idx" ON "auth_scim_group_member" USING btree ("scim_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_group_member_membership_key_key" ON "auth_scim_group_member" USING btree ("membership_key");--> statement-breakpoint
CREATE INDEX "auth_scim_identity_tombstone_connection_id_idx" ON "auth_scim_identity_tombstone" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_identity_tombstone_provisioning_domain_id_idx" ON "auth_scim_identity_tombstone" USING btree ("provisioning_domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_identity_tombstone_external_id_key_key" ON "auth_scim_identity_tombstone" USING btree ("external_id_key");--> statement-breakpoint
CREATE INDEX "auth_scim_identity_tombstone_user_id_idx" ON "auth_scim_identity_tombstone" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_managed_connection_creation_request_id_key" ON "auth_scim_managed_connection" USING btree ("creation_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_managed_connection_connection_id_key" ON "auth_scim_managed_connection" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_managed_connection_provisioning_domain_id_idx" ON "auth_scim_managed_connection" USING btree ("provisioning_domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_one_active_workspace" ON "auth_scim_managed_connection" USING btree ("provisioning_domain_id") WHERE "auth_scim_managed_connection"."status" = 'active';--> statement-breakpoint
CREATE INDEX "auth_scim_managed_connection_event_connection_record_id_idx" ON "auth_scim_managed_connection_event" USING btree ("connection_record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_managed_connection_event_event_key_key" ON "auth_scim_managed_connection_event" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "auth_scim_managed_credential_connection_record_id_idx" ON "auth_scim_managed_credential" USING btree ("connection_record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_managed_credential_credential_id_key" ON "auth_scim_managed_credential" USING btree ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_managed_credential_active_slot_key_key" ON "auth_scim_managed_credential" USING btree ("active_slot_key");--> statement-breakpoint
CREATE INDEX "auth_scim_projection_grant_connection_id_idx" ON "auth_scim_projection_grant" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_projection_grant_provisioning_domain_id_idx" ON "auth_scim_projection_grant" USING btree ("provisioning_domain_id");--> statement-breakpoint
CREATE INDEX "auth_scim_projection_grant_scim_user_id_idx" ON "auth_scim_projection_grant" USING btree ("scim_user_id");--> statement-breakpoint
CREATE INDEX "auth_scim_projection_grant_user_id_idx" ON "auth_scim_projection_grant" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_projection_grant_grant_key_key" ON "auth_scim_projection_grant" USING btree ("grant_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_subject_user_id_key" ON "auth_scim_subject" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_scim_subject_profile_source_id_idx" ON "auth_scim_subject" USING btree ("profile_source_id");--> statement-breakpoint
CREATE INDEX "auth_scim_user_connection_id_idx" ON "auth_scim_user" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "auth_scim_user_provisioning_domain_id_idx" ON "auth_scim_user" USING btree ("provisioning_domain_id");--> statement-breakpoint
CREATE INDEX "auth_scim_user_user_id_idx" ON "auth_scim_user" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_user_connection_user_key_key" ON "auth_scim_user" USING btree ("connection_user_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_user_user_name_key_key" ON "auth_scim_user" USING btree ("user_name_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_user_external_id_key_key" ON "auth_scim_user" USING btree ("external_id_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_scim_user_order_key_key" ON "auth_scim_user" USING btree ("order_key");
--> statement-breakpoint
REVOKE ALL ON auth_scim_connection_binding, auth_scim_identity_tombstone, auth_scim_subject, auth_scim_user, auth_scim_projection_grant, auth_scim_group, auth_scim_group_member, auth_scim_managed_connection, auth_scim_managed_credential, auth_scim_managed_connection_event FROM PUBLIC, ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_scim_connection_binding, auth_scim_identity_tombstone, auth_scim_subject, auth_scim_user, auth_scim_projection_grant, auth_scim_group, auth_scim_group_member, auth_scim_managed_connection, auth_scim_managed_credential, auth_scim_managed_connection_event TO ocmgr_auth;
--> statement-breakpoint
-- Decommission is not offboarding. Keep memberships and SCIM resource history.
-- Invoker authority only: this function can reach auth tables, never tenant data.
CREATE FUNCTION decommission_scim_workspace(workspace uuid, actor text) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE connection auth_scim_managed_connection%ROWTYPE;
BEGIN
  FOR connection IN SELECT * FROM auth_scim_managed_connection
    WHERE provisioning_domain_id = workspace::text AND status = 'active' FOR UPDATE
  LOOP
    UPDATE auth_scim_managed_connection SET status = 'decommissioned', revision = revision + 1,
      decommission_started_at = now(), decommission_started_by = actor,
      decommissioned_at = now(), decommissioned_by = actor WHERE id = connection.id;
    UPDATE auth_scim_managed_credential SET status = 'decommissioned',
      active_slot_key = credential_id || ':inactive', decommissioned_at = now()
      WHERE connection_record_id = connection.id AND status = 'active';
    UPDATE auth_scim_connection_binding SET decommissioned_at = now(),
      decommission_status = 'complete', decommission_completed_at = now(),
      decommission_revision = decommission_revision + 1
      WHERE connection_id = connection.connection_id;
    INSERT INTO auth_scim_managed_connection_event
      (id, connection_record_id, event_key, sequence, type, actor_id, created_at)
      VALUES (gen_random_uuid()::text, connection.id, connection.id || ':' || (connection.revision + 1)::text,
        connection.revision + 1, 'connection.decommissioned', actor, now());
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION decommission_scim_on_sso_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM decommission_scim_workspace(OLD.organization_id, 'sso');
    RETURN OLD;
  END IF;
  IF NOT NEW.domain_verified THEN
    PERFORM decommission_scim_workspace(NEW.organization_id, 'sso');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER auth_sso_scim_decommission AFTER UPDATE OF domain_verified OR DELETE ON auth_sso_provider
FOR EACH ROW EXECUTE FUNCTION decommission_scim_on_sso_change();
--> statement-breakpoint
REVOKE ALL ON FUNCTION decommission_scim_workspace(uuid, text), decommission_scim_on_sso_change() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION decommission_scim_workspace(uuid, text), decommission_scim_on_sso_change() TO ocmgr_auth;
