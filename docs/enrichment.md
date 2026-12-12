# Bring your own enrichment
OCMGR uses your People Data Labs, Apollo or MCP provider account to fill gaps in a member's
title, company, location and LinkedIn profile. Apollo may also report an employer
headcount estimate. Enriched values carry their provider and fetch date and
cannot outrank a source-published value. PDL and Apollo responses never add emails or phone numbers; MCP mappings
may declare emails and names, always unverified.

## Connect and enable
These commands run against your existing workspace. A fake key demonstrates
configuration safely; verification fails and no successful lookup is possible.
Keep caps at zero until you replace it with your own licensed provider key.

```sh
ocmgr connection create --kind enrichment --config '{"provider":"pdl"}' --secret apiKey=fake-key --json
ocmgr enrichment usage --json
ocmgr workspace settings set --enrichment-caps '{"pdl":0,"apollo":0}' --json
ocmgr connection verify <connectionId> --json
```

There is one credential connection per provider. Use
`connection update <connectionId> --secret apiKey=<your-key>` to replace a key.
There are no provider environment variables or shared OCMGR keys.
PDL verification uses its free autocomplete endpoint; it proves authentication,
not entitlement to every enrichment field. Apollo verification uses auth/health.
Neither verification performs a person lookup.

An owner can set monthly caps in Settings → Enrichment, through
`PATCH /v1/settings` (`enrichment_caps`), or at a terminal:

```sh
ocmgr workspace settings set --enrichment-caps '{"pdl":100,"apollo":0}' --json
ocmgr enrich <memberId> --dry-run --json
ocmgr enrich <memberId> --json
ocmgr enrichment usage --json
ocmgr members show <memberId> --fields profile provenance --json
```

A manual lookup still needs a verified personal email (shared mailboxes are excluded) or canonical LinkedIn person URL,
a stored key, and a positive cap. Automatic requests additionally require three
activities in the last 90 days. The profile recompute records eligible requests;
a running worker discovers them every minute. REST
`POST /v1/members/{id}/enrich` and MCP `enrich_member` retain a request and
return `queued`; the CLI performs it synchronously. Start `ocmgr worker` or
use the shipped `serve --embedded-worker` to process queued requests.

Pausing a provider connection stops new automatic requests and prevents queued
automatic requests from reserving a call. Disconnected providers and providers
needing reauthorization are also excluded; an error status can still retry.
Explicit manual lookups remain available with the usual key and cap checks.
Calls already in flight may finish at the provider and consume their reserved
budget, but an automatic result is discarded if the connection is stopped
before commit. Explicit manual lookups still use the usual key and cap checks.

A queued automatic request held by a stopped provider remains pending without
hourly checks, provider calls or reserved usage. Resuming or reconnecting an
enrichment provider releases held requests; adding an active provider does too,
because any provider in the configured order can answer them. The next recovery
sweep queues the requests with their usual key and cap checks. An explicit
manual request can still run while the provider is paused. Changing provider
configuration or caps, or explicitly saving a different provider key, also
rechecks held requests; ordinary OAuth refreshes leave holds alone. Inspect
`ocmgr jobs ls --queue enrich.member --json` and `ocmgr enrichment usage --json`
for completed work and paid lookups. Do not raise caps to clear a paused queue;
resume the connection when collection should restart.

## Calls and caching
Caps are per workspace, provider and UTC calendar month. The counter reserves a
call before sending it; concurrent jobs cannot spend beyond it. These are call
limits, not currency estimates: your provider contract determines actual charges.
A network failure before response headers releases its reservation and may
receive up to three retries. After success headers, an interrupted, timed-out,
oversized or malformed body consumes the reservation and fails without an
automatic retry or cached result/miss. HTTP refusals count too, including 429;
`Retry-After` paces subsequent requests rather than refunding or retrying that
lookup. An interrupted process keeps its uncertain reservation conservatively.
If erasure removes an in-flight lookup's cache lease, even a later network
failure retains that reservation; completion cannot restore erased data.

PDL is the first default waterfall choice, then Apollo. This is a fixed priority,
not a claim that every customer's PDL contract costs less. The first useful match
stops the waterfall. Matches and misses are cached for 90 days per workspace and
provider using a hash of the lookup key. Another workspace cannot reuse that cache.

Bulk work is explicit and bounded:

```sh
ocmgr enrich --all --limit 25 --dry-run --json
ocmgr enrich --all --limit 25 --json
```

The CLI prints the maximum additional calls before starting; ineligible members
and cache hits reduce the actual count. Automatic hooks never launch bulk work.

## Provenance and erasure
Every returned value becomes an unverified observation from
`enrichment:pdl` or `enrichment:apollo`, dated at the fetch time. Member
profiles show the provider and date. Enrichment adds no matcher weights, and
an enriched value never merges two members on its own: like a CSV row, an
enrichment observation goes to the review queue rather than auto-linking, so a
provider that matched the wrong person cannot silently join two people.
Employer headcount only fills an organisation independently associated with the
member whose domain agrees with the provider response. PDL's
`job_company_employee_count` counts PDL profiles, so it is deliberately not
stored as headcount; size ranges are not converted into invented point estimates.

Erasing a member removes matching cache entries and pending requests in the
redaction transaction. A lookup already in flight cannot restore the erased
profile. Historic observations retain their normal redacted audit trail.

## The sibling: a judgment provider

Enrichment remains bring-your-own: it sends a lookup key and receives profile
facts, recorded as unverified observations that never merge people.
[Instance judgment](matching.md) instead uses the operator's TypeSafe key to
ask about two accounts and record an opinion in shadow mode. Its state excludes
email addresses, phone numbers, message text and avatars. [Thread tone](tone.md)
uses that same instance key for transient message bodies, retaining only labels.

`enrichment_caps` still belongs to the workspace. Judgment and tone each receive
the instance's `OCMGR_JUDGMENT_CAP_CALLS` allowance (default 20000); the workspace
controls only `judgmentEnabled`. Neither feature enables the other, and neither
judgment nor tone adds a billable metric.

## Provider references
The adapters use [PDL person enrichment](https://docs.peopledatalabs.com/docs/reference-person-enrichment-api),
[PDL autocomplete](https://docs.peopledatalabs.com/docs/reference-autocomplete-api),
[Apollo people enrichment](https://docs.apollo.io/reference/people-enrichment)
and [Apollo authentication health](https://docs.apollo.io/docs/test-api-key).
Contract tests use local fake HTTP servers and require no provider account.

## MCP providers

An MCP provider uses one operator-selected tool on a Streamable HTTP server.
Use your provider's documented endpoint (for example, Clay's if your account
provides one), or your own people-data service. **No live enrichment endpoint
was available for this implementation: verification covers fake MCP servers
only. Clay compatibility has not been verified.** Do not infer an endpoint or
its tool names from this example.

Configure it through the same connection commands as PDL and Apollo. There is
one MCP provider connection per workspace, with its own `mcp` monthly cap. The
example endpoint is deliberately non-routable and the token is fake:

```sh
ocmgr connection setup enrichment --json
ocmgr connection create --kind enrichment --config '{"provider":"mcp","url":"https://people.example/mcp","tool":"lookup","keyKinds":["email"],"argument":"key","mapping":"mcp-example","costRank":5,"auth":"secret"}' --secret apiKey=fake-token --json
ocmgr connection discover <connectionId> --json
ocmgr connection verify <connectionId> --json
ocmgr workspace settings set --enrichment-caps '{"pdl":0,"apollo":0,"mcp":100}' --json
ocmgr enrich <memberId> --dry-run --json
ocmgr enrich <memberId> --json
ocmgr members show <memberId> --fields enrichment --json
```

Replace the endpoint and vault token first. Discovery reports tool names and
input schemas under `details.tools`; it performs no lookup. Set `tool` and
`argument` to the names that discovery reports, using `connection update`.
Verification lists tools and checks that the named tool accepts that argument
and needs no other required arguments. It does not spend an enrichment cap
unit. Lower `costRank` runs first (PDL defaults to 10 and Apollo to 20).
`keyKinds` may contain `email`, `linkedin` and `domain`. Person keys retain the
existing strong-key rules. Domain keys come from the member's independently
derived organisations; a domain lookup never guesses an employer from a
provider response.

The same operations are `POST /v1/connections`,
`PATCH /v1/connections/{id}`, `POST /v1/connections/{id}/verify`,
`GET /v1/connections/{id}/discover`, `PATCH /v1/settings`,
`POST /v1/members/{id}/enrich` and `GET /v1/members/{id}?fields=enrichment`.
MCP clients use `create_connection`, `update_connection`, `verify_connection`,
`list_discovered_targets`, `set_workspace_settings`, `enrich_member` and
`get_member`. Setup instructions are in `get_setup_status`. These are the
existing parity surfaces; MCP enrichment adds no separate control plane.

### Provider authorization

`auth: "secret"` sends the vault's `apiKey` as a bearer token. Use HTTPS.
`auth: "none"` is accepted only for loopback servers, for local testing.
Credentials never belong in the URL or `--config`, and no new environment
variables or doctor checks are needed.

For a customer-registered OAuth client, configure `auth: "oauth2"` and store
`clientId` and, for a confidential client, `clientSecret` with `--secret` on
`connection create` or `connection update`. Register the callback
`https://<your-ocmgr-host>/connect/enrichment/callback` with the provider.
Then run:

```sh
ocmgr connection connect <connectionId> --json
ocmgr connection verify <connectionId> --json
```

Open the returned link in your signed-in owner browser between those commands.
REST `POST /v1/connections/{id}/connect` and MCP `connect_connection` return the
same human step. Authorization discovers the server's OAuth metadata, uses
session-bound state and PKCE, and stores tokens and refresh tokens in the
workspace vault. A callback is consumed once; changing the client or provider
configuration invalidates an in-progress authorization. Reconnect if the grant
is revoked. No OCMGR sign-in keys or hosted-MCP server keys are reused.

For `auth: "cimd"`, OCMGR must have a public HTTPS URL and the provider must
advertise Client ID Metadata Document support. Its client ID is
`https://<your-ocmgr-host>/connect/enrichment/client-metadata.json`.
There is no fallback to dynamic client registration when CIMD is absent;
register your own client and select `oauth2` instead. The MCP SDK implements
client discovery and exchange, with PKCE/state and vault storage through the
existing connector OAuth package.

### Result mappings and limits

`packages/connectors/catalogue/enrichment/mcp-example.yaml` documents a tool
returning JSON shaped as `{"result":{"name":"Ada","title":"Engineer"}}`.
The JSON may be in `structuredContent` or a single text content block. An
explicit `{"result":null}` is a cacheable miss. Missing, malformed or wholly
unmapped results are failures, not misses. Add a reviewed, sampled catalogue
mapping for a provider with another shape. `enrichment.result` selects the
record; `enrichment.stream` names the field mapping. JSON pointers are data,
never executable expressions.

Only declared email, name, title, company, city, country and URL fields leave
the mapping. Unknown fields, including phone numbers, are ignored. A declared
field the tool sends as an object or an unsplit list is dropped, as an
over-long value is, and the rest of the answer kept. Every
observation is unverified. MCP mappings may add emails and names; PDL and
Apollo retain their existing policy of discarding provider emails. For a
`domain` lookup, `enrichment.organisation` can name domain and employee-count
pointers only with `domain_matched: true`; the returned domain must also equal
the requested domain. Counts must be positive integers, not size ranges.
That headcount is all a domain lookup keeps: a domain names a company, so any
person fields the tool returns for it are discarded rather than written onto
every member of that organisation. A domain answer the mapping reads but that
holds no matched headcount (a person, another company, a size range, a count
with no domain beside it) is a
cacheable miss, like `{"result":null}`, so the members sharing that domain do
not each pay for it again. The same rule is applied when a cached
domain answer is read back, so an answer cached before it existed contributes
only its matched headcount, or nothing.

Each tool call reserves one unit of the workspace's MCP cap. The deadline is
30 seconds and each response is limited to 1 MiB before parsing, including SSE.
There are no transport retries or automatic tool calls besides the named lookup.
A tool error or HTTP refusal, including 429, retains the reservation. A network
failure before the lookup's response headers refunds it. A timeout after headers,
oversize response or invalid mapping retains it. Existing engine retry and
429 pacing rules apply. OAuth refresh, protocol initialization and tool discovery are not lookup calls;
failures before a lookup is sent refund its reservation unless erasure removed
the lease.

Cache entries remain tenant-local for 90 days and are separated by server,
tool, argument, mapping and configuration. Changing configuration cannot reuse
a previous provider's cached result or miss. Erasure removes matching cache
keys and fences responses already in flight. Provenance is
`enrichment:mcp:<host>`; the opt-in `enrichment` member projection reports server,
tool and observation time. The restricted-source matching policy applies to all
MCP results, including emails and profile URLs; no scoring weights change.
