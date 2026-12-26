/**
 * The parity matrix: route ↔ CLI ↔ tool.
 *
 * AGENTS.md ground rule 1 says nothing is web-only, and ADR 0019 adds that
 * nothing is tool-only or CLI-only either. This file is what CI checks that
 * against.
 *
 * `apps/api` mounts these routes *from this list*, reading `route` off each
 * tool rather than restating it, and `apps/api/test/parity.test.ts` asserts
 * that every tool has a route which the running app actually answers. So a
 * renamed route moves both columns in one edit, and a new tool with no route
 * fails a test instead of quietly having none.
 *
 * The allowlist is the honest half. A command with no tool is fine when there
 * is a reason — an installer step whose whole job is to be run once at a
 * terminal, or a capability another tool already covers — and the reason is
 * written down here so the next person can see whether it still holds, instead
 * of finding an empty column.
 */
// Field gates stay in shared handlers: inbound payloads need admin; settings
// withhold instance counts; recipient emails need write and reveal auditing.
// Reserved team-tag mutations need admin without raising ordinary tag scopes.
// Hosted ops withholds installation diagnostics. Sink/routing edits stay admin.
import { TOOLS } from './tools.js';

export interface ParityRow {
  tool: string;
  /** The CLI command that covers the same capability. */
  cli: string;
  /** The REST route `apps/api` mounts for it. */
  route: string;
  write: boolean;
}

export const PARITY_MATRIX: ParityRow[] = TOOLS.map((t) => ({
  tool: t.name,
  cli: t.cli,
  route: t.route,
  write: t.write,
}));

export interface AllowlistEntry {
  cli: string;
  reason: string;
}

/**
 * CLI commands with no MCP tool, and why.
 *
 * Everything here is an installer step, an instance-wide operator action
 * against a `DATABASE_URL`, or a command whose capability a tool already
 * covers. A planned tool is not a reason for an exception.
 */
export const CLI_WITHOUT_TOOL: AllowlistEntry[] = [
  {
    cli: 'ocmgr idp client enable',
    reason: 'Convenience form of update_enterprise_client with enabled:true.',
  },
  {
    cli: 'ocmgr idp client disable',
    reason: 'Convenience form of update_enterprise_client with enabled:false.',
  },
  {
    cli: 'ocmgr agents reconnect',
    reason:
      'Alias of admin agent reconnect; both call reconnect_agent through the person-authenticated REST route.',
  },
  {
    cli: 'ocmgr idp trust enable',
    reason: 'Convenience form of update_trusted_issuer with enabled:true.',
  },
  {
    cli: 'ocmgr idp trust disable',
    reason: 'Convenience form of update_trusted_issuer with enabled:false.',
  },
  {
    cli: 'ocmgr workspace list',
    reason:
      'Operator-only instance inventory with database access; a workspace-scoped agent must not enumerate other tenants.',
  },
  {
    cli: 'ocmgr admin user invite',
    reason:
      'Operator-only with database access: an agent must not grant access. The hosted path is Settings → Members; the terminal path is this command.',
  },
  {
    cli: 'ocmgr admin user cancel-invite',
    reason:
      'Operator-only with database access: an agent must not grant access. The hosted path is Settings → Members; the terminal path is this command.',
  },
  {
    cli: 'ocmgr admin user remove',
    reason:
      'Operator-only with database access: an agent must not grant access. The hosted path is Settings → Members; the terminal path is this command.',
  },
  {
    cli: 'ocmgr admin user role',
    reason:
      'Operator-only with database access: an agent must not grant access. The hosted path is Settings → Members; the terminal path is this command.',
  },
  {
    cli: 'ocmgr segments status-add',
    reason:
      'Append convenience for update_segment with append_status; all surfaces append atomically.',
  },
  {
    cli: 'ocmgr organisations refresh-logos',
    reason:
      'Terminal maintenance equivalent of images.organisation_logos; the worker refreshes due images automatically.',
  },
  { cli: 'ocmgr members avatar', reason: 'Binary file download; get_member exposes hasAvatar.' },
  {
    cli: 'ocmgr organisations logo',
    reason: 'Binary file download; get_organisation exposes hasLogo.',
  },
  {
    cli: 'ocmgr links refresh-icons',
    reason:
      'Terminal maintenance equivalent of images.link_icons; the worker fetches due link favicons automatically.',
  },
  {
    cli: 'ocmgr links icon',
    reason: 'Binary file download; list_tracked_links/get_tracked_link expose hasIcon.',
  },
  {
    cli: 'ocmgr sink live-check',
    reason:
      'Release diagnostic run by a terminal operator against sandbox vendor accounts: creates synthetic records outside the graph and prints vendor response evidence. Deliberately not exposed over REST/MCP; ordinary sink verify/test retain parity.',
  },
  {
    cli: 'ocmgr pieces install',
    reason: "Writes pinned packages to the image's data volume; terminal operator access required.",
  },
  {
    cli: 'ocmgr pieces remove',
    reason:
      "Removes an unused package from the image's data volume; terminal operator access required.",
  },
  {
    cli: 'ocmgr connect',
    reason: 'Alias of ocmgr connection connect, covered by connect_connection.',
  },
  {
    cli: 'ocmgr keys status',
    reason:
      'Instance-wide key inventory; requires the operator environment and exposes other workspace counts.',
  },
  {
    cli: 'ocmgr keys rotate-master',
    reason:
      'Instance-wide rotation requires the new master key in the operator process environment.',
  },
  {
    cli: 'ocmgr worker',
    reason:
      'Running the queue is an operator action against a database URL, not a workspace capability — the same argument as `ocmgr serve` and `ocmgr migrate`. What an agent needs from the queue is its *state*, and that is `get_ops_status`, which exists.',
  },
  {
    cli: 'ocmgr jobs ls',
    reason:
      'Individual job rows are the instance’s, not a workspace’s: pg-boss’s table has no tenant column, and a workspace-scoped tool cannot honestly page through jobs that belong to every workspace at once. `get_ops_status` is the aggregate an agent can be given — depth, ages, dead-letter count — and this is the row-level view for whoever holds the database URL.',
  },
  {
    cli: 'ocmgr jobs retry',
    reason:
      'Same boundary as `jobs ls`, and a write: retrying a dead letter re-runs work for whichever workspace’s payload it carries, which is not a thing one tenant’s agent should be able to do to another’s. It is an operator action at a terminal, beside `worker` and `migrate`.',
  },
  {
    cli: 'ocmgr jobs purge',
    reason: 'As `jobs retry`: an instance-wide write over somebody else’s dead letters.',
  },
  {
    cli: 'ocmgr backup',
    reason:
      'A dump of the whole instance, taken with a DATABASE_URL rather than with a workspace credential — the same boundary as `migrate` and `worker`. It reads every workspace at once, which no tenant-scoped tool may do, and it writes a file to the host the process is on, which an agent connected over MCP has no way to fetch. What an agent should be able to see is whether backups are *happening*, and that is `doctor`’s backup_target check plus the manifest beside each dump.',
  },
  {
    cli: 'ocmgr restore',
    reason:
      'The other end of `backup`, and further from a workspace capability than it is: it takes a database URL to write over, spawns pg_restore against it, and needs the private half of the age key — a credential an agent must not be able to ask for and this process would have to hold in memory to use. A restore is also the one moment when being wrong about *which* database is unrecoverable, and no tool call has the context to be sure. What an agent gets instead is `get_ops_status`, which says when the last restore test ran and whether it passed.',
  },
  {
    cli: 'ocmgr restore-test',
    reason:
      'It makes and drops a database on the cluster, which is a CREATEDB privilege no workspace credential has and no tenant transaction could use. It is a scheduled job (`system.backup` runs beside it) and a workflow, not a request; its *result* is instance-wide, and that is what `get_ops_status` reports as `backups.lastRestoreTest`.',
  },
  {
    cli: 'ocmgr migrate',
    reason:
      'Schema migration is an operator action against a database URL, not a workspace capability; an agent runs it through the shell during setup.',
  },
  {
    cli: 'ocmgr doctor',
    reason:
      'It reports on the installation rather than on the graph, and its whole value is that it runs when things are broken — before a workspace exists, before the migrations are applied, when Postgres is unreachable. Those are exactly the conditions under which `ocmgr mcp` cannot start, so a tool would be unavailable whenever it was needed. The live-instance subset is `get_ops_status`, which exists and answers on a running one.',
  },
  {
    cli: 'ocmgr avatars hash',
    reason:
      'A long-running maintenance pass that fetches images; it belongs to the worker in Phase 2, not to an interactive tool call.',
  },
  {
    cli: 'ocmgr match',
    reason:
      'Whole-workspace matching runs for minutes and is a job, not a request; Phase 2 runs it through pg-boss with a status tool.',
  },
  { cli: 'ocmgr profiles rebuild', reason: 'Maintenance job, as `match`.' },
  {
    cli: 'ocmgr organisations rebuild',
    reason:
      'It recomputes the whole organisations aggregate from every observation and connection in a workspace, which is a job rather than a request. The incremental half already runs itself: `recomputeProfiles` refreshes the organisations a member touches, so the only reasons to run this by hand are a bulk load that bypassed the pipeline and a version upgrade that changed the derivation. Phase 2 runs it through pg-boss beside `match` and `profiles rebuild`, with the same status tool.',
  },
  {
    cli: 'ocmgr review export-html',
    reason:
      'Writes an HTML file for a human to open; `get_review_queue` returns the same data to an agent.',
  },
  {
    cli: 'ocmgr spike',
    reason: 'A Phase 0 measurement harness, not a product capability.',
  },
  {
    cli: 'ocmgr mcp',
    reason: 'Starts this server; a tool for it would have to be served by the server it starts.',
  },
  {
    cli: 'ocmgr serve',
    reason:
      'Starts the REST process. Same shape as `mcp`: a tool for it would have to be served by the process it starts, and it is an operator action against a port, not a workspace capability.',
  },
  {
    cli: 'ocmgr admin user reset-two-factor',
    reason:
      'Human sign-in recovery: owner session or local terminal only; an agent must not reset human factors (ADR 0051).',
  },
  {
    cli: 'ocmgr admin user create',
    reason:
      'The bootstrap that hands a fresh install to a human: it makes an address the first owner of a workspace and prints a sign-in link. It has to run where DATABASE_URL is, because there is nobody to authenticate as yet — that is the whole point of it — so a tool for it would need the credential it exists to create. Inviting everybody *after* the first owner is `/auth/organization/invite-member`, which needs a session.',
  },
  {
    cli: 'ocmgr billing status',
    reason:
      'Covered by `workspace_stats.billing`, which returns the same plan, the same dates and the same "may this workspace write" verdict (ADR 0018). The command exists because the *other* half of billing is a browser — a checkout and a customer portal — and somebody at a terminal diagnosing a 402 should not have to open one to find out what the instance thinks. It also answers on an instance with billing off, which is every self-host install, and says so.',
  },
];

export const ALLOWLISTED_CLI = new Set(CLI_WITHOUT_TOOL.map((e) => e.cli));

export interface RouteAllowlistEntry {
  /** `METHOD /path`, as the app mounts it. */
  route: string;
  reason: string;
}

/**
 * HTTP routes with no MCP tool behind them, and why.
 *
 * The parity rule says a *capability* exists on all three surfaces. Everything
 * here is a capability of the credential rather than of the graph: signing in,
 * being a person, and minting the token the other two surfaces are reached
 * with. An agent does not sign in — it presents a key, or (ADR 0009) an OAuth
 * token — so a tool for these would be a tool nothing could call, and a CLI
 * command for a browser flow would be a command with nowhere to put the cookie.
 *
 * The bootstrap that *is* a terminal capability has a command:
 * `ocmgr admin user create` prints a magic link and makes somebody the
 * owner of a workspace, which is how an agent installing an instance hands it
 * over to a human.
 *
 * `apps/api/test/parity.test.ts` checks that every mounted `/v1` and `/auth`
 * route is either bound from a tool or named here, so an additional entry is a
 * decision somebody has to write down rather than a route that quietly appears.
 */
export const REST_WITHOUT_TOOL: RouteAllowlistEntry[] = [
  {
    route: 'GET /metrics',
    reason: 'Operator transport on its own port, like /healthz (ADR 0052 §7).',
  },
  {
    route: 'ALL /auth/scim/v2',
    reason: 'A machine protocol called by the customer’s IdP, managed through the SCIM tools.',
  },
  {
    route: 'POST /auth/sso/start',
    reason: 'Same-origin browser confirmation of SSO initiation; signing-in exception.',
  },
  {
    route: 'GET /auth/sso/start',
    reason: 'Browser OIDC initiation with state cookies; signing-in exception.',
  },
  {
    route: 'GET /auth/sso/lookup',
    reason:
      'Public domain-only sign-in routing; signing-in exception, no address existence lookup.',
  },
  {
    route: 'POST /auth/sign-in/sso',
    reason: 'Browser OIDC sign-in redirect; signing-in exception.',
  },
  {
    route: 'GET /auth/sso/saml2/sp/metadata',
    reason:
      'Public SAML service-provider metadata; configuration is through the owner SSO wrappers.',
  },
  {
    route: 'POST /auth/sso/saml2/sp/acs/{providerId}',
    reason: 'Browser SAML assertion consumer; signing in is the standing parity exception.',
  },
  {
    route: 'GET /auth/sso/callback/{providerId}',
    reason: 'OIDC authorization callback; signing-in exception.',
  },
  {
    route: 'GET /auth/sso/callback',
    reason: 'Shared OIDC authorization callback; signing-in exception.',
  },
  {
    route: 'ALL /mcp/{workspace}/gateway/{slug}',
    reason:
      'Gateway MCP transport, not a capability: carries upstream tools through workspace policy.',
  },
  {
    route: 'GET /.well-known/oauth-protected-resource/mcp/{workspace}/gateway/{slug}',
    reason:
      'Gateway MCP transport, not a capability: carries upstream tools through workspace policy.',
  },
  {
    route: 'GET /connect/gateway/client-metadata.json',
    reason:
      'Public OAuth client metadata fetched by the upstream server; connect_gateway_server supplies the human authorization step.',
  },
  {
    route: 'GET /oauth/clients/posthog.json',
    reason:
      'PostHog fetches the public CIMD client metadata; an agent never calls it. connect_connection provides the consent handoff.',
  },
  {
    route: 'GET /v1/members/{id}/avatar',
    reason:
      'binary image for the web UI; get_member/get_organisation expose `hasAvatar` / `hasLogo`',
  },
  {
    route: 'GET /v1/organisations/{id}/logo',
    reason:
      'binary image for the web UI; get_member/get_organisation expose `hasAvatar` / `hasLogo`',
  },
  {
    route: 'GET /v1/tracked-links/{id}/icon',
    reason:
      'binary image for the web UI (a link target’s favicon, fetched server-side); list_tracked_links/get_tracked_link expose `hasIcon`',
  },
  {
    route: 'GET /connect/enrichment/client-metadata.json',
    reason:
      'Public OAuth client metadata consumed by the enrichment provider authorization server; connect_connection supplies the browser authorization handoff on CLI and MCP.',
  },
  {
    route: 'GET /connect/commonroom/client-metadata.json',
    reason:
      'Public OAuth client metadata consumed by the Common Room authorization server; connection connect supplies the equivalent human handoff on CLI and MCP.',
  },
  {
    route: 'GET /connect/github/start',
    reason:
      "Browser manifest submission for an organisation-owned GitHub App, or a redirect to install the instance's own app; connect_connection returns the human handoff URL.",
  },
  {
    route: 'GET /connect/github/setup',
    reason:
      "GitHub's post-install redirect for the instance's own app (ADR 0026 amendment) spends session-bound single-use state and sends the browser on to GitHub sign-in.",
  },
  {
    route: 'GET /connect/github/callback',
    reason:
      "GitHub's user-authorization callback for the instance's own app checks the signed-in GitHub user can manage the installation before binding it; a browser handoff, not an agent call.",
  },
  {
    route: 'GET /connect/github/manifest',
    reason:
      "GitHub's manifest conversion callback consumes session-bound single-use state and stores returned credentials in the vault.",
  },
  {
    route: 'GET /connect/discord/start',
    reason: 'Browser bot-install redirect; connect_connection returns the same human handoff URL.',
  },
  {
    route: 'GET /connect/discord/callback',
    reason:
      'Session-bound bot-install callback verifies the granted server and claims it for the connection; a browser handoff, not an agent call.',
  },
  {
    route: 'GET /connect/slack/start',
    reason:
      'Browser app-creation confirmation or Slack install redirect; connect_connection is the agent-facing handoff.',
  },
  {
    route: 'POST /connect/slack/manifest',
    reason:
      "Session-bound confirmation creates or updates the user's Slack app; the browser starts from connect_connection's human URL.",
  },
  {
    route: 'GET /connect/slack/callback',
    reason:
      "Slack's OAuth installation callback consumes single-use session-bound state; connect_connection supplies the browser starting point.",
  },
  {
    route: 'POST /webhooks/generic/{connection}',
    reason:
      'Vendor-authenticated intake; push_source_data provides the authenticated client capability.',
  },
  {
    route: 'POST /webhooks/generic/{connection}/{secret}',
    reason:
      'Vendor secret-URL intake for senders without signatures; credentials never enter tool arguments as a URL.',
  },
  {
    route: 'POST /webhooks/generic/{connection}/{secret}/waitlist',
    reason:
      'The marketing site submits one public signup through this secret-URL receiver. Authenticated CLI and MCP clients submit source data through push_source_data.',
  },
  {
    route: 'POST /webhooks/piece/{connection}/{secret}',
    reason:
      'Vendor secret-URL delivery transport, verified before tenant writes; ocmgr ingest imports the same source without putting webhook secrets in tool arguments.',
  },
  {
    route: 'POST /webhooks/github/app',
    reason:
      "The instance's own GitHub App's signed webhook intake, routed by installation ID; GitHub calls it, never an agent.",
  },
  {
    route: 'POST /webhooks/slack/app',
    reason:
      "The instance's own Slack app's signed Events API intake, routed by team ID; Slack calls it, never an agent.",
  },
  {
    route: 'POST /webhooks/hubspot/app',
    reason:
      "The instance's own HubSpot app's v3-signed webhook intake, routed by portal ID; HubSpot calls it, never an agent.",
  },
  {
    route: 'POST /webhooks/{kind}/{connection}',
    reason:
      'Signed GitHub and Slack provider delivery transport, verified before tenant writes; ocmgr ingest provides synchronous import of the same source.',
  },
  {
    route: 'POST /webhooks/{kind}/{connection}/{secret}',
    reason:
      'Circle attendance and Discourse delivery transport, authenticated by a vault-held connection URL secret before tenant writes; connection configuration, webhook preparation, intake inspection and replay have REST/CLI/MCP parity without placing receiver secrets in tool arguments.',
  },
  {
    route: 'GET /l/{slug}',
    reason:
      'A browser redirect (ADR 0046): a tracked link answers 302 to its target with its UTMs and records the click. Links are managed through create_tracked_link and friends, and clicks read through list_link_clicks. On a pool or custom link host the same redirect is served at the root (`/{slug}`), selected by the Host header.',
  },
  {
    route: 'GET /l/{slug}/q',
    reason:
      'The QR form of a tracked-link redirect (ADR 0046): the same 302, recorded with via = qr. get_tracked_link_qr renders the code that encodes it; on a pool or custom host it is `/{slug}/q`.',
  },
  {
    route: 'GET /l/{slug}/{token}',
    reason:
      'A personal tracked-link redirect (ADR 0046): the recipient token minted by mint_link_recipients is looked up by hash, the click recorded as that member, and the token stripped before the 302. On a pool or custom host it is `/{slug}/{token}`.',
  },
  {
    route: 'POST /webhooks/control/sign-in',
    reason:
      'Signed hosted directory sign-in transport (ADR 0049), mounted only with the cell forward secret; not a graph capability or an agent sign-in flow. The terminal sign-in path is ocmgr admin user create.',
  },
  {
    route: 'POST /webhooks/control/app-tenants',
    reason: 'Control-signed internal vendor routing discovery; no user-facing operation.',
  },
  {
    route: 'POST /webhooks/control/sso-domains',
    reason:
      'Signed hosted directory discovery transport (ADR 0050), mounted only with the cell forward secret; not a graph capability or an agent sign-in flow. Operators inspect and sync it with the separate control CLI.',
  },
  {
    route: 'POST /webhooks/polar',
    reason:
      'Signed Polar billing delivery transport, present only for hosted billing; workspace_stats and billing status expose its result.',
  },
  {
    route: 'GET /connect/{kind}/start',
    reason: 'Browser authorization redirect; connect_connection supplies this URL.',
  },
  {
    route: 'GET /connect/{kind}/callback',
    reason:
      'Provider redirect with single-use state bound to the initiating admin session; no agent can complete the browser callback.',
  },
  {
    route: 'POST /auth/two-factor/reset',
    reason:
      'Human owner sign-in recovery only, with ocmgr admin user reset-two-factor as the terminal path (ADR 0051).',
  },
  {
    route: 'GET /auth/context',
    reason:
      'The sign-in page reads it before anything has authenticated, to know which buttons to draw and whether this browser already has a session. There is no agent equivalent of "which browser is this", and the workspace list it carries is `listMemberships`, which an agent reads through `list_my_workspaces` for the person behind its connection.',
  },
  {
    route: 'GET /auth/avatar/{userId}',
    reason:
      "A signed-in person's own photo, as the app's header draws it, for them and for teammates who can read a shared workspace’s member list. It is account-level rather than a fact about the community graph, so it has no workspace to bind a tool to; an agent identifies a person by name and role through list_workspace_users.",
  },
  {
    route: 'POST /auth/avatar',
    reason:
      'Uploading your own photo from the Account page: a browser file picker with a session cookie, about the person signed in rather than the workspace. An agent acts for a workspace, not as somebody choosing their own face.',
  },
  {
    route: 'POST /auth/avatar/initials',
    reason:
      "The Account page's 'Use initials' button: the signed-in person turning found photos off for themselves. Account-level and session-only, like uploading.",
  },
  {
    route: 'DELETE /auth/avatar',
    reason:
      "The Account page's 'Remove' button: the signed-in person dropping an upload or the initials choice so Datum looks for their photo again. Account-level and session-only, like uploading.",
  },
  {
    route: 'ALL /auth/*',
    reason:
      'Better Auth: magic link, GitHub, Slack and passkey sign-in (a WebAuthn ceremony needs a browser authenticator), session-only invitations, cancellations, member removal and role changes (an agent must not grant access), and the OAuth 2.1 authorization server the hosted MCP endpoint is a resource of (ADR 0009), including JWT bearer (urn:ietf:params:oauth:grant-type:jwt-bearer) and token exchange (urn:ietf:params:oauth:grant-type:token-exchange) at the existing token endpoint (ADR 0056) — `/auth/oauth2/{authorize,token,register,consent,userinfo,introspect,revoke}` and `/auth/jwks`. A browser flow with redirects and cookies, none of which an MCP client or a terminal can complete; the agent-facing half of it is a protocol a client drives, not a capability a person asks for. The terminal path to the same outcome is `ocmgr admin user create`, which prints a link and makes the person an owner.',
  },
  {
    route: 'GET /auth/oauth/connectors',
    reason:
      'Browser session variant of list_agent_connections; the agent and CLI equivalents use /v1/agent-connections.',
  },
  {
    route: 'POST /auth/oauth/connectors/revoke',
    reason:
      'Browser session variant, including members disconnecting their own grants. The admin agent equivalent is disconnect_agent at /v1/agent-connections/disconnect.',
  },
  {
    route: 'POST /v1/billing/checkout',
    reason:
      'It returns a URL to a page with a card form on it (ADR 0018). An agent has no browser and no card, and a tool whose only honest output is "ask a human to open this" is a sentence in the documentation rather than a capability. The read half — what this workspace is paying for and whether it may write — *is* on all three surfaces, as `workspace_stats.billing`, `GET /v1/stats` and `ocmgr billing status`. There is no CLI command either, for the same reason and one more: the checkout is scoped to the person who opens it, and a terminal has nowhere to put them.',
  },
  {
    route: 'POST /v1/billing/portal',
    reason:
      'The same, in the other direction: a one-time link into Polar\u2019s customer portal, where the card, the invoices and the cancel button are. There is deliberately no ocmgr screen for any of those — the moment one exists this repository is handling card details, which is the whole reason a Merchant of Record was chosen (ADR 0018).',
  },
];

export const ALLOWLISTED_ROUTES = new Set(REST_WITHOUT_TOOL.map((e) => e.route));

export interface ParityReport {
  /** Tools whose `cli` command does not exist in the binary. */
  toolsWithoutCli: string[];
  /** CLI commands with neither a tool nor an allowlist entry. */
  cliWithoutTool: string[];
}

/** Compare the matrix against the commands a built CLI actually exposes. */
export function checkParity(cliCommands: readonly string[]): ParityReport {
  const available = new Set(cliCommands);
  const covered = new Set(PARITY_MATRIX.map((r) => r.cli));
  return {
    toolsWithoutCli: PARITY_MATRIX.filter((r) => !available.has(r.cli)).map((r) => r.tool),
    cliWithoutTool: cliCommands.filter((c) => !covered.has(c) && !ALLOWLISTED_CLI.has(c)),
  };
}

/** Protocol methods are not tools; their admin counterparts retain three-surface parity. */
export const PROTOCOL_WITHOUT_TOOL = {
  'server/discover': 'Hosted MCP capability discovery, not a user tool.',
  'events/list':
    'MCP Events discovery; list_event_triggers exposes the same catalogue to operators.',
  'events/subscribe':
    'Authenticated MCP webhook lifecycle with a client-supplied signing secret, not a tool.',
  'events/unsubscribe':
    'MCP webhook lifecycle keyed by the caller; cancel_event_subscription is the owner administrative counterpart.',
} as const;
