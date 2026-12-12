-- Extend 0043's INSERT boundary as well as 0036's UPDATE boundary.
-- Drizzle names defaulted columns on INSERT, so a restrictive row policy is
-- necessary; column INSERT grants would also refuse ordinary settings writes.
ALTER POLICY billing_is_not_the_app_s ON workspace_settings WITH CHECK (
  plan_status = 'none'
  AND plan_ends_at IS NULL
  AND polar_customer_id IS NULL
  AND polar_subscription_id IS NULL
  AND plan_synced_at IS NULL
  AND plan_tier = 'none'
  AND plan_included_events IS NULL
);
