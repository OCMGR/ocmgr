-- Expand enrichment constraints; the other schema changes shipped in earlier custom migrations.
ALTER TABLE "enrichment_cache" DROP CONSTRAINT "enrichment_cache_provider";--> statement-breakpoint
ALTER TABLE "enrichment_cache" DROP CONSTRAINT "enrichment_cache_key";--> statement-breakpoint
ALTER TABLE "enrichment_usage" DROP CONSTRAINT "enrichment_usage_provider";--> statement-breakpoint
ALTER TABLE "enrichment_cache" ADD CONSTRAINT "enrichment_cache_provider" CHECK (provider in ('pdl','apollo','mcp') or provider ~ '^mcp:[a-f0-9]{64}$');--> statement-breakpoint
ALTER TABLE "enrichment_cache" ADD CONSTRAINT "enrichment_cache_key" CHECK (key_kind in ('email','linkedin','domain') and key_hash ~ '^[a-f0-9]{64}$');--> statement-breakpoint
ALTER TABLE "enrichment_usage" ADD CONSTRAINT "enrichment_usage_provider" CHECK (provider in ('pdl','apollo','mcp'));
