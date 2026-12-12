# Connect sources through MCP

Use `list_connectors` to find a connector kind. Use `explore` with `return await ocmgr.help("describe_connector")`, then call `describe_connector` with the kind to see its inputs and provider steps. Secret inputs belong in `credentials`; other setup inputs belong in `config` on `create_connection` or `update_connection`. Never paste credentials into notes or conversation text.

Call `verify_connection` after supplying the settings. `get_setup_status` shows missing inputs and the latest verification and import outcomes. For connectors that support history, inspect `run_backfill` before starting an import and `list_connection_runs` to follow progress.

For a generic push source, create a `generic` connection with `credentials.secret` of at least 32 random characters. Verify it, then use `prepare_connection_webhook` to obtain the URL for the vendor. The vendor signs deliveries with the same secret. Alternatively, `push_source_data` accepts data directly through your authenticated MCP connection. Standard activity payloads can include `threadId` to associate roots and replies, plus a short `title`, never message text.

Hosted CSV member imports use a CSV connection with `config.browserUpload: true` and `import_csv_batch`. Inspect its schema before sending rows. Slack member analytics is a separate presence import: a member CSV source cannot import those analytics. The Slack analytics tool requires a file staged by the instance operator; this hosted connection has no Slack analytics upload tool.

Published guide: https://ocmgr.com/docs/sources/connect.
