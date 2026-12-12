-- Refresh tenant selectivity after smaller imports on shared tables.
-- Existing deployments keep their rows and indexes; ANALYZE remains asynchronous.
ALTER TABLE public.members SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.identities SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.identity_keys SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.identity_key_counts SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.review_items SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.activity_events SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.observations SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
--> statement-breakpoint
ALTER TABLE public.links SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
