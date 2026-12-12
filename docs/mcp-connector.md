# Connecting an agent to OCMGR

Your community's graph, in Claude, ChatGPT, Cursor or Claude Code. Two clicks in
Claude.ai, one line in a terminal, and no credential to copy anywhere.

This is the hosted route (ADR 0009). If you would rather run the server on your
own machine against the database directly, that is `ocmgr mcp` over stdio
and it is at the bottom of this page.

---

The tool list is compact by default: `explore`, eleven essential reads for member
lookup, event context/subscriptions, setup/status, chart metrics, saved charts and your other workspaces, `submit_feedback`, plus permitted writes and
admin tools. Hosted read access lists 13 tools; read+write lists 65; admin with
read+write lists 167. The server names unlisted reads in its instructions; use
explore's `ocmgr.search(query)` and `ocmgr.help(name)` to discover inputs and
outputs. Known reads still work as direct calls, including operational reads
outside explore's unchanged allowlist. Datum writes remain individual tools; `act` adds scripted gateway calls for write-scoped callers.

Compact and act listings omit output schemas. Get them through explore's
`ocmgr.help(name)` or full mode. The server still validates outputs; results
include both `structuredContent` and a JSON text block.

For multi-vendor workflow connections, we recommend `?tools=act` on the hosted
URL, or `OCMGR_MCP_TOOLS=act` for stdio. This lists `explore`, the eleven essential
reads, `submit_feedback`, and `act` with write access: 13 tools for read, 14 for read+write or admin.
Stdio also hides `act` unless `OCMGR_MCP_WRITE=1`. Use explore for reads.
Use act for vendor calls through gateway servers, with `bindings`, `dry_run`
and `plan_hash`. Use a normal connection, REST or the CLI for administration.
Unlisted permitted tools still work when called by name.

Append `?tools=full` to the hosted URL for the full scope-allowed list, or set
`OCMGR_MCP_TOOLS=full` for local stdio. Values other than full or act are refused on
connection. Full hosted lists contain 92/143/245 tools for read/read+write/admin.
Scopes still withhold forbidden tools, and direct calls retain permission
refusals, never tool-not-found merely because a schema is unlisted. Hosted
API-key creation is unavailable at every scope; use Settings or the terminal.
Reconnect after access changes to refresh instructions; each list uses live access.

Hosted requests default to a 1 MiB body limit. Tool arguments also have a
10,000-element limit, counting array entries and object keys across the whole
argument tree before schema validation. Oversized arguments return a tool error;
split bulk inputs into smaller calls. Local stdio has no added element limit.

## In Claude.ai

1. Open **Settings → Connectors → Add custom connector** in Claude. Name it
   **Datum**.
2. Paste your workspace's MCP URL. It is on the Datum **Settings → Access → Agents &
   connectors** section. Choose **Connect an agent → Copy URL**. It looks like:

   ```
   https://ocmgr.example.com/mcp/6f4a1c2e-...-9b3d
   ```

3. Claude sends you to Datum to sign in — magic link, or GitHub or Slack if
   your instance offers them — and then shows you a page asking whether to allow
   it. **Read that page**; the next section is what it says and why.
4. Allow, and you are back in Claude with the tools available.

In **Claude Code** it is one line, and the same page appears in your browser:

```sh
claude mcp add --transport http datum https://ocmgr.example.com/mcp/<workspace-id>
```

Then `/mcp` to confirm. **Cursor** and **ChatGPT** take the same URL in their own
connector settings.

Nothing above involves a token, a key or a password you have to keep. That is
the point of it.

---

## What you are agreeing to

The page names four things, and each is there because it changes what you should
click.

**Which client, and where the code goes.** The heading is the *domain*, not the
name the client chose for itself. A client identified by a Client ID Metadata
Document had to serve a document at its own https address, so `claude.ai` on
that page means the people who control `claude.ai`. A client that registered
itself typed its own name into a form — it could type "Claude" and
`https://claude.ai` and nothing would have checked either — and the page marks
it **Unproved** in those words.

Under that, the hostname the authorization code will be sent to. That is the one
fact an impersonating client cannot borrow, so it is worth a second's reading.
A loopback address means a program on your own computer, and the page says so:
nothing can tell one local program from another, so it is only safe if you know
which one you just started. **If you did not start this, do not allow it.**

**Which workspace.** By name, not by id. Every workspace has its own MCP URL, so
connecting an agent to one says nothing about the others; you connect it again,
separately, for a second community.

**What it will be able to do.** The scopes it will *actually* be granted, which
is what it asked for narrowed to your role:

| Scope | What an agent can do |
|---|---|
| `read` | Search members, read activity, organisations, tags, segments and the review queue. Email addresses only when it asks for them by name; the review queue always masks them; message text is never available because it is never stored. |
| `write` | Decide review items, merge and unmerge, add tags, segments, custom fields and identity fragments. Nothing is deleted — every change is reversible and recorded. |
| `admin` | The above, plus undoing a merge somebody *pinned*, and changing the workspace settings that decide who counts as the community. |

A **member** of a workspace can grant `read` and `write`. An **owner** can also
grant `admin` — but not by pressing Allow. It is a separate checkbox, off unless
you turn it on, because it is the only thing on that page that can undo a merge
somebody pinned on purpose or change what "the community" means. Ticking it is
recorded in the workspace's audit trail under your name.

A client that asks for more than your role allows is granted the part you can
give and told about it on the page — it is not refused, and it is not given the
rest. A role change lands immediately: an owner who becomes a member loses
`admin` on the connector's very next request, without waiting for the token to
expire.

**Whose name it acts in.** Yours. A review decision an agent makes carries your
name in the history, months later, the same as if you had clicked it. That is
the reason this is OAuth and not a shared key: a key answers "the API did it",
and this answers "Ada's Claude did it".

---

## Disconnecting

**Settings → Access → Agents & connectors** lists everything connected to the workspace:
the client, whose account it acts as, what it can do, when it was allowed and
when its access was last renewed. **Disconnect** stops it at once — the token it
is holding is checked against that list on every request, so there is no window
where it still works.

Connecting the same client again creates a new grant. Tokens and pending
authorization codes from the disconnected grant stay invalid.

When upgrading from a version that accepted approvals directly at the raw
provider endpoint, review pre-upgrade grants before promoting or readmitting a
user. Disconnect grants whose scopes or original approval cannot be confirmed,
then reconnect through the consent page. Direct approvals could store scopes
above the user's role without writing an approval audit event.


After upgrading to the grant-identity security fix (2026-10-14), reconnect
existing OAuth agents once. Older access tokens, refresh tokens and pending
codes lack the grant identity and are refused. Remove and add the connector
again in your agent, then sign in and approve access. API keys and browser
sessions continue to work.

A member sees their own connections. An owner sees the workspace's, and can
disconnect any of them, because "somebody left and their laptop still has Claude
connected" is an owner's problem and they cannot solve it from somebody else's
screen.

---

## If it does not work

Run `ocmgr doctor` on the instance and read the **`agent_auth`** check. It
asks the four questions that fail silently, in order:

1. **Is `OCMGR_PUBLIC_URL` https?** An OAuth authorization server has to be
   (loopback excepted, for local development), and a bearer token on plain http
   is a bearer token anybody on the path has. `docker compose --profile tls up
   -d` runs Caddy; if something else terminates TLS, set the variable to the
   https URL a browser uses.
2. **Does `/.well-known/oauth-authorization-server` answer at the root of it?**
   That is where a client looks. A proxy rule or a CDN filtering `/.well-known`
   is the usual reason it does not.
3. **Does the `issuer` in that document match the URL it came from?** A trailing
   slash, a stray port or http against https makes a client stop at the first
   step, correctly (RFC 8414 §3.3).
4. **Does `jwks_uri` answer with a key?** Access tokens are verified against
   that key set. Its absence looks like "the token is invalid" at the MCP
   endpoint while the authorization server itself is perfectly healthy.

Other things worth knowing:

- **"That account is not a member of this workspace."** The address you signed
  in with is not in the workspace whose URL was pasted. Ask an owner to invite
  it from Settings → Members. Signing in again will not help.
- **"This client did not say which workspace it wants to reach."** The client is
  older than the MCP 2026-07-28 rule that a client names the resource it wants,
  or the URL pasted into it was the bare host rather than the `/mcp/<id>` one.
  Copy the URL from Settings → Access → Agents & connectors.
- **"That authorisation has been withdrawn."** Somebody pressed Disconnect.
  Connect it again.

---

## Without a browser

Two other ways in, and both are supported rather than tolerated.

**An API key** works at exactly the same URL, which is what makes a script or an
agent framework able to use the hosted endpoint with no OAuth flow at all:

```sh
ocmgr apikey create --scopes read,write --name "my pipeline" --json
curl -s -X POST https://ocmgr.example.com/mcp/<workspace-id> \
  -H "authorization: Bearer ocmgr_live_…" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

The writes are then attributed to the key rather than to a person — which is the
honest answer when no person was there, and the reason to prefer OAuth when one
was.

**`ocmgr mcp`** runs the server locally over stdio, against the database
directly. It needs `DATABASE_URL`, `OCMGR_WORKSPACE`, and
`OCMGR_MCP_WRITE=1` if the agent should be able to write.

The binary is not on npm yet — `@ocmgr/cli` is built from this repository —
so the `command` is the built entry point, as an absolute path, and the config
below is what to paste:

```json
{
  "mcpServers": {
    "datum": {
      "command": "node",
      "args": ["/absolute/path/to/ocmgr/packages/cli/dist/bin.js", "mcp"],
      "env": {
        "DATABASE_URL": "postgres://user:pass@host:5432/ocmgr",
        "OCMGR_WORKSPACE": "<workspace id>",
        "OCMGR_MCP_WRITE": "1"
      }
    }
  }
}
```

Build it first with `pnpm -r --filter '@ocmgr/cli...' build`. If you are
running the Docker image instead, `ocmgr` is its entry point and the
`command` is your `docker compose exec` invocation.

It is the right choice when the agent runs where the database is and there is no
public URL at all. It is the wrong choice for a laptop, because it needs the
database credentials to be on that laptop.

---

## For somebody implementing a client

The endpoint is an OAuth 2.1 protected resource and follows the MCP
authorization specification of 2026-07-28. Everything is discoverable from the
URL:

- `POST /mcp/{workspace}` with no token answers **401** with
  `WWW-Authenticate: Bearer resource_metadata="…", scope="read write"`.
  It names `write` as well as `read` because some clients, Claude.ai among
  them, request exactly the challenged scopes and do not step up after an
  `insufficient_scope` 403. Gateway URLs answer the same way. `admin` is never
  challenged; an owner grants it with its own checkbox.
- That points at **RFC 9728** protected-resource metadata:
  `/.well-known/oauth-protected-resource/mcp/{workspace}`, whose `resource` is
  the canonical identifier and whose `authorization_servers[0]` is the issuer.
- The issuer serves **RFC 8414** metadata at
  `/.well-known/oauth-authorization-server`.
- **PKCE** with `S256` is required of every client. **Resource indicators**
  (RFC 8707) are required in practice: a token with no `aud` is a token this
  endpoint will not accept, because `aud` is what names the workspace.
- **CIMD** is advertised (`client_id_metadata_document_supported: true`) and is
  the preferred way to be identified. **Dynamic client registration** (RFC 7591)
  is enabled at `/auth/oauth2/register` for older clients — unauthenticated,
  rate-limited at thirty a minute *for the instance*, and swept of
  registrations that never reach consent.
- `scopes_supported` in the protected-resource metadata is `read write`, the
  minimum the spec asks for. `admin` exists and is not advertised: ask for it by
  name, and an owner decides with a checkbox. A write tool called with a `read`
  token answers `403` with `scope="write"`, which is the step-up to follow.
- The body limit is 1 MiB. Send one JSON-RPC message per HTTP request: arrays,
  including empty and single-item batches, return `400` before any message
  runs. This prevents a single rate-limit charge from triggering many concurrent
  tool calls or buffering many copies of the tool catalogue.
- `iss` comes back on the authorization response (RFC 9207).
- Refresh tokens rotate. A retried refresh inside a 30-second window returns the
  same response rather than tripping replay detection.
- **DPoP** is supported: ask for a sender-constrained token and the proof is
  checked, with anti-replay shared across processes.

The transport is streamable HTTP, stateless: `POST` only, one JSON-RPC request
and one JSON response, no session id, no `GET` stream (405) and no `DELETE`
(405). Send `initialize` if you like — each request is served by a fresh server,
so nothing depends on it.

`docs/mcp-smoke.md` has an `@modelcontextprotocol/inspector --cli` line for the
hosted transport, and the manual checklist for each client.

---

## Behind your own MCP gateway

Some companies send all agent traffic through their own MCP gateway. Datum works
behind a gateway that signs each person in to Datum with OAuth. The gateway then
holds a token for each person, and Datum credits each write to that person.
ADR 0056 covers the other kinds of
gateway.

### Cloudflare MCP server portals

Do these steps in the Cloudflare dashboard as a Zero Trust admin. You also need
an owner or member account in the Datum workspace.

1. Go to **Zero Trust** > **Access controls** > **MCP Portals** > **MCP servers**.
2. Select **Add MCP server**.
3. Enter a name and an ID. Cloudflare adds the ID to the start of every tool name.
4. In **HTTP URL**, enter the workspace's MCP URL, for example
   `https://app.ocmgr.com/mcp/<workspace>`.
5. Under **OAuth credentials**, keep **Automatic (recommended)**. Cloudflare then
   registers itself with Datum.
6. Add an Access policy for the people who can use the server, then save.
7. Select **Authenticate server**. Sign in to Datum and approve the consent page.
   Leave **admin** clear unless the portal must run admin tools.
8. Make sure that the server status is **Ready** and that the tools are listed.
9. Go to **Server portals** and select **Add server portal**.
10. Enter a name and a custom domain, add the Datum server and assign the same
    policy.

Then connect each agent to the portal, not to Datum:

1. In Claude.ai, add a custom connector with the URL
   `https://<portal domain>/mcp`.
2. Select **Connect** and sign in to Cloudflare Access.
3. On the portal page, select **Authorize** beside the Datum server. Sign in to
   Datum and approve the consent page.
4. Select **Continue**.

To make sure that it works, run a write from the agent. Then open
**Settings** > **Access** > **Agents & connectors** in Datum. The list shows
**Cloudflare MCP Portal** with your name on it.

Things to know:

- Every tool name starts with the server ID, for example
  `datum-lumen-test_search_members`. Datum's tool names do not change.
- Datum sees the portal as the client. It cannot see which agent is behind the
  portal. The event actor names the person and the portal's client ID.
- Datum registers two clients called **Cloudflare MCP Portal**: one for step 7 and
  one for each person's sign-in through the portal. Disconnect both to remove the
  portal's access.
- The portal's own authorization server accepts only `authorization_code` and
  `refresh_token`. Claude's enterprise-managed authorization (ID-JAG) does not
  pass through the portal, and the portal does not need it.
- The server's **Logs** tab shows each tool call: the time, the status, the
  person, the tool name and the duration. It does not show arguments or results.
  Datum's own events also record each write, with the person and the client
  (`ocmgr events show <eventId> --json`). History shows the portal beside the
  person, for example "You, via Cloudflare MCP Portal, added a note", and
  `list_audit` returns the client as `actor.clientId` and `actor.clientName`.
- A session that signs in with a Cloudflare Access service token sees no Datum
  tools. The portal lists only its own `portal_*` tools, and it refuses a call to
  a Datum tool as not found. It does not use the token from step 7. An unattended
  agent needs a person's sign-in or a Datum API key, and every call made with the
  key is credited to the key.
- If **Continue** shows "Something went wrong" after a long pause, start again
  from **Connect** in the agent.

## What has actually been driven, and when

A client's connector UI is somebody else's product and changes without telling
us, so this page says which of the routes above have been run end to end rather
than leaving a reader to find out.

**Verified on 2026-09-09**, against a `ocmgr serve` on loopback:

- The **discovery chain by hand**, exactly as the spec describes it: bare `POST`
  → `401` with `resource_metadata` → RFC 9728 document → RFC 8414 document →
  `POST /auth/oauth2/register` → `authorize` with PKCE `S256` → consent page →
  code → token → `initialize`, `tools/list` (compact by default), `tools/call`. The token
  came back bound to the workspace in `aud` and carrying `read write` — no
  `admin`, because the checkbox was not ticked.
- **`@modelcontextprotocol/inspector` 2.5.0** in `--cli` mode over
  `--transport http`, with an API key.
- **`claude mcp add --transport http`** (Claude Code 2.1.265). `claude mcp list`
  reports `ocmgr: <url> (HTTP) - ! Needs authentication`, which is the
  401 being discovered correctly; the browser half is finished from `/mcp`.
- **`GET`** and **`DELETE`** answering `405`. Both the MCP TypeScript SDK's
  client and the inspector treat that as "this server opens no stream" and
  carry on, which is why 405 is the right answer rather than a stub stream.
- **Disconnect**, from Settings → Access → Agents & connectors: the next request on a
  token that had not expired answered `401 that authorisation has been
  withdrawn; connect the agent again`.

**Verified on 2026-12-02**, against Fly Test: Claude.ai through a Cloudflare MCP
server portal, as in "Behind your own MCP gateway" above. A read and a
`tag_member` write went through the portal. The `member.tagged` event's actor was
the person who signed in, with the portal's OAuth client ID.

**Not verified**, because each needs an account and a public https instance:
**Claude.ai**'s Add custom connector, **ChatGPT**, and **Cursor**. The protocol
they speak is the one driven by hand above, and the inspector is the reference
implementation of it — but the wording of their own dialogs is theirs, and this
page does not claim to have seen it.

One thing worth knowing if you are testing a local client against DCR: a client
whose redirect is a loopback address has to declare `"application_type":
"native"` in its registration. That is OIDC's rule, not ours — an omitted
`application_type` defaults to `web`, which may not use a loopback redirect —
and every real MCP client already sends it (SEP-837). A client that does not
gets `invalid_redirect_uri` with a message about non-loopback hosts, which reads
as the opposite of the problem.

## MCP event triggers

The hosted MCP endpoint also supports principal-owned agent subscriptions.
See [MCP Events](mcp-events.md) for setup, every trigger, filters, lifecycle checks
and the remaining delivery limitations.

### Delivery order and batching

ChatGPT receives callbacks in its cloud and runs the subscriber's instructions
in the subscribed Work chat; the person's computer need not stay on. It can
batch separately delivered events into one run. Events can arrive out of order
and retries can duplicate them. Each envelope is self-contained: `eventId`,
`name`, occurrence `timestamp` (UTC), workspace and subject IDs, an OCMGR link,
and a safe replay watermark. Use IDs with `get_event_context` and current-record
read tools before acting; the event snapshot is not a promise of current state.
Deduplicate by eventId and make downstream changes idempotent. Never depend on
a preceding event having arrived. `skip_self` is on by default to suppress
changes caused directly by the subscribing principal; cross-provider actions
that re-enter through a source still need an idempotent action design.

## Gateway servers

Connect a vendor through Datum when an agent needs to act on a member without
reading their address or name. Configure your workspace and `OCMGR_PUBLIC_URL`,
then register the vendor's HTTPS MCP URL (replace the example with its real URL):

```sh
ocmgr gateway create --slug vendor --display-name Vendor \
  --url https://vendor.example/mcp --auth-mode cimd --json
ocmgr gateway list --json
ocmgr gateway connect <server-id> --json
```

Open the returned `human_url` in your signed-in workspace admin browser and
complete the vendor's OAuth consent. For a vendor using a registered OAuth app,
use `--auth-mode oauth2 --credentials '{"clientId":"<client-id>","clientSecret":"<client-secret>"}'`
instead; credentials are encrypted and never returned. Use `--auth-mode none`
only for a server that needs no authorization. Verify `connected: true`:

```sh
ocmgr gateway show <server-id> --json
ocmgr gateway policy <server-id> \
  --policy '{"fields":["email"],"tools":["create_redeem_link","list_recipients"]}' --json
ocmgr gateway preview <server-id> --tool create_redeem_link \
  --arguments '{"email":"{{datum:<member-id>.email}}","pack":"hoodie"}' --json
```

Replace `<member-id>` with an actual member UUID. Preview returns allowed/available
booleans and `would_call`, never values; a new server permits no fields until policy
is set. Preview and configuration require admin access.

For a single-vendor connector, copy `gateway_url` from `gateway show` into Claude.ai,
ChatGPT or Cursor's connector settings **instead of the vendor's own MCP URL**.
For multi-vendor workflows, use [act through Datum's own endpoint](#multi-vendor-workflows-with-act). It has this shape:

```text
https://ocmgr.example.com/mcp/<workspace-id>/gateway/vendor~<registration-id>
```

Use the exact URL from Settings, including the numeric suffix when present.
After replacing the upstream target, credentials or authorization, copy the new
URL and reconnect. Automatic token refresh preserves the URL.
Existing OAuth connectors using the earlier slug-only URL need to reconnect once.
Copy the current URL with `ocmgr gateway show <server-id> --json`. Workspace API
keys can still use the slug-only URL.

Authorize this URL separately: a token for the workspace MCP endpoint does not
work at the gateway. Read scope lists live vendor schemas; write scope is required
for every vendor call. Tools keep their names and explain that arguments accept
references. For example, `create_redeem_link` can receive the whole string
`{{datum:<member-id>.email}}`; Datum injects the selected address only toward the
vendor. Embedded references such as `Send to {{datum:<member-id>.email}}` require `embed: true` in policy.
Only permitted fields and tools resolve, within the policy's member-count limit.
Each call also permits at most 1,000 reference occurrences, counting repeats, and
1 MiB of expanded JSON arguments. These fixed limits return `USAGE`; reduce the
batch or surrounding text before retrying. Repeated references reuse one resolved
value, but every occurrence counts toward the byte budget.

Every call that resolves references records member ids, field names, server/tool,
actor and time before forwarding, never values. Inspect it with:

```sh
ocmgr gateway resolutions --server <server-id> --limit 50 --json
```

Echoed values become their references again. Other known email addresses become
member references through a graph lookup; unknown email/phone strings become encrypted, 24-hour same-server ephemeral references.
Binary blocks are withheld. Unknown names and vendor transformations of values
remain limits: this is pseudonymisation, not anonymisation. See the
[API policy and resolution reference](api.md#gateway-servers) for exact semantics.

**Datum cannot stop a person connecting the vendor's MCP server directly as well;
that is the organisation's MCP client policy (for example, a connector allowlist).**
Embedded/ephemeral references and Activepieces-backed gateway actions are built. Sensitive custom fields wait for a customer, per ADR §10.


## Multi-vendor workflows with act

Connect **only Datum's workspace endpoint**,
`https://ocmgr.example.com/mcp/<workspace-id>`, and authorize write scope. `act`
is the recommended route for workflows spanning vendors: one script can read
Datum, call registered gateways and return a summary. No vendor connector URL
or vendor tool catalogue needs to enter the model's context. Stdio supports the
same tool with `OCMGR_MCP_WRITE=1`; CLI and REST act runs also follow agent privacy.

Register and connect two gateway servers using the steps above, with slugs
`swag` and `crm`. In this example their live schemas expose
`create_redeem_link({email, pack})` and `add_contact_note({email, note})`.
Verify the real vendor schemas with `ocmgr.gatewaySearch` / `ocmgr.gatewayHelp`
inside act before adapting the script. The example names are fixtures, not a
claim about any vendor's current API.

An admin configures each server's policy through Settings or the CLI. Replace
these server-id placeholders with the ids from `ocmgr gateway list --json`:

```sh
ocmgr gateway policy <swag-server-id> --policy '{"fields":["email"],"tools":["create_redeem_link"],"act_only":true,"act_max_calls":100,"require_plan_over":10}' --json
ocmgr gateway policy <crm-server-id> --policy '{"fields":["email"],"tools":["add_contact_note"],"act_only":true,"act_max_calls":100,"require_plan_over":10}' --json
```

Forty members times two vendors is 80 calls, above the default 25; **both**
policies must permit that many because the smallest touched limit applies.
The 100-member default is sufficient. The ten-member review threshold remains.
`act_only` refuses direct calls even through the per-server gateway URLs. With
only Datum connected and these policies, the model has no route around the
resolving gateway. A vendor connected directly remains outside Datum's control;
enforce connector restrictions in the MCP client if that must be prohibited.

Save this body as `speakers.js`. It checks pagination so it cannot silently act
on just the first page of a larger audience. Narrow the tag to at most 40 members
for this workflow, or explicitly design and review separate batches.

```js
const speakers = await ocmgr.call('search_members', {filters: {tags: ['meetup-speaker']}, include: ['tags'], limit: 40});
if (speakers.error) return speakers;
if (speakers.nextCursor) throw new Error('Narrow this workflow to 40 members.');
const results = [];
for (const s of speakers.members) {
  const email = '{{datum:' + s.memberId + '.email}}';
  results.push(await ocmgr.gateway('swag', 'create_redeem_link', {email, pack: 'hoodie'}));
  results.push(await ocmgr.gateway('crm', 'add_contact_note', {email, note: 'Meetup speaker: hoodie offered.'}));
}
return {succeeded: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok)};
```

For MCP, call `act({code: <the file's contents>, dry_run: true})`. For the CLI:

```sh
ocmgr act --file speakers.js --dry-run --json > speakers-plan.json
jq '{error,partial,truncated,plan,plan_hash}' speakers-plan.json
```

Inspect all 80 entries: expected server/tool, 40 member references, only `email`,
`wouldResolve:true` and no refusals. Require no `error`, `partial` or truncation.
Dry-run gateway calls are stubbed and send nothing; the final success count in
that preview describes stubs, not completed deliveries. Inspect the script's
pack and note too: the hash covers server/tool/member/field order, not argument
values or labels. After reviewing that plan, pass its hash with the same code:

```sh
ocmgr act --file speakers.js --plan-hash "$(jq -er '.plan_hash' speakers-plan.json)" --json
```

The equivalent MCP call is `act({code: <same contents>, plan_hash: <returned hash>})`.
Check `value.succeeded`, `value.failed`, `stats.gatewayCalls` and
`stats.membersResolved`; this fixture should return 80 successes and 40 resolved
members. A missing hash above the threshold is `FORBIDDEN`; a changed dry plan
or divergent real call is `CONFLICT`. A conflict does not roll back earlier
vendor writes. There is no in-line elicitation; this explicit two-call flow is
the confirmation mechanism on hosted MCP and stdio.

Resolution and audit happen in the parent, and responses are redacted before
entering the guest. Logs and checkpoints therefore see the same projected reads
and redacted gateway results as the model. An interrupted run can return a signed
`continuation`; resume with identical code and unchanged gateway order, replaying
earlier journaled calls rather than skipping them. Independent new runs can
repeat writes. See [act's API reference](api.md#gateway-workflows-with-act) for
bounds, 30-day journal retention, erasure and the crash window between upstream
success and journaling. ADR 0047's measured comparison
includes both this explicit-review flow and a single-call variant.


`embed` is a boolean policy flag, false by default. Set it to true to allow
`"Hi {{datum:<member-id>.first_name}}, thanks"`, including several references in
one value. Every `{{datum:` occurrence must parse; malformed tokens and bare
member labels always fail. Preview and act plans include each embedded reference's
`path` and `position: {start, end}` in UTF-16 units, end exclusive. Whole-value
references keep their existing representation. Modifiers remain `first_name`,
`last_name`, `email_sha256` and `email_md5`.

Unknown response addresses and telephone numbers become `{{datum:x_<token>}}`.
These random references expire after 24 hours and resolve only back to the same
server, under a policy allowing `email` or `phone` respectively. Replacing the
gateway target, credentials or OAuth grant expires its existing references.
`phone` is only
an ephemeral policy kind; `<member-id>.phone` is not a member field. The values
are encrypted under the workspace DEK, with a keyed HMAC for exact-value reuse
within that server. Preview exposes no value. Audit records `ephemeral:
[{token, kind}]`, without inventing a member id. Expired tokens are pruned in
`oauth.sweep`; matching erasure removes them and conservatively invalidates the
workspace's journal results. Responses crossing a workspace erasure fail closed.

REST-only vendors can use `kind: "piece"`, `connection_id` and `mapping` on the
existing create/update tools and REST routes. The connection must be an active
vaulted `piece:*` connection matching the mapping. A piece gateway has no upstream
URL or separate OAuth credentials; its view has `url: null`, kind, connection id
and mapping. Kind is immutable: register another gateway to change backend.

```sh
ocmgr gateway create --kind piece --connection <connection-id> \
  --mapping hubspot-contacts --slug crm --display-name CRM \
  --policy '{"fields":["email","first_name","last_name"],"tools":["create_contact"]}' --json
```

`hubspot-contacts` exposes `create_contact(email, first_name, last_name)`. Connect
HubSpot with `crm.objects.contacts.write`. It uses the existing pinned 0.9.0
`custom_api_call`, with a fixed contacts POST and no caller-controlled URL,
headers or method. Both the server policy and each mapped prop's field allowlist
must permit a reference. Direct transport and `act` share these checks, audit,
redaction and the bounded isolated pieces runner. Unknown actions, schema
mismatches, host errors and oversized replies fail closed. A duplicate email
may be refused by HubSpot; this create action has no vendor idempotency key,
so the existing crash-between-write-and-journal caveat still applies.

To add an action, add a YAML file under `packages/connectors/catalogue/actions/`
and validate it with `ActionMapping`/`parseActionMapping`. Name an existing
reviewed piece in `pieces/` or `sinks/`, with its exact lockfile, and an action
present in its pinned sampled recipes. Declare a tool name, description, strict
JSON input schema (currently bounded string properties), literal props and an
`arguments` list mapping each argument to a JSON Pointer prop with explicit
allowed reference fields. Mapped prop leaves must be null placeholders, and
paths cannot overlap. Keep endpoint/method/auth controls literal. Add catalogue
and stub-runner transport/act tests; this adds no Datum tool or connector kind.
Sensitive custom fields are not implemented; they wait for a customer per ADR §10.

## Viewer access and the live demo

A workspace viewer can connect their agent using the same hosted MCP URL and
OAuth flow. Consent grants `read` only, even if the client asks for `write` or
`admin`. Every request checks the current membership again, so demoting a
member to viewer immediately removes write access from an existing token.
Email addresses stay masked: revealing them needs `write`. A viewer can inspect
and disconnect their own agents in Settings → Access, but cannot create API keys.

## Enterprise-managed authorization

A workspace owner with admin scope configures trusted IdP issuers, accepted
audiences and allowed grants using `/v1/idp/trust`, the admin MCP tools, or
`ocmgr idp trust add --issuer https://idp.example.com --grants jwt_bearer,token_exchange`.
The terminal operator can copy the workspace's OIDC SSO provider with `add --from-sso`.
Trust starts disabled unless explicitly enabled; `enable`, `disable`, `list`,
`update` and `remove` manage it. Discovery pins a public JWKS URI through Datum's
public-only egress transport; SSO credentials are never copied.

At `/auth/oauth2/token`, JWT bearer (`urn:ietf:params:oauth:grant-type:jwt-bearer`)
accepts an ID-JAG assertion with protected header `typ: oauth-id-jag+jwt` and a
`client_id` matching the OAuth client. Its `aud` is **Datum's authorization-server
issuer identifier**, shown as `issuer` in `/.well-known/oauth-authorization-server`,
not the workspace MCP URL. `accepted_audiences` (API `acceptedAudiences`) defaults
to that issuer identifier. The assertion always has `sub`; `email` is optional
when an existing SSO-linked account maps the subject. Email fallback requires
the issuer to assert `email_verified: true` for an existing member on a verified
SSO domain.

The request `resource` names the workspace MCP URL. If omitted, the ID-JAG's
signed `resource` claim names it; if both are present they must match exactly.
If neither is present, exactly one enabled, grant-allowing workspace trust must
match the issuer. Unknown/noncanonical targets or a request/claim mismatch
return `invalid_target`. The access token's `aud` is that workspace MCP URL.

Only `read`, `write` and `admin` count as Datum scopes. ID-JAG takes them from the
request `scope` parameter, or from the signed `scope` claim when the parameter is
absent. If that yields none (for example `openid profile`), the default is
`read write`, narrowed to the live role: a viewer gets `read`, and an owner still
gets no implicit `admin`. Any Datum scopes in the signed claim also form an IdP
ceiling. Thus claim `read` narrows request `read write` to `read`; a Datum request
narrowed to nothing returns `invalid_scope`. Admin must be explicitly requested
in the parameter or claim and allowed by both the claim ceiling and live role.

Token exchange (`urn:ietf:params:oauth:grant-type:token-exchange`) accepts a JWT
subject token, requires the workspace MCP resource as a request parameter and
client authentication, and optionally wraps the subject's actor chain with an
actor token. Datum checks enabled workspace trust, allowed grant, signature,
audience, times, single-use jti, existing membership and verified subject mapping.
A jti is single-use per issuer: when several workspaces trust the same IdP, an
assertion that one workspace accepted is a replay in every other.
Other assertion failures return a generic `invalid_grant`. Both grants cap scopes
to the live role, issue tokens lasting at most one hour with no refresh token,
and attribute writes to the person with the actor chain retained.

Token exchange accepts bearer JWT inputs with an omitted type, a JWT type or
an access-token JWT type. An input carrying a `cnf` claim requires proof of its
bound key and is refused. This applies to both subject and actor tokens.

A **gateway client** is a confidential OAuth client that authenticates the gateway
to Datum while it exchanges a person's upstream IdP assertion. It belongs to one
workspace. Registration alone does not trust the IdP or give the person membership:
configure enabled issuer trust and the permitted grant first, and provision the
person in that workspace. A client registered in workspace A is refused in B,
even if B trusts the same issuer.

An owner registers one in **Settings → Security → Gateway clients → Add client**,
or through the terminal or REST. Choose a name, authentication method and allowed
grants. `jwt_bearer` enables ID-JAG agent sign-in and `token_exchange` enables
gateway exchange. The CLI and REST default to disabled. Settings starts with
**Enable now** selected.
The terminal operator can use:

```sh
ocmgr idp client add --name 'Kong gateway' --auth-method client_secret_basic \
  --grants token_exchange --enable --json
ocmgr idp client list --json
ocmgr idp client list --id "$REGISTRATION_ID" --json
ocmgr idp client update "$REGISTRATION_ID" --name 'Production gateway' --json
ocmgr idp client rotate-secret "$REGISTRATION_ID" --json
ocmgr idp client disable "$REGISTRATION_ID" --json
ocmgr idp client enable "$REGISTRATION_ID" --json
ocmgr idp client remove "$REGISTRATION_ID" --dry-run --json
```

All mutations accept `--dry-run`; terminal previews validate without contacting
the database or fetching keys. For REST, use an owner's signed-in session with
admin scope and the selected workspace. An admin API key cannot prove ownership.
POST `/v1/idp/clients` accepts, for example:

```json
{
  "name": "Kong gateway",
  "authMethod": "client_secret_basic",
  "allowedGrants": ["token_exchange"],
  "enabled": true
}
```

The response is `{client, clientSecret?}`. Save `client.clientId` (`dcl_…`) and the
**shown-once** `clientSecret` (`dcs_…`) directly in the gateway's secret store.
Datum stores only the provider-compatible hash. GET collection and individual
routes return `{clients:[...]}` without secrets or hashes. PATCH the registration
ID to change name, allowedGrants, enabled, or a private-key client's jwksUri.
POST `/v1/idp/clients/{id}/rotate-secret` with `{}` replaces a secret immediately
and returns the new value once; update the gateway's secret store before retrying.
Rotation does not revoke already-issued access tokens. Disable or DELETE revokes
existing enterprise tokens in that workspace; enabling permits new assertions,
never the old tokens. JSON `dry_run:true` previews mutations without issuing a
secret; DELETE also accepts `?dry_run=true` without a body. Conflicting query and
body values fail.

A `private_key_jwt` registration instead requires `jwksUri`: a reachable public
HTTPS JWKS endpoint holding the gateway's public signing keys. Datum validates
and pins the URI through public-only egress and reads its keys when authenticating.
The private key stays at the gateway, and add/rotate never supplies a secret for
this method. Re-pin with update when moving the JWKS URL. Key/grant-policy changes
also revoke existing generations. Hosted MCP permits private-key add, list,
update and remove for owners with admin scope. Secret-method add and every
rotate call are refused there; use the web or `ocmgr idp client` path. Stdio
retains the other admin tools' permission boundary and `OCMGR_MCP_WRITE` gate.

CIMD still needs no workspace client registration. Public Claude ID-JAG uses its
CIMD URL without client authentication; confidential Claude uses
`https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client` with
`private_key_jwt`. Registered confidential clients may use both allowed enterprise
grants with `client_secret_basic`, `client_secret_post` or `private_key_jwt`.
Unregistered non-CIMD clients receive `unauthorized_client`; DCR and generic
managed-client creation do not confer enterprise approval.

### Kong 3.14 AI MCP OAuth2: token exchange with a client secret

1. Enable workspace issuer trust for `token_exchange`. The upstream JWT must have
   a trusted issuer, accepted audience, expiration and unique jti, and map to an
   existing workspace person. Opaque IdP tokens are not accepted by Datum.
2. Register an enabled `client_secret_basic` client with `token_exchange` using
   the command above. Put the shown-once secret in Kong's secret store.
3. Configure Kong's incoming IdP validation separately from its Datum exchange
   credentials. Kong documents these exchange keys:

   | Plugin key | Datum value |
   |---|---|
   | `config.passthrough_credentials` | `true` for token exchange |
   | `config.token_exchange.enabled` | `true` |
   | `config.token_exchange.token_endpoint` | `https://<datum-host>/auth/oauth2/token` |
   | `config.token_exchange.client_auth` | `client_secret_basic` |
   | `config.token_exchange.client_id` | The issued `dcl_…` ID |
   | `config.token_exchange.client_secret` | A secret-store reference to `dcs_…` |
   | `config.token_exchange.request.subject_token_type` | `urn:ietf:params:oauth:token-type:access_token` for a JWT access token |
   | `config.token_exchange.request.resource` | The workspace MCP URL as a string, `https://<datum-host>/mcp/<workspace-id>` |
   | `config.token_exchange.request.scopes` | For example, `["read"]` |

   The validated incoming IdP bearer becomes the subject token. Kong's
   [token-exchange example](https://developer.konghq.com/plugins/ai-mcp-oauth2/examples/token-exchange/)
   documents this flow. Datum requires the outbound `resource` form parameter.
   Kong 3.14 exposes it under `token_exchange.request` and lists the plugin as a
   tech preview. See the [Kong 3.14 configuration reference](https://developer.konghq.com/plugins/ai-mcp-oauth2/reference/3.14/).
4. Send a request through Kong with a fresh upstream JWT. Confirm the token sent
   to Datum has the workspace MCP URL as `aud`, and that disabling the registration
   rejects it. Use a fresh upstream assertion for another exchange: replayed jti
   values are refused. Cache an issued token only within its expiry.

### agentgateway: token exchange with a private key

1. Publish the public key as a JWK (including its kid) at your public HTTPS JWKS
   URL. Keep the corresponding private key in agentgateway's secret store.
   Register it in Datum:

   ```sh
   ocmgr idp client add --name agentgateway --auth-method private_key_jwt \
     --jwks-uri https://gateway.example.com/jwks.json \
     --grants token_exchange --enable --json
   ```

2. Enable issuer trust for the upstream JWT and provision the person. Configure
   the backend's `oauthTokenExchange` with Datum's host and `/auth/oauth2/token`
   path, TLS enabled, `resources` containing the workspace MCP URL, and the
   incoming IdP JWT as the subject token. The client authentication fragment is:

   ```yaml
   clientAuth:
     method: privateKeyJwt
     clientId: dcl_REPLACE_WITH_ISSUED_ID
     signingKey:
       file: /run/secrets/gateway-client-key.pem
     alg: ES256
     kid: gateway-client-key
     assertionAudience: https://datum.example.com/auth/oauth2/token
   ```

   Choose the algorithm matching your published key. These standalone field names,
   TLS backend configuration, and `resources` are documented in agentgateway's
   [standard token-exchange guide](https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/backend-authn/token-exchange/standard/).
   Match your installed version; Kubernetes enum spelling differs. The client
   assertion authenticates the gateway; the upstream IdP assertion identifies
   the person. They are separate JWTs.
3. Verify a request reaches the workspace using the exchanged token, then disable
   the registration and verify the same token fails. For ID-JAG instead, allow
   `jwt_bearer` in both client and issuer policy and follow agentgateway's
   [Cross App Access guide](https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/backend-authn/token-exchange/cross-app-access/).
   Supply the IdP-issued ID-JAG as the grant assertion, with the Datum client ID
   and workspace resource bound correctly; an ordinary access token is not ID-JAG.

For Okta, configure a **Cross App Access (XAA)-enabled app**. [xaa.dev](https://xaa.dev)
is a playground for testing. See [Claude's enterprise-managed authorization guide](https://claude.com/docs/connectors/building/enterprise-managed-auth)
for its connector setup. Live Okta, Claude, Kong and agentgateway acceptance testing remains pending.

Settings → Agents & connectors lists enterprise grants alongside consented
connections. Disconnect blocks both existing tokens and fresh assertions for
that exact issuer/subject/client/workspace tuple. Reconnect requires the grant owner's own signed-in session, for any workspace role.
Use Settings → Agents & connectors or pass the member’s session cookie to
`ocmgr agents reconnect`. A delegated OAuth agent calling `reconnect_agent`
receives a Settings URL for the person to open. Reconnect permits a fresh assertion without reviving old
tokens. Disabling or removing trust immediately invalidates its tokens; enabling
it again permits new assertions only. Changing audience or grant policy also
invalidates old token generations. These checks cover both the subject issuer and any issuer that supplied an actor token. Re-adding an issuer creates new provenance.

Authorization-server metadata retains `authorization_code`, `refresh_token` and
both enterprise grants in `grant_types_supported`. Clients detect ID-JAG support
through `authorization_grant_profiles_supported` containing
`urn:ietf:params:oauth:grant-profile:id-jag`; there is no authorization-server
`extensions` member for this feature. MCP clients declare the extension per
request in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`, for
example:

```json
{
  "_meta": {
    "io.modelcontextprotocol/clientCapabilities": {
      "extensions": { "io.modelcontextprotocol/enterprise-managed-authorization": {} }
    }
  }
}
```

Nothing changes in `initialize` or protected-resource metadata. Claude's **express
admin setup** is not supported: Datum has no `ema_issuer:manage` scope or
`ema_setup_endpoint`. The provider already advertises
`authorization_response_iss_parameter_supported: true` for ordinary RFC 9207
OAuth responses; that alone does not implement express admin setup. ADR 0056
remains proposed until live acceptance evidence is available.
