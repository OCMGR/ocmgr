# Stack Overflow polling

Automatic polling is available every 15 minutes and is disabled by default. Set connection config `enabled: true` to opt in. `enabled: false` stops automatic polling; manual ingestion remains available. A fresh manual run reads full historical coverage when polling is disabled or omitted. With `enabled: true`, manual runs use the same incremental checkpoints as scheduled polls.

To reconcile historical coverage explicitly, disable polling, then run `ocmgr ingest <connectionId> --cursor null`. Disabling polling alone does not change an in-flight cursor’s traversal mode; resume that cursor to finish its original work, or pass `--cursor null` to start a full reconciliation.

The initial walk keeps the existing creation-date history filter. Later cycles select questions using `sort=activity`, descending order and `min=<last completed cycle start minus five minutes>`. This catches new answers on old questions; filtering only question creation dates would lose them. Every selected question's answer pages are read without a creation cutoff. The existing activity IDs deduplicate old questions and answers.

The lower bound in `pieceStore['stackoverflow:activity']` advances only when all tags and child answer pages finish. A failed page keeps the previous bound, and a restart uses the original cycle start carried in the durable cursor. Changing the configured tag population/order, page size, API base URL or bootstrap `fromdate` starts a fresh walk; changing them while a cursor is in progress requires explicitly restarting that cursor. The five-minute overlap is OCMGR's allowance for concurrent changes and indexing delay, not a provider SLA.

Daily comment sweeps traverse questions created within the configured history. After each sweep the next enabled poll checks question activity across all tags from the previous activity checkpoint, including answers on older questions. This poll takes its turn even when the sweep ran longer than a day. Older checkpoints that recorded comment sweeps with a nonzero history start recover once by checking question activity back to that date.

Activity polling is not a complete change log. Old post edits, vote changes, answer acceptance changes and deletion transitions are not reconstructed as new activities. Only profiles of returned post authors are refreshed. The API's mutable page-number results and visibility changes can still require an explicit historical reconciliation; there is no transactionally consistent provider snapshot or deletion feed. API backoff and quota failures retain the checkpoint and use the existing retry/defer behavior.

The engine must load and atomically commit durable state with page effects and cursor progress; `durableState: true` declares this requirement. Native recurring-job ownership and pause controls live in the shared scheduler.

Provider reference checked 2026-09-13: [Questions API](https://api.stackexchange.com/docs/questions) documents `activity` as sorting by `last_activity_date` and `min`/`max` as constraints on that selected sort; `fromdate` is a creation-date constraint, so it is intentionally absent from subsequent activity queries.
