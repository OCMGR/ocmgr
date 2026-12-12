# Decisions

The architectural decisions behind Datum, one line each. Code, comments and
docs cite them by number ("ADR 0031"); this index is where that number leads.
The full records, with the argument behind each decision and its amendments,
are kept by the maintainers.

`test/docs-claims.test.ts` fails if a number appears twice or out of order.

| ADR | Decision |
|---|---|
| 0001 | TypeScript everywhere, Node LTS, pnpm workspaces, Biome, Vitest, and Zod v4 as the single schema source. |
| 0002 | Postgres 17 only, plain relational edge tables, no graph extension. Links are the truth; `identities.member_id` is a cache. |
| 0003 | One Postgres-backed queue (pg-boss), one worker type, idempotent jobs keyed by natural ids. No Redis in the core. |
| 0004 | One database, `workspace_id` on every tenant row under `FORCE ROW LEVEL SECURITY`, reached only through `db.tenant()`. |
| 0005 | The connector contract is cursor-based pages — `discover`, `backfill(cursor)`, `handleWebhook` — plus a `setup` descriptor. |
| 0006 | Deterministic tier first, then additive log-odds with per-signal weights; auto-link needs p ≥ 0.92 and an agreeing anchor. Name-only never links. |
| 0007 | Slack message text is not stored. Ingest keeps identity references and metadata and discards the words. |
| 0008 | CSV and generic rows never auto-link probabilistically. Only an exact match to a verified, non-role address links; imports are reversible as a unit. |
| 0009 | The hosted `/mcp/{workspace}` endpoint is an OAuth 2.1 resource of this instance's own authorization server: CIMD first, DCR as the fallback, one principal path. |
| 0010 | The name is `ocmgr` — product, CLI, npm package and MCP server. |
| 0011 | Hosted runs on Render from one Blueprint; Railway, Fly and a droplet script are kept as tested exits. |
| 0012 | Better Auth for humans, agents and billing: magic link plus GitHub/Slack, organisations as workspaces, hand-rolled API keys. Every import lives in `packages/auth`. |
| 0013 | A thin Vite + React SPA served as static files by the API. Everything it does, the CLI and MCP do too. |
| 0014 | Nightly encrypted dumps with a weekly restore test, pino JSON logs, `/healthz?deep=1`, one monitor and exactly two alerts. |
| 0015 | Envelope encryption: ordered master keys wrap a per-workspace DEK, AES-256-GCM with AAD bound to the row. |
| 0016 | `redact_member()` is the only destructive path in the product, and the database enforces that for the app role. |
| 0017 | Native destinations through Outpost; private hosted delivery, admin mutations, one-time keys and 14-day transport retention. |
| 0018 | Billing is Polar via `@polar-sh/better-auth`, subscriptions scoped to the workspace. |
| 0019 | Nothing is web-only: every capability is a REST route, a CLI command and an MCP tool, enforced by a CI parity matrix. |
| 0020 | Depth from three native connectors, breadth from an Activepieces pieces host and a generic push/webhook connector, over one mapping catalogue. |
| 0021 | All webhook intake is handled in-app: verify, insert `inbound_events`, ack, process asynchronously, with replay. |
| 0022 | Common Room's two public API surfaces are mounted at their own paths, so an existing integration switches by changing the base URL and the token. |
| 0023 | Tags, segments and custom fields are member-level labels with their own tables, not observations — current state, not history. |
| 0024 | `OCMGR_TRUST_PROXY` names what is in front; the client is the right-most forwarded address the trusted set did not put there, and nothing is inferred without it. |
| 0025 | A segment is a strict JSON filter tree over a fixed field vocabulary, compiled once to SQL, and a materialised membership table with history: rows open and close, never delete. |
| 0026 | OAuth and manifest installs use customer-owned provider apps and vault credentials; an instance may also offer OCMGR-owned apps, routed by provider tenant ID (2026-11-12). |
| 0027 | BYO enrichment is capped, cached per tenant and provenance-stamped, with erasure fencing in-flight responses. |
| 0028 | Third-party pieces run in a restricted subprocess; sampled mappings and exact pins define the supported surface. |
| 0029 | One resumable migration engine, reviewed identity links, independent source assertions and evidence-based live cutover. |
| 0030 | Daily community presence is separate from contribution activity, based on known-account source observations with explicit coverage. |
| 0031 | Sinks push records into CRM/warehouses and events into product analytics; keyed writes, sticky analytics identities, mapped merges and downstream erasure. |
| 0032 | Analytics uses tenant-filtered security-barrier views, a restricted analyst and SQL guard, and saved reports with one chart theme. |
| 0033 | Compliance inventories, owner policy skeletons, PR CI and monthly restore/install evidence; signing and SSO deferred. |
| 0034 | Derived daily movement counts, usage-metered hosted tiers and owner spending caps; self-host counts only. |
| 0035 | Bring-your-own judgments are measured before they are trusted: an evaluation, then shadow rows, and acting on one only behind a calibration table. |
| 0036 | Community parity is surfaces over existing objects: one filter compiler, staff out of every headline count, bulk actions capped with an audit row per member, and a person's merge as a pinned manual link. |
| 0037 | Community parity second pass: reversible activity tags and organisation aliases, shared filters, automatic statuses and snooze, profile corrections, activity paging, organisation custom fields, hidden impact ordering and manual contributions. |
| 0038 | Thread tone judges transient message bodies with a separate BYO cap, retains only event labels and keyed hashes, and never scores a person. |
| 0039 | Stale tenant statistics are corrected only after a bounded witness disproves a near-empty estimate: prefer a query-shape change, otherwise `enable_nestloop`/`jit` off transaction-locally through one helper that always restores them; never `ANALYZE` in a served path or a hint extension. |
| 0040 | Community events are mutable non-personal state joined to activity through the thread; Luma polls and authenticates documented webhooks, while Tightknit site posts fill Slack message gaps as an optional stream of the same connection, which polls; thread facts title and answer the threads Tightknit describes (2026-10-03). |
| 0041 | Hosted MCP Events expose every native topic as a principal-owned webhook trigger; Outpost delivers, with bounded TTL and verification managed by OCMGR. |
| 0042 | Read-only code exploration uses an explicit tool allowlist, existing tenant/privacy gates and bounded disposable QuickJS/Wasm children. |
| 0043 | Community reply networks derive canonical member edges from source-scoped activity context, with distinct evidence kinds, both-endpoint erasure, honest coverage and bounded exact bridge metrics. |
| 0044 | Draft: Circle workflow attendance is a separate, erasure-aware observed fact with unknown occurrence time, explicit per-event coverage and REST/CLI/MCP reads. |
| 0045 | Opt-in per connection, a confirmed HubSpot clear stops that identity's value being current in profiles and organisations; observations, links and matcher evidence are untouched. |
| 0046 | Draft: web attribution, not analytics — tracked-link clicks and source-reported UTMs joined to conversions through the identity graph, exact before inferred, no cookie; an optional first-party snippet later. |
| 0047 | Phases 1–4 built, except sensitive custom fields (waiting for a customer, per §10). Agent privacy, resolving MCP/piece gateways, embedded and ephemeral references, and act. |
| 0048 | Proposed: a simulated cast on real platforms (Discourse real, GitHub and sign-ups by signed webhook replay, Slack real seats plus an export ZIP) feeds a read-only Demo workspace through a new `viewer` role and a Test workspace scored against ground truth; offline replay for deterministic tests. |
| 0049 | Proposed: one cell (a complete instance with its own database and keys) per paying customer, bluegreen web releases after expand-only migrations, Fly Managed Postgres for HA, and fleet releases in waves. |
| 0050 | Enterprise OIDC and SAML SSO: verified domains, restricted JIT roles, encrypted secrets, owner-only administration, central domain routing, Require SSO and session termination. |
| 0051 | Two-factor sign-in: authenticator app, backup codes, fresh sessions, SSO exemption and owner recovery |
| 0052 | Performance telemetry with OpenTelemetry, off by default and never sent to OCMGR unless configured; allowlisted attributes with no personal data; cells expose metrics to Fly's Prometheus and push sampled traces to Grafana Cloud. |
| 0053 | The erasure and graph fences get a shared mode. Ingest, then the matcher, take it shared and serialize per member row; erasure, rotation and cluster changes stay exclusive. |
| 0054 | Datum is Apache-2.0, not AGPL-3.0: every contributor is OCMGR, nothing vendored or depended on is copyleft beyond unmodified LGPL libraries, and a `NOTICE` names the third-party material. |
| 0055 | CI runs on a workstation, not GitHub Actions: pull requests merge on targeted checks of the packages they change and their dependents, and a release train runs full CI on main a few times a day and releases what passes. |
| 0056 | Proposed: Datum mints workspace tokens from identity a workspace's trusted IdP asserts (ID-JAG and RFC 8693 token exchange, one issuer allowlist), so it can sit behind enterprise MCP gateways; gateway servers gain header and client-credentials upstream auth; disclosures and tool calls become outbound events. |
| 0057 | Retention by data class: activity history, observations, the graph and audit stay forever; operational copies expire on fixed ages (inbound transport and Outpost delivery logs 14 days, usage receipts 90 days, the outbound ledger 90 days past every reader); time-partition only append-only logs whose keys allow it. |
| 0058 | A shared Hookdeck destination rate for new routes prepared with cell pacing enabled, with optional per-connection delivery-group rates; existing dedicated routes are not migrated and remain outside the aggregate limit; each cell-paced route uses its own token through its own transformation; connection rates accept second, minute or hour periods; concurrency belongs to the cell-wide rate. |

**Not every ADR describes something that exists.** A row marked Draft or
Proposed is a decision about work that is not finished. The [project status page](../project-status.md) lists what ships today.

**Amendments change the full record, not this table.** A row is updated only
when an amendment changes the decision itself.
