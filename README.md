# Datum

<https://ocmgr.com> · source at <https://github.com/OCMGR/ocmgr>

Datum is an open-source community identity graph, made by OCMGR. Connect Slack, your forum and GitHub; get one member record per human with every merge explainable and reversible; route activity to the Slack channels your team already lives in; query the whole thing from Claude, Cursor or Clay via MCP. Bring your own enrichment keys, pay us for hosting, not for data you already license. Self-host for free under Apache-2.0.

> Status: pre-alpha, and no longer vapour. **Running today**: the CLI, the REST
> API (native `/v1` plus the Common Room compatibility surfaces), the MCP server
> over stdio *and* over a hosted OAuth 2.1 endpoint per workspace, the web UI
> with magic-link sign-in, the core community connectors (GitHub, Slack Web API, Slack
> export, Discourse, CSV, DEV, Stack Overflow, Meetup, Discord), routing to Slack, the pg-boss queue and its worker,
> the self-host stack in `deploy/`, which comes up from a clean machine in
> CI, the Render Blueprint in `deploy/render.yaml` for the hosted shape,
> outbound events — the catalogue, the log and the publish path always, and
> native destination management and delivery under `--profile events` — encrypted backups on a
> schedule with a weekly restore test that proves one, and billing through
> Polar, which is off by default and absent from a self-hosted install
> altogether. `packages/vault` encrypts stored connection credentials and
> supports master-key and workspace-key rotation. GitHub and Slack app manifest
> flows store their credentials in the vault; OAuth sources use the shared
> client, session-bound callbacks and `ocmgr connect <piece>` handoff.
> The generic webhook/push source includes durable intake, log inspection and replay.
> The [community reply network](docs/api.md#community-reply-network) ranks connected members and bridges, with source evidence and collection coverage across web, REST, CLI and MCP.
> BYO enrichment adapters for PDL and Apollo have capped calls, a tenant cache and provider provenance.
> Instance judgment (TypeSafe's Jev) is measured and shadowed: a calibration table over
> labelled pairs, and answers recorded beside the review queue. **Nothing acts on a judgment** —
> the assist and veto gates of ADR 0035 are specified and not built.
> The Activepieces pieces host ships reviewed HubSpot, Reddit, PostHog, Zoom, Calendly, YouTube and Typeform mappings, and a Google Sheets sink, with isolated execution.
> **Not built**: a hosted deployment you can sign up for (the Blueprint declares one and the
> billing works; nobody is running one and there is nothing to sign up *on*).
> What is missing is named as such throughout, and
> `test/docs-claims.test.ts` fails the build if this paragraph stops being true.
> Decisions are summarised, one line each, in
> [docs/decisions](docs/decisions/README.md).

| Agent privacy gateway | Status |
|---|---|
| ADR 0047: pseudonymous references, policy-controlled MCP forwarding, redaction and disclosure audit | Phases 1–4 built, except sensitive custom fields (waiting for a customer, per §10). |

The [website and public documentation](https://github.com/OCMGR/ocmgr-site) live in their own repository.

## What it is

- **Identity resolution with human control.** Deterministic and probabilistic matching over identities from every source, a keyboard-driven review queue, negative assertions that stick, merges that are links (never destructive), and an audit trail with undo.
- **Routing to Slack.** Forum categories and GitHub repos mapped to channels; every message shows the resolved member.
- **MCP and API over the graph.** Installable MCP server and a hosted endpoint per workspace that Claude.ai, ChatGPT and Cursor can add as a connector. [MCP Events](docs/mcp-events.md) exposes all 22 native triggers, with recommended segment, member, organisation and activity triggers first, plus `member.sent` and `organisation.sent` for members, activities and organisations a teammate sends an agent by hand; your agent chooses the actions.
- **Webhooks both ways, and breadth without lock-in.** Signed outbound events with native destination management; inbound webhooks and a push API as the universal fallback; reviewed [Activepieces](https://github.com/activepieces/activepieces) mappings run through an isolated pieces host. HubSpot, Reddit, PostHog, Zoom, Calendly, YouTube and Typeform ship today, and Google Sheets as a sink; another package becomes supported when its mapping, pin and samples are reviewed.
- **Bring your own keys.** Enrichment providers are yours; we orchestrate, cache, cap spend and record provenance. We never hold a data contract on your behalf.
- **Agent-first.** 252 MCP tools, including the connector catalogue and setup descriptors. Everything the web UI can do, the CLI and MCP tools can do, so an agent can install, configure and operate an instance. See [AGENTS.md](AGENTS.md).

## What it is not (v1)

- No built-in enrichment data. No "we'll find their LinkedIn". BYO only.
- No email, outreach or sequencing.
- No prescribed analytics dashboard. Saved reports and up to six Home pins answer the customer's questions; [analytics](docs/analytics.md) defines the shared metrics.
- No CRM two-way sync (export, API and MCP only; HubSpot push is a later phase).
- No native X/Twitter, LinkedIn, YouTube or Reddit connectors in v1. Reddit and YouTube ship as mapped pieces. Other services need a reviewed piece mapping or a generic push mapping; installing a package alone does not make it supported.
- No multi-region, SSO, audit exports or roles beyond owner/member.
- **No emails out of a Slack export.** A standard export omits `profile.email` entirely, so a Slack-export-only workspace gets no automatic matching from that source at all — see below.

## Sources and what they can match on

Matching is only as good as what a source carries. The deterministic tier is
mostly verified email; without one, a source's identities can only reach the
probabilistic tier and the human review queue.

| | Emails | Profile refs (GitHub, LinkedIn, …) | Avatars | History | Credential |
|---|---|---|---|---|---|
| **Slack export** (kind `slack-export`) | **none** — 0 of 3,518 identities across two real communities, and 0 of 750 in a third | almost none: **0** GitHub, and 3 of 3,490 with a LinkedIn URL in their *profile* | every identity, but over half are Slack's default art | full, any plan, including channels a bot never joined | none: a ZIP path |
| **Slack API** (kind `slack`) | yes, `profile.email` via `users:read.email` | the same profile fields | the same images | only what the bot can see, and opt-in | `SLACK_BOT_TOKEN` |
| **GitHub** (kind `github`) | public profile email (needs `read:user`; the run continues without it) plus commit author addresses | the login itself, and profile links | yes | public repo activity | `GITHUB_TOKEN` |
| **Common Room migration** (kind `commonroom`) | unverified; native links require review | independently splittable account claims | source assertions | REST, MCP or completed bundles; reconciliation required | vault token, OAuth or files |
| **CSV** (kind `csv`) | whatever the spreadsheet holds, and never *verified*: a pasted address is a claim, so it can only ever match an address a source proved (ADR 0008) | whatever columns the catalogue mapping names | the `Avatar URL` column, if there is one | one snapshot; a file has no history | none: a file or a directory path |
| **DEV** (kind `dev`) | none | website, GitHub and Twitter links | yes | organization articles/comments | `DEV_API_KEY` |
| **Stack Overflow** (kind `stackoverflow`) | none | website links | yes | questions/answers for selected tags | optional `STACKEXCHANGE_KEY` |
| **HubSpot piece** (kind `piece:hubspot`) | unverified contact emails | none | none | contact backfill and webhook hydration | customer OAuth app |
| **Reddit piece** (kind `piece:reddit`) | none | subreddit author handles | none | post metadata, backfill and polling | customer OAuth app |
| **PostHog piece** (kind `piece:posthog`) | unverified person properties | distinct IDs | none | person backfill and event polling | personal API key |
| **Zoom piece** (kind `piece:zoom`) | unverified registration and attendee addresses | none | none | webinar or Zoom Events registrations and attendance with one event per webinar or Zoom Event; session attendance for Events and, opt-in, past webinar occurrences; backfill and hourly polling; no registration answers | customer OAuth app |
| **Calendly piece** (kind `piece:calendly`) | unverified invitee addresses | none | none | bookings and cancellations by webhook, backfill walk, one event per scheduled event; no answers | personal access token |
| **YouTube piece** (kind `piece:youtube`) | none — YouTube exposes no address | commenter channel URLs | channel avatars | comments and inline replies on the channel's uploads; backfill and hourly polling; words never stored | customer OAuth app |
| **Typeform piece** (kind `piece:typeform`) | the one email answer the operator names, unverified | none | none | one activity per response by webhook and backfill; no answer text stored | customer OAuth app |
| **Salesforce piece** (kind `piece:salesforce`) | none: sink-only | none | none | none — it writes Contacts, and nothing ingests from it | customer connected app |
| **Segment** (kind `segment`) | none: sink-only | none | none | none — community events and user properties | source write key and Public API token |
| **Mixpanel** (kind `mixpanel`) | none: sink-only | none | none | none — community events and user properties | project token and GDPR OAuth token |
| **PostHog Analytics** (kind `posthog-analytics`) | none: sink-only | none | none | none — community events and user properties | project API key and personal API key |
| **BigQuery** (kind `bigquery`) | none: sink-only | none | none | none — it writes members, organisations and activity tables for BI | service account JSON (vault only) |
| **Amplitude** (kind `amplitude`) | none: sink-only | none | none | none — it sends community activity and user properties | project API key and secret key |
| **Snowflake piece** (kind `piece:snowflake`) | none: sink-only | none | none | none — it writes member, organisation and activity tables | programmatic access token |
| **Postgres piece** (kind `piece:postgres`) | none: sink-only | none | none | none — it writes a members table, and nothing ingests from it | role and password |
| **S3 piece** (kind `piece:s3`) | none: sink-only | none | none | none — it writes gzipped JSONL, and nothing ingests from it | AWS access key |
| **Google Sheets piece** (kind `piece:google-sheets`) | none: sink-only | none | none | none — it writes member and organisation rows keyed on our id, and nothing ingests from it | customer OAuth app |
| **Enrichment** (kind `enrichment`) | verified email or LinkedIn is input only; returned addresses and phones discarded | optional LinkedIn URL | none | capped, cached PDL/Apollo lookups | customer provider API key in the vault |
| **Generic** (kind `generic`) | unverified by default; admin trust dial | mapped profile URLs | mapped URL | push or receive JSON | HMAC or secret URL |
| **Meetup** (kind `meetup`) | none | none | available photos | group events/RSVPs; live API unverified | OAuth or `MEETUP_ACCESS_TOKEN` |
| **Luma** (kind `luma`) | unverified by default; opt-in self-registration trust | none | none | calendar events, registrations and attendance proxies; fake-tested | calendar API key in vault (Luma Plus) |
| **Discord** (kind `discord`) | none | none | yes | joins, text/announcement message metadata, active/archived thread messages and creation | `DISCORD_BOT_TOKEN` |
| **Discourse** (kind `discourse`) | the whole member list, with an admin key — `verified` when the account is activated and not staged | the website slot, the bio, custom user fields, and — uniquely — every login provider the member signed in with, so a "Sign in with GitHub" member links to their GitHub identity **without an address at all** | yes | topics and posts, forum-wide | `DISCOURSE_API_KEY` + `DISCOURSE_API_USERNAME` |
| **Higher Logic Vanilla** (kind `vanilla`) | users and confirmed emails | source profile URLs | yes | discussions, comments and reactions | `VANILLA_API_TOKEN` |
| **Bevy** (kind `bevy`) | unverified addresses when provided | source profiles and scoped SSO | available photos | gated tenant API walker; authenticated webhooks | vault API key and webhook secret |
| **Gainsight Customer Communities** (kind `gainsight-cc`) | unverified user emails | source profiles and scoped SSO | available photos | five topic families, replies and answers | vault client credentials |
| **Gradual** (kind `gradual`) | unverified member emails | source profiles | available photos | four change feeds; 20 documented webhook semantics | vault client credentials |

| **Bettermode** (kind `bettermode`) | members and explicit verification status | source profiles | available photos | GraphQL history and signed live events; historical reaction dates unavailable | vault app credentials |
| **Circle** (kind `circle`) | visible unverified member emails | source profiles | available photos | published posts, comments, events and RSVPs; explicit request budget | vault Admin API token |
| **Flarum** (kind `flarum`) | quiet members; confirmed email only when disclosed | source profiles | available photos | Flarum 1.8 discussions and complete comment pages | vault bound API key |
| **Verint Community** (kind `verint`) | permission-scoped users | source profiles | available photos | Community 13 forums, threads and replies; see acceptance gates | vault API credentials |

The new native community adapters require tenant acceptance before a Common
Room parity claim. Bevy defaults disabled pending an authoritative tenant API
contract; six Gradual event semantics require validated mappings. See
[native connector coverage and setup](docs/native-community-connectors.md) and
[the next four adapters](docs/community-connectors-wave-two.md).

Slack fills `profile.email` only in a compliance/DLP export, which needs a paid
plan and an org-level approval. So on an export-only workspace every duplicate
account lands in the review queue, and the auto-link rate the synthetic fixture
shows — 80.4% of links from the deterministic tier, and verified email alone
50.3% of *every* link — does not materialise. This is the first thing to check when
someone reports poor matching on a Slack-only workspace; it is not the
matcher's weights.

The profile-refs column is worth reading twice, because the obvious reading of
it is wrong. A real export does carry cross-references — 774 LinkedIn ones in
the two communities — but they are almost entirely people pasting
`linkedin.com/in/<someone>` **into channels**, about somebody else: 451 such
links from 336 distinct posters, one of them sharing 37. Only 3 identities of
3,490 put a LinkedIn URL in their own profile, and in those two communities not
one put a GitHub URL anywhere — a third Slack export, developer-facing, turned
up exactly one profile mentioning GitHub in 760. Those mentions are stored as
`xref_mention`, which brings candidates together and can never link them;
treating them as self-claims would merge strangers.

The avatar column is the same shape of trap. Across a Slack + GitHub workspace,
34% of identities carry placeholder art rather than a photograph — but that is
the *blended* figure: on the Slack side alone only 341 of 750 identities have a
real photograph, against 1,040 of 1,384 on GitHub. Hashing the rest would share
a handful of images across an anchor worth +4.0.

`ocmgr connection verify <id>` says so out loud: the export connector warns
when no user in the archive carries an address, and the API connector reports
`details.emailScope: false` when the scope was dropped during install. Both stay
`ok: true` — a workspace can legitimately run without addresses — but the fix is
to run the two Slack connectors together: the export brings years of history,
the API brings the addresses that link it to GitHub. The app manifest that grants
the scope is [deploy/slack-manifest.yaml](deploy/slack-manifest.yaml).

## Self-hosting

Two containers — `postgres:17` and one image that is the API, the CLI and every
connector — with one `.env` beside the compose file. On a clean machine, from
nothing to an instance you have proved works:

```sh
git clone https://github.com/OCMGR/ocmgr.git && cd ocmgr
docker build -t ocmgr:local .

# Write deploy/.env. Safe to re-run: it adds what it does not find and never
# overwrites a value you have set.
docker run --rm -v "$PWD/deploy:/env" --entrypoint ocmgr ocmgr:local \
  doctor --init --out /env/.env --json

docker compose -f deploy/docker-compose.yml up -d
curl -s localhost:3000/healthz                          # {"status":"ok","database":"ok",…}
docker compose -f deploy/docker-compose.yml exec app ocmgr doctor --json
```

The app container migrates before it serves, under a Postgres advisory lock, so
there is no separate migration step and `docker compose pull && docker compose
up -d` is the whole upgrade. `deploy/.env.example` documents every variable the
code reads, one comment each.

Then a workspace and the credential to reach it:

```sh
CF="docker compose -f deploy/docker-compose.yml exec -T app ocmgr"
$CF workspace create --name "My community" --json     # put the id in OCMGR_WORKSPACE
$CF apikey create --name "first" --scopes read,write --json   # the token is printed once
curl -s -H "Authorization: Bearer ocmgr_live_…" localhost:3000/v1/members
```

And a person, if anybody is going to use the web UI. Nobody can invite the first
owner, so the terminal does — it prints a `.signInUrl` (emailed instead when
`SMTP_URL` is set):

```sh
$CF admin user create --email you@example.com --json
```

Everybody after the first is invited from Settings → Members. Sign-in needs
`OCMGR_AUTH_SECRET` and `OCMGR_PUBLIC_URL`, both of which `doctor --init`
writes — the URL defaults to `http://localhost:3000`, which is where the
compose stack answers; pass `--public-url https://…` (or edit `deploy/.env`)
the moment people will type something else. Without both there is no sign-in
surface at all, which is a supported way to run this and what the UI says
instead of showing a form nothing answers.

`ocmgr doctor` is the answer to "is this installed correctly?". It checks
the environment against a schema, Postgres (reachable, ≥16, with `pg_trgm`,
`unaccent` and `pgcrypto`), migrations at head, that `SET ROLE ocmgr_app`
works and cannot bypass row-level security, that every tenant table forces RLS
and has a policy, that the public URL answers its own `/healthz`, that the
GitHub and Slack tokens are ones the vendor still accepts, and that `/data` is
writable. The rest are about who can get in: the signing secret, SMTP, the
cookie's `Secure` flag against the URL's scheme, the `ocmgr_auth` grant
that stands in for the RLS the `auth_*` tables cannot have, whether the
authorization server's signing key can still be read with the secret it was
wrapped under, and `agent_auth` — whether an MCP client could actually complete
an OAuth flow against this instance. It runs every check even after one fails, and `--json` gives one
object per check with `{ok, hint, docs_url}` and a non-zero exit if any failed.

**The worker.** pg-boss (ADR 0003) runs *inside* the app container: the compose
command is `serve --embedded-worker`, so the base stack is still two containers
and one database. Scaling out is a second service on the same image running
`ocmgr worker`, at which point `serve` drops the flag — exactly one process
should reconcile the queue configuration at boot.

**Profiles.** `--profile tls` adds Caddy, which terminates HTTPS and fetches its
own certificate for `OCMGR_PUBLIC_HOST`. `--profile events` adds
[Outpost](https://github.com/hookdeck/outpost) with the Redis and RabbitMQ it
needs, for outbound webhooks and queue destinations (ADR 0017) — and is
optional in a way worth stating: every event is recorded in `outbound_events`
either way, so an install that would rather poll `GET /v1/events` than run the
delivery services is a supported install. [docs/events.md](docs/events.md) is the
page.

**On a VPS.** `deploy/droplet/install.sh` does all of the above on a fresh
Ubuntu 24.04 machine — Docker, ufw, clone, `.env`, up, wait for health — and is
idempotent, so re-running it is also the upgrade:

```sh
curl -fsSL https://raw.githubusercontent.com/OCMGR/ocmgr/main/deploy/droplet/install.sh \
  | sudo bash -s -- --domain ocmgr.example.com --json
```

**Or ask an agent.** `deploy/claude-plugin/` is a Claude Code plugin with seven
skills — `deploy-droplet`, `deploy-local`, `connect-sources`, `connect-sinks`,
`map-source`, `operate`, `community-metrics` — each
written as commands with the command that proves each one worked. "Install
Datum on my droplet" is a complete instruction.

The acceptance criterion for that path is a clean machine to a working
instance in under 15 minutes: compose up, `/healthz`, `doctor --json`, a
workspace, an API key, a contact pushed through `/community/v1` and read back.
`scripts/evidence/selfhost.sh` runs that sequence every 28 days (ADR 0055).

**On Render.** `deploy/render.yaml` is a Blueprint declaring the same image as
an API service, core and pieces workers, and managed Postgres 17 with point-in-time recovery.
[docs/hosting.md](docs/hosting.md) is the page: deploying it, the first sign-in,
a custom domain, what `doctor` reports there, backups, and the runbook for
moving off it again. The hosted instance will live at ocmgr.com; nothing there takes sign-ups
yet, and the Blueprint is the shape, not the product.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Thread tone is available on new activity through a BYO Jev provider, off by default with a separate zero call cap. It retains event labels and keyed hashes, never message words or a person score. See [the tone guide](docs/tone.md).

MCP's [workflow recipes](docs/mcp-events.md#workflow-recipes) cover settled new
members, members going quiet, tagged activity, organisation thresholds and
collecting segment entries for a client-scheduled review.
