CREATE INDEX "identities_member_last_seen_idx" ON "identities" USING btree ("workspace_id","member_id","last_seen");--> statement-breakpoint
CREATE INDEX "member_profiles_company_trgm_idx" ON "member_profiles" USING gin ((attrs->>'company') gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "members_active_idx" ON "members" USING btree ("workspace_id","created_at","id") WHERE status = 'active';