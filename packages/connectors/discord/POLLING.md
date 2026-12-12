# Discord polling

Automatic polling is available every 15 minutes and is disabled by default. Set connection config `enabled: true` to opt in. `enabled: false` stops automatic polling; manual ingestion remains available. A fresh manual run reads full historical coverage when polling is disabled or omitted. With `enabled: true`, manual runs use the same incremental checkpoints as scheduled polls.

To reconcile historical coverage explicitly, disable polling, then run `ocmgr ingest <connectionId> --cursor null`. Disabling polling alone does not change an in-flight cursor’s traversal mode; resume that cursor to finish its original work, or pass `--cursor null` to start a full reconciliation.

The first message walk reads available channel history. Later cycles read newest messages backward until the prior completed channel watermark. The watermark is a Discord snowflake, persisted in `pieceStore['discord:messages']` under the guild and channel ID. While a channel has unread pages, the previous watermark stays unchanged and the new high-water ID travels in its durable page cursor. Failed or inaccessible pages never advance the channel checkpoint.

Each cycle also reconciles current members and active thread metadata. Membership pagination is not incremental by user ID: an old Discord account can join a server today. Existing activity IDs deduplicate repeated join/thread facts. This does not cover archived thread history, thread message history, message edits/deletions, or changes to reactions on older messages. Guild population changes require a new connection.

The engine must load and atomically commit durable state with page effects and cursor progress; `durableState: true` declares this requirement. Native recurring-job ownership and the connection pause controls live in the shared scheduler.

Provider reference checked 2026-09-13: [Get Channel Messages](https://docs.discord.com/developers/resources/message#get-channel-messages) documents descending message order and mutually exclusive `before`/`after` parameters. The implementation uses `before` plus a completed lower watermark so an outage spanning multiple pages is recoverable.
