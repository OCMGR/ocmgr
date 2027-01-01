# Stack Overflow connector

The population is the union of the selected tags: the connector pages each tag independently, reading questions, all answer pages and their comment pages for each question batch. Directed comments use the API’s explicit `reply_to_user`; comments without it do not create a person-to-person edge. People appear through their activity; there is no separate community roster. Public profiles contribute names, avatars, profile URLs and website links; a display name is never treated as a handle. Known GitHub/Twitter profile URLs produce the existing matcher cross-references. No email or question/answer body is stored.

Comments are on by default (`comments:false` disables them). Each comment
batch checkpoints independently before the post walk advances. Polls revisit
changed questions every 15 minutes and, with comments enabled, the full selected
tag history at least once per daily cycle: comments alone do not reliably update
question activity. The daily sweep reads only comments since its previous start,
with a five-minute overlap, while source IDs deduplicate replayed posts. This
uses more quota than answer-only polling. Completing a large sweep can take
longer than a day when the provider defers requests.

If a question loses a selected tag between pages, the connector rechecks the
remaining answers or comments from the start of that batch. Source IDs keep
replayed items from counting twice. Pausing comments during a sweep leaves its
previous coverage date in place until a complete sweep finishes.

With a history start date, recurring comment sweeps select questions by their
last activity since that date. This lets the connector find later comments on
recent answers to older questions. It can use extra API requests for those
threads. The sweep uses older questions as parents and keeps the configured
start date for imported posts and comments. It does not check answers posted
before the start date for new comments. The sweep reads the least recently
active questions first, so new activity during a long sweep cannot hide a
question from it.

When comments are first enabled, the next comment sweep starts at the
configured history date. Sources upgraded from a checkpoint that tracked
only posts or recorded `commentsSweptAt` also make one full comment sweep.

In the connection’s **Settings → Collection**, owners can change **Include
question and answer comments** and **Sync automatically every 15 minutes**.
Automatic sync is off unless enabled. **Save and verify** stores only these
options and checks API access; it preserves the selected tags and credentials.
Use **Run now** to check for updates immediately. The same options are available
through `ocmgr connection update <id> --config '{"comments":true,"enabled":true}' --json`,
`PATCH /v1/connections/{id}` with that object under `config`, or the
`update_connection` MCP tool. With no application key, keep the selected tag
history small enough for the lower public quota; deferrals can delay both polls
and comment sweeps.

An optional [Stack Apps application key](https://stackapps.com/apps/oauth/register) raises the daily quota. No user access token is needed. Verification reports `quota_remaining` and `keyed`. Every response backoff is honoured before the next request, including across page boundaries. Exhausted quota stops the run with a retry hint. The initial import orders questions by creation time, with `fromdate` persisted in the cursor. Each page contains at most `pageSize` posts and one bounded profile lookup. See the [official API documentation](https://api.stackexchange.com/docs/questions).

Configuration: `{"tags":["typescript"]}`. Optional `baseUrl` overrides the vendor endpoint for integration testing, and is refused unless it is https on the vendor's own hosts or a loopback address — every request to it carries the credential; `pageSize` controls bounded output pages. Credentials are supplied by the connector context, with `STACKEXCHANGE_KEY` available as the CLI environment fallback. Run `ocmgr connection setup stackoverflow --json` for human steps and verification.

```sh
pnpm --filter @ocmgr/connector-stackoverflow test
pnpm --filter @ocmgr/connector-stackoverflow typecheck
```
