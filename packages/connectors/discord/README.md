# Discord connector

The population is one Discord server. The connector reads human members and their join times, message timestamps/channel names from accessible text and announcement channels, and active thread titles/creation times. Message activity is enabled by default for counts and last-seen; set `messages:false` to omit it. The payload contains a reaction count, not individual reaction actors. Forum (type 15) and media (type 16) channels contribute active and archived thread messages, rather than a message stream on the forum parent. Thread discovery emits `thread_created` for human-owned threads and then pages messages independently, including human replies in bot-owned threads. Only public archives are traversed. Private active threads, private archives, joined-private archives and restricted parent channels are excluded. Channels require everyone-level view and history permissions with no restrictive member or role overwrite; missing visibility metadata excludes collection. Inaccessible archives and message channels produce warnings. Voice activity and direct messages are not read. Bot accounts are excluded, including thread owners checked through the user API. Active threads are emitted in bounded pages using their stable IDs. Profiles contribute usernames, display names and avatars; bots cannot read linked accounts or email, so no GitHub cross-reference is invented.

Owners can change **Read message activity** and **Sync automatically every 15 minutes**
in the saved connection’s **Settings → Collection**. **Save and verify** preserves
the server and bot token, then checks access. Recurring sync is off by default;
**Run now** imports on demand. Members and public thread metadata are still read
when message activity is off, limited to active public threads. A saved message
import stops reading messages on its next page when this option is switched off.
Edits and deletions are not a change feed.
The same settings are available through
`ocmgr connection update <id> --config '{"messages":true,"enabled":true}' --json`,
`PATCH /v1/connections/{id}` with that object under `config`, and the
`update_connection` MCP tool.

For the instance bot, run `ocmgr connection create --kind discord --json`, then
`ocmgr connection connect <id> --json`. Open the link as someone who can manage
the server, select it and approve **View Channels** and **Read Message History**.
Then run `ocmgr connection verify <id> --json`. There is no customer app
registration, token or server ID to enter. The callback pins the server Discord
confirmed and stores a grant bound to the connection and server. The connector
checks it before reading from Discord. On hosted cells, control holds the bot
token and checks the server claim on each read. A broker refusal stops the
read and preserves the claim. The token never enters workspace storage.
A removed bot means `needs_reauth`. Connect adds it again. To release a server
claim, remove the bot in Discord and verify the existing connection. There is no connection-delete operation.

Self-hosted operators create an application, enable **Public Bot** and **Server Members
Intent**, and register `${OCMGR_PUBLIC_URL}/connect/discord/callback`. Set all of
`OCMGR_DISCORD_APP_ID`, `OCMGR_DISCORD_APP_CLIENT_SECRET` and
`OCMGR_DISCORD_APP_BOT_TOKEN`, with `OCMGR_AUTH_SECRET` at least 32 characters.
**Message Content Intent stays off**; returned message content is discarded.
An unverified bot cannot join more than 100 servers; scaling requires Discord
verification and approval of the privileged intent. The global budget is 50
requests/second: instance connections share a process-wide pacing budget, and
global 429 responses delay requests by `retry_after`. See the
[operator and customer setup guide](https://ocmgr.com/docs/sources/coverage#discord).

For a customer-owned bot, create a bot in the [Developer Portal](https://discord.com/developers/applications), enable **Server Members Intent**, and install it with View Channels and Read Message History. **Message Content Intent is not required or requested**; content that the API nevertheless returns is discarded. Verification checks member-list access. Inaccessible channels produce an explicit warning and the run continues; other errors stop the run. Member `after` and message `before` cursors survive page boundaries, and retry/reset headers are honoured. See the [official guild API](https://docs.discord.com/developers/resources/guild).

Configuration: `{"guildId":"123456789012345678"}`. For customer bots, optional `baseUrl` overrides the vendor endpoint for integration testing, and is refused unless it is https on the vendor's own hosts or a loopback address — every request to it carries the credential; `pageSize` controls bounded output pages. Credentials are supplied by the connector context, with `DISCORD_BOT_TOKEN` available as the CLI environment fallback. Run `ocmgr connection setup discord --json` for human steps and verification.

```sh
pnpm --filter @ocmgr/connector-discord test
pnpm --filter @ocmgr/connector-discord typecheck
```
