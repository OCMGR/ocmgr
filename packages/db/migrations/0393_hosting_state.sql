CREATE TABLE "ops"."hosting_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"status" text NOT NULL,
	"read_only_at" timestamp with time zone,
	"paused_at" timestamp with time zone,
	"manage_url" text,
	"sent_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hosting_state_singleton" CHECK ("ops"."hosting_state"."singleton" = true),
	CONSTRAINT "hosting_state_status_check" CHECK ("ops"."hosting_state"."status" in ('active', 'past_due', 'canceled')),
	CONSTRAINT "hosting_state_order_check" CHECK ("ops"."hosting_state"."paused_at" is null or ("ops"."hosting_state"."read_only_at" is not null and "ops"."hosting_state"."paused_at" >= "ops"."hosting_state"."read_only_at"))
);
--> statement-breakpoint
-- Read by every tenant transaction that asks whether writes are open. Only the owner
-- role writes it, so the code the switch stops can never turn it back on.
GRANT SELECT ON ops.hosting_state TO ocmgr_app;
