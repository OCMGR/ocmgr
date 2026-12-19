ALTER TABLE "community_actions" ADD COLUMN "source_subscription_id" text;
--> statement-breakpoint
-- Keep the original subscription reference for live access checks after the short-lived run expires.
-- Unrecoverable bindings stay owner-only. Never broaden a private action to workspace scope.
UPDATE community_actions a SET source_subscription_id=d.destination_id
FROM workflow_runs r JOIN workflow_dispatches d ON d.workspace_id=r.workspace_id AND d.id=r.dispatch_id
WHERE r.id=a.run_id AND r.workspace_id=a.workspace_id;
--> statement-breakpoint
REVOKE SELECT(id,created_at), DELETE ON community_actions FROM ocmgr_sweeper;
--> statement-breakpoint
DROP POLICY community_actions_old ON community_actions;
--> statement-breakpoint
DROP POLICY community_actions_expired ON community_actions;
--> statement-breakpoint
DROP POLICY community_actions_expiry ON community_actions;
--> statement-breakpoint
DROP INDEX community_actions_prune_idx;
--> statement-breakpoint
REVOKE SELECT(id,created_at), DELETE ON community_action_evidence FROM ocmgr_sweeper;
--> statement-breakpoint
DROP POLICY community_action_evidence_old ON community_action_evidence;
--> statement-breakpoint
DROP POLICY community_action_evidence_expired ON community_action_evidence;
--> statement-breakpoint
DROP POLICY community_action_evidence_expiry ON community_action_evidence;
--> statement-breakpoint
DROP INDEX community_action_evidence_prune_idx;
--> statement-breakpoint
REVOKE SELECT(id,created_at), DELETE ON community_action_subjects FROM ocmgr_sweeper;
--> statement-breakpoint
DROP POLICY community_action_subjects_old ON community_action_subjects;
--> statement-breakpoint
DROP POLICY community_action_subjects_expired ON community_action_subjects;
--> statement-breakpoint
DROP POLICY community_action_subjects_expiry ON community_action_subjects;
--> statement-breakpoint
DROP INDEX community_action_subjects_prune_idx;
