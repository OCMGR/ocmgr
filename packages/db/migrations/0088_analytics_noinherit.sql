-- Match the other restricted roles, including on already-migrated installations.
ALTER ROLE ocmgr_analyst NOINHERIT;
--> statement-breakpoint
ALTER ROLE ocmgr_analytics NOINHERIT;
