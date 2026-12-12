# Bettermode, Circle, Flarum and Verint Community

These native adapters use the shared registry, vault, durable page checkpoints,
rate-limit deferral and connection lifecycle over REST, CLI and MCP. They require
tenant acceptance before a production-readiness or Common Room parity claim.
The implementation adds source capability; mocked API tests do not establish
coverage on a customer's plan or version.

| Kind | Implemented scope | Continuing sync | Credential names in the vault |
|---|---|---|---|
| `bettermode` | Quiet members, posts, reply pages, historical reaction participant profiles; timestamped live reactions and membership changes | Signed webhooks, including immediate authenticated TEST challenge; manual resumable history walks | `clientId`, `clientSecret`, `signingSecret` |
| `circle` | Members, published basic posts, comments/replies, events and RSVPs | Daily full reconciliation, opt-in, explicit request budget | `token` |
| `flarum` | Flarum 1.8/2.0 visible users, discussions and each discussion's comment pages | Daily full reconciliation, opt-in | `token` |
| `verint` | Verint Community 13 users, forums, threads and replies | Daily full reconciliation, opt-in | `apiKey`, `apiUsername` |

Use `ocmgr connection setup <kind> --json` to render the exact schema and vendor
steps. Config examples below deliberately contain no secrets:

```sh
ocmgr connection create --kind bettermode --config '{"networkId":"network-id","region":"us"}' --json
ocmgr connection create --kind circle --config '{"communityId":"123","monthlyRequestBudget":4000}' --json
ocmgr connection create --kind flarum --config '{"baseUrl":"https://forum.example","version":"1.8","userId":"9"}' --json
ocmgr connection create --kind verint --config '{"baseUrl":"https://community.example","version":"13"}' --json
```

Store the named credentials through the connection's vault secret inputs, then
run `ocmgr connection verify <connectionId> --json`. Inspect a bounded first page
with `ocmgr ingest <connectionId> --pages 1 --json`, and resume from its persisted
cursor. `ocmgr ingest <connectionId> --enqueue --json` lets the worker continue
the same resumable walk. `ocmgr connection update <connectionId> --config
'{"enabled":true}' --json` opts the three polling adapters into daily full walks.
Bettermode does not declare automatic polling.

Circle's budget counts every sync and attendance webhook attempt in
`connection_request_counters` before making it, with headroom, so a crash or a
separate process loses nothing. It is not a hard billing cap: standalone checks
and other apps can consume calls outside durable accounting.
Set the budget below the tenant's remaining allowance and confirm Circle's own
usage and overage controls. RSVP status is not evidence of attendance.

Bettermode uses `/webhooks/bettermode/<connectionId>` and the configured app's
signing secret. The gateway authenticates the original bytes and network before
answering the challenge or persisting an event; provider hydration runs later.
Delivery IDs deduplicate retries. Historical reaction participant lists have no
action dates, so they add profile evidence without invented activity timestamps.

Flarum supports an explicit 1.8 contract. Its user pagination has a username
tiebreaker; discussion pagination has no unique supported sort key. Page overlap
fails visibly, and tied discussion boundaries warn. Export reconciliation remains
necessary, particularly for imported forums with equal creation timestamps.
Verint means the Community/Telligent product, not Verint's contact-center APIs.

The four providers are:

- Bettermode
- Circle
- Flarum
- Verint Community

Before acceptance, reconcile quiet members, private scope, historical counts and
reply pagination with each provider's export; confirm email-verification semantics,
credential permissions, quotas, timestamp behavior and retry recovery. Flarum
extensions, Circle courses/attendance/reaction actors and broader Verint content
families remain outside this wave. The earlier [Vanilla, Bevy, Gainsight CC and
Gradual adapters](native-community-connectors.md) retain their own coverage gates.
