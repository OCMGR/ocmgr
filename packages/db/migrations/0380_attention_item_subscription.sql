-- Record on each workflow and gateway_call attention item the MCP subscription
-- it reports on. Private visibility used to follow issue_occurrences to the
-- workflow dispatch, which expires after 14 days while the item stays open.
ALTER TABLE "attention_items" ADD COLUMN "subscription_id" text;--> statement-breakpoint
-- Old binaries also insert the occurrence before updating the item. Capture
-- the binding here so writes during a rolling upgrade or rollback survive
-- dispatch expiry. A run or definition (also in the gateway hash) fixes one
-- destination. An automatic reopen inserts the next episode before advancing i.
CREATE FUNCTION public.bind_attention_subscription() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE attention_items i SET subscription_id = d.destination_id
  FROM workflow_dispatches d
  WHERE i.workspace_id = NEW.workspace_id AND i.id = NEW.item_id
    AND i.source IN ('workflow', 'gateway_call') AND i.principal <> 'workspace'
    AND (i.subscription_id IS NULL OR NEW.episode > i.episode)
    AND d.workspace_id = NEW.workspace_id AND d.id = NEW.dispatch_id
    AND starts_with(d.destination_id, 'sub_');
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER bind_attention_subscription AFTER INSERT ON issue_occurrences
FOR EACH ROW WHEN (NEW.dispatch_id IS NOT NULL)
EXECUTE FUNCTION public.bind_attention_subscription();
