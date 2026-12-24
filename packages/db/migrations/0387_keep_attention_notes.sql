-- Erasing a member leaves teammates' Needs attention notes in place (owner
-- decision, 2026-12-24), so what 0385 added goes. The notes on an item linked
-- to the member's own workflow history still go with that history (0375).
-- The runner no longer applies 0385 or 0386 (MIGRATION_PRECONDITIONS), so only
-- an install that ran v0.3.6 has these to remove.
-- ocmgr:contract-after v0.3.6 its code never read these columns as the redactor; only the trigger dropped here did
DROP TRIGGER IF EXISTS erase_attention_notes ON public.audit_events;
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.erase_attention_notes();
--> statement-breakpoint
REVOKE SELECT (workspace_id, comment) ON attention_activity FROM ocmgr_redactor;
