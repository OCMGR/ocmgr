-- The b-half of "what is waiting on a decision about this person".
--
-- `review_items_pair_key` leads on `a_identity_id`, and the pair is stored
-- `a < b` by id, so about half of every member's proposals sit on a column
-- with no index in front of it and the members page seq-scanned `review_items`
-- once per page for them. Expand-only: an index, nothing else.
CREATE INDEX "review_items_b_identity_idx" ON "review_items" USING btree ("workspace_id","b_identity_id","status");
