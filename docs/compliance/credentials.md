# Credential inventory — names only

Never enter values, fragments, hashes of secrets, private-key material or token
examples here. `rotated:` records a date after verification, not a value or an
unverified claim. Owner roles must be assigned to people in the approved
[access policy](policies/access-control.md). Codex/Claude personal tokens are not
system credentials and are out of scope.

Doctor has no secret annotations; the test covers all EnvSchema variables except
explicit public configuration, plus every connector input marked secret. Client
IDs and provider usernames are included conservatively because the connection
contract stores them as secrets. Per-connection provider permissions come from
`ocmgr connection setup <kind> --json`, not an invented common scope.

| Credential name | Owner | Where it lives | Scope | Rotation procedure | rotated: |
|---|---|---|---|---|---|
| `OCMGR_BARMAN_CATALOG_URL` | Instance owner | Protected runtime environment / Fly secret on the cell worker only | Tigris ReadOnly key scoped to one archive bucket; list barman catalog prefixes and read backup.info; never reuse the database archive writer | Issue a replacement ReadOnly key, import the URL without printing it, restart worker, verify catalog gauges, revoke old key; never log URL or components | TODO(owner) |
| `OTEL_EXPORTER_OTLP_HEADERS` | Instance owner | Protected runtime environment / Fly app secret | Authentication to the operator-selected OTLP metrics/traces backend; hosted cells use a distinct Grafana Cloud access-policy token per cell, stack-scoped to traces:write only, shared by app/core/pieces parents (never children) | Issue a replacement backend credential, update headers, restart serve/worker, verify export, revoke the old credential; revoke one cell's token to cut it off independently; never print header values | TODO(owner) |
| `GRAFANA_TOKEN` | Instance owner | Operator environment only, never a Fly app secret or app runtime | Grafana Cloud service account `grafana-apply` in the OCMGR stack, Admin role (Editor cannot create data sources); used only by ocmgr-internal's `scripts/grafana-apply.mjs` to upsert the data source, folder, dashboards, alert rules and contact point | Create a new service-account token in Grafana, re-run grafana-apply with it, delete the old token | TODO(owner) |
| `FLY_PROMETHEUS_TOKEN` | Instance owner | Grafana data source secure JSON (encrypted by Grafana); operator environment only while running grafana-apply | `fly tokens create readonly` for the OCMGR org: read-only org access including Prometheus queries; cannot deploy or read secrets | `fly tokens create readonly --org "$FLY_ORG" --name grafana-prometheus`, re-run grafana-apply, then revoke the old token with `fly tokens revoke <id>` (list with `fly tokens list`) | TODO(owner) |
| `auth_scim_managed_credential.token_digest` | Workspace owner | Auth table HMAC-SHA256 digest only; hash key derived with HKDF-SHA256 from OCMGR_AUTH_SECRET | IdP SCIM Users and Groups in one workspace; expires after 365 days by default (30–730 allowed) | Token shown once. Rotate with seven-day overlap or revoke immediately in Security or `ocmgr sso scim`; auth-secret rotation invalidates all tokens; never log | TODO(owner) |
| `bigquery.serviceAccountJson` | Workspace owner | Encrypted connection vault only; access token in process memory only | Dataset roles/bigquery.dataEditor and project roles/bigquery.jobUser | Replace the service account key in the vault, verify all sinks, then revoke the old key | TODO(owner) |
| `slack.tightknitApiKey` | Workspace owner | Connection vault only | Tightknit feed and post reads | [Provider rotation](#provider-credentials) | TODO(owner) |
| `luma.apiKey` | Workspace owner | Connection vault only | Calendar API (Luma Plus) | [Provider rotation](#provider-credentials) | TODO(owner) |
| `luma.webhookSecret` | Workspace owner | Connection vault only | Luma webhook HMAC verification | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DATABASE_URL` | Instance owner | Fly app secrets / protected self-host environment | Core database login; role grants constrain use | [Database password](#database-password) | TODO(owner) |
| `OCMGR_DRILL_POOLED_URL` | Instance owner | Operator environment only, never app runtime | Scratch provider pooled database login; compatibility script checks connectivity only | Rotate with the scratch database credential; unset after the MPG drill | TODO(owner) |
| `OCMGR_MASTER_KEYS` | Instance owner | Fly app secrets / protected self-host environment | Wrap workspace DEKs; separate offline recovery copy | [Master-key rotation](../hosting.md#rotating-credential-encryption-keys) | TODO(owner) |
| `OCMGR_HOOKDECK_API_KEY` | Instance owner | Fly app secrets / protected self-host environment | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `OCMGR_AUTH_SECRET` | Instance owner | Fly app secrets / protected self-host environment | Instance sessions and encrypted signing material | [Auth-secret recovery](#auth-secret) | TODO(owner) |
| `auth_oauth_client.client_secret` (enterprise registration) | Workspace owner | SHA-256 UTF-8, unpadded base64url in the restricted auth table, matching Better Auth hashed storage; dcs_ plaintext returned only on add/rotate, never in audits or reads | Only configured enterprise grants in the registered workspace, subject to live issuer/member policy | `ocmgr idp client rotate-secret` or POST `/v1/idp/clients/{id}/rotate-secret` replaces the hash immediately; disable/remove revokes enterprise tokens; hosted MCP withholds issuance | TODO(owner) |
| `SMTP_URL` | Instance owner | Fly app secrets / protected self-host environment | Send sign-in mail; may contain SMTP credentials | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GITHUB_OAUTH_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GITHUB_OAUTH_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `OCMGR_GITHUB_APP_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Public app identifier of the instance GitHub App | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_GITHUB_APP_SLUG` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Public app slug of the instance GitHub App | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_GITHUB_APP_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Instance GitHub App user authorisation during Connect | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_GITHUB_APP_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Instance GitHub App user authorisation during Connect | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_GITHUB_APP_PRIVATE_KEY` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Installation tokens for every installation of the instance GitHub App; read-only app permissions | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_GITHUB_APP_WEBHOOK_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Verifies deliveries to /webhooks/github/app | [Provider rotation](#provider-credentials); rotating the private key keeps connections, rotating `OCMGR_AUTH_SECRET` needs each GitHub connection reconnected | TODO(owner) |
| `OCMGR_SLACK_APP_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Public app identifier of the instance Slack app; refuses events for another app | [Provider rotation](#provider-credentials); rotating the client or signing secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each Slack connection reconnected | TODO(owner) |
| `OCMGR_SLACK_APP_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Instance Slack app installation during Connect | [Provider rotation](#provider-credentials); rotating the client or signing secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each Slack connection reconnected | TODO(owner) |
| `OCMGR_SLACK_APP_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Exchanges the install code for each workspace's bot token | [Provider rotation](#provider-credentials); rotating the client or signing secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each Slack connection reconnected | TODO(owner) |
| `OCMGR_SLACK_APP_SIGNING_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Verifies deliveries to /webhooks/slack/app | [Provider rotation](#provider-credentials); rotating the client or signing secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each Slack connection reconnected | TODO(owner) |
| `OCMGR_HUBSPOT_APP_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Public app identifier of the instance HubSpot app; refuses webhook events for another app | [Provider rotation](#provider-credentials); rotating the client secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each HubSpot connection reconnected | TODO(owner) |
| `OCMGR_HUBSPOT_APP_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Instance HubSpot app authorisation during Connect and token refresh | [Provider rotation](#provider-credentials); rotating the client secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each HubSpot connection reconnected | TODO(owner) |
| `OCMGR_HUBSPOT_APP_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Exchanges and refreshes each account's tokens; verifies deliveries to /webhooks/hubspot/app | [Provider rotation](#provider-credentials); rotating the client secret keeps connections, rotating `OCMGR_AUTH_SECRET` needs each HubSpot connection reconnected | TODO(owner) |
| `OCMGR_TYPEFORM_APP_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Instance Typeform app authorisation and token refresh; also the grant's app identifier | [Provider rotation](#provider-credentials); changing the client ID or `OCMGR_AUTH_SECRET` requires reconnection | TODO(owner) |
| `OCMGR_TYPEFORM_APP_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment; never a workspace vault | Exchanges and refreshes Typeform tokens; never supplied to the piece runtime | [Provider rotation](#provider-credentials); rotating the client secret keeps connections | TODO(owner) |
| `OCMGR_DISCORD_APP_ID` | Instance owner | Protected instance environment; never a workspace vault | Discord application identifier and guild-bound grant | [Provider rotation](#provider-credentials); changing it requires reconnection | TODO(owner) |
| `OCMGR_DISCORD_APP_CLIENT_SECRET` | Instance owner | Protected instance environment; never a workspace vault | Exchanges the server install code; never sent to the connector runtime | [Provider rotation](#provider-credentials) | TODO(owner) |
| `OCMGR_DISCORD_APP_BOT_TOKEN` | Instance owner | Protected instance environment; never a workspace vault | Shared bot reads only after guild grant validation on each call | [Provider rotation](#provider-credentials); reset the bot token in Discord and update the environment | TODO(owner) |
| `OCMGR_CALENDLY_APP_CLIENT_ID` | Instance owner | Protected instance environment; never a workspace vault | Calendly authorization and refresh; grant app identifier | [Provider rotation](#provider-credentials); changing it requires reconnection | TODO(owner) |
| `OCMGR_CALENDLY_APP_CLIENT_SECRET` | Instance owner | Protected instance environment; never a workspace vault | Basic authentication for token exchange and refresh; never supplied to the piece runtime | [Provider rotation](#provider-credentials) | TODO(owner) |
| `OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY` | Instance owner | Protected instance environment; never a workspace vault | Gateway signature verification for Calendly instance connections with valid grants; never supplied to the piece runtime | [Provider rotation](#provider-credentials); rotate with the provider app key | TODO(owner) |
| `SLACK_OAUTH_CLIENT_ID` | Instance owner | Fly app secrets / protected self-host environment | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `SLACK_OAUTH_CLIENT_SECRET` | Instance owner | Fly app secrets / protected self-host environment | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GRADUAL_CLIENT_ID` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GRADUAL_CLIENT_SECRET` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GRADUAL_WEBHOOK_SECRET` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `VANILLA_API_TOKEN` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `VANILLA_WEBHOOK_SECRET` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DEV_API_KEY` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `STACKEXCHANGE_KEY` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `MEETUP_ACCESS_TOKEN` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DISCORD_BOT_TOKEN` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `GITHUB_TOKEN` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `SLACK_BOT_TOKEN` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `SLACK_SIGNING_SECRET` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DISCOURSE_API_KEY` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DISCOURSE_API_USERNAME` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `DISCOURSE_WEBHOOK_SECRET` | Workspace owner (environment fallback: instance owner) | Connection vault first; protected environment fallback, local-operator only unless `OCMGR_ENV_CREDENTIALS=1` | Only the configured provider account and selected community | [Provider rotation](#provider-credentials) | TODO(owner) |
| `AWS_ACCESS_KEY_ID` | Instance owner | Fly app secrets / protected self-host environment | Backup bucket/prefix only; temporary session token when used | [Backup credentials](#backup-credentials) | TODO(owner) |
| `AWS_SECRET_ACCESS_KEY` | Instance owner | Fly app secrets / protected self-host environment | Backup bucket/prefix only; temporary session token when used | [Backup credentials](#backup-credentials) | TODO(owner) |
| `AWS_SESSION_TOKEN` | Instance owner | Fly app secrets / protected self-host environment | Backup bucket/prefix only; temporary session token when used | [Backup credentials](#backup-credentials) | TODO(owner) |
| `OCMGR_BACKUP_PRIVKEY` | Instance owner | Offline owner password manager / isolated restore environment only | Decrypt retained age backups | [Backup credentials](#backup-credentials) | TODO(owner) |
| `OUTPOST_API_KEY` | Instance owner | Fly app secrets / protected self-host environment | Private delivery service / restricted Outpost schema | [Outpost rotation](#outpost) | TODO(owner) |
| `OUTPOST_POSTGRES_PASSWORD` | Instance owner | Fly app secrets / protected self-host environment | Private delivery service / restricted Outpost schema | [Outpost rotation](#outpost) | TODO(owner) |
| `POLAR_PRODUCT_STARTER` | Hosted owner | Hosted app secrets | Polar product identifier; no access authority | [Polar rotation](#polar) | TODO(owner) |
| `POLAR_PRODUCT_PRO` | Hosted owner | Hosted app secrets | Polar product identifier; no access authority | [Polar rotation](#polar) | TODO(owner) |
| `POLAR_METER_EVENTS_IN` | Hosted owner | Hosted app secrets | Polar meter identifier; no access authority | [Polar rotation](#polar) | TODO(owner) |
| `POLAR_METER_EVENTS_OUT` | Hosted owner | Hosted app secrets | Polar meter identifier; no access authority | [Polar rotation](#polar) | TODO(owner) |
| `POLAR_ACCESS_TOKEN` | Instance owner | Fly app secrets / protected self-host environment | Billing organisation API or webhook signature | [Provider rotation](#provider-credentials) | TODO(owner) |
| `POLAR_WEBHOOK_SECRET` | Instance owner | Fly app secrets / protected self-host environment | Billing organisation API or webhook signature | [Provider rotation](#provider-credentials) | TODO(owner) |
| `OCMGR_POLAR_FORWARD_SECRET` | Hosted operator | Cell environment; encrypted control database copy | Authenticate control-to-cell billing and vendor deliveries, sign-in and routing discovery requests | Control rotation (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `GITHUB_APP_WEBHOOK_SECRET` | Hosted operator | Control environment | Verify shared GitHub App deliveries before encrypted storage | Rotate in GitHub and control together; relay (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `SLACK_APP_SIGNING_SECRET` | Hosted operator | Control environment | Verify shared Slack Events API deliveries | Rotate in Slack and control together; relay (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `SLACK_APP_ID` | Hosted operator | Control environment; public identifier | Bind Slack deliveries to the registered app; not a secret | Update alongside app registration; relay (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `HUBSPOT_APP_CLIENT_SECRET` | Hosted operator | Control environment | Verify shared HubSpot v3 webhooks | Rotate in HubSpot and control together; relay (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `OCMGR_CONTROL_KEY` | Hosted operator | Control environment only; separate protected key backup | Encrypt control forwarding secrets and pending transport; hash rate-limit keys | Control rotation (ocmgr-internal `docs/control-plane.md`) | TODO(owner) |
| `TYPESAFE_API_KEY` | Instance owner | Fly app secrets / protected self-host environment; never a tenant credential | TypeSafe model verification, shadow judgments and thread tone for enabled workspaces | [Provider rotation](#provider-credentials) | 2026-10-02 |
| `POSTGRES_PASSWORD` | Instance owner | Postgres secret; protected owner recovery storage | Database role password; must agree with DATABASE_URL | [Database password](#database-password) | TODO(owner) |
| `OUTPOST_JWT_SECRET` | Instance owner | Outpost app secrets / protected events bootstrap state | Delivery only; database URL uses restricted role | [Outpost rotation](#outpost) | TODO(owner) |
| `OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT` | Instance owner | Fly secret on the cell's Outpost app only | Opt-in Grafana Cloud OTLP gateway base URL for delivery metrics; not itself an authentication token | Update with the headers secret, verify metrics in Explore; unset both to disable export | TODO(owner) |
| `OUTPOST_OTEL_EXPORTER_OTLP_HEADERS` | Instance owner | Fly secret on the cell's Outpost app only | Per-cell Grafana Cloud access-policy token scoped to metrics:write only, encoded as OTLP headers; never shared with application tracing | Issue replacement, update secret, verify delivery metrics in Explore, revoke old token; unset both Outpost OTLP secrets to disable export; never print values | TODO(owner) |
| `OUTPOST_AES_SECRET` | Instance owner | Outpost app secrets / protected events bootstrap state | Delivery only; database URL uses restricted role | [Outpost rotation](#outpost) | TODO(owner) |
| `OUTPOST_REDIS_PASSWORD` | Instance owner | Outpost app secrets / protected events bootstrap state | Delivery only; database URL uses restricted role | [Outpost rotation](#outpost) | TODO(owner) |
| `OUTPOST_RABBITMQ_PASSWORD` | Instance owner | Outpost app secrets / protected events bootstrap state | Delivery only; database URL uses restricted role | [Outpost rotation](#outpost) | TODO(owner) |
| `OUTPOST_POSTGRES_URL` | Instance owner | Outpost app secrets / protected events bootstrap state | Delivery only; database URL uses restricted role | [Outpost rotation](#outpost) | TODO(owner) |
| `API_KEY` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `API_JWT_SECRET` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `AES_ENCRYPTION_SECRET` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `REDISCLI_AUTH` | Instance owner | Operator environment for the read-only tenant case report; alias of existing Redis password | Redis SCAN, HGET id and HLEN; prefer a read-only Redis ACL user | [Outpost rotation](#outpost) | TODO(owner) |
| `REDIS_PASSWORD` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `RABBITMQ_SERVER_URL` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `RABBITMQ_DEFAULT_PASS` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `POSTGRES_URL` | Instance owner | Fly events apps; aliases of OUTPOST credentials | Delivery, broker or restricted log-retention role only | [Outpost rotation](#outpost) | TODO(owner) |
| `PGPASSWORD` | Instance owner | Fly events apps and control backup job | Restricted log-retention role or read-only control backup login | [Outpost rotation](#outpost), [Backup credentials](#backup-credentials) | TODO(owner) |
| `CONTROL_BACKUP_PUBKEY` | Hosted operator | Control backup job's Fly secrets | Public half of the control backup age key; the private half stays offline in the password manager | [Backup credentials](#backup-credentials) | TODO(owner) |
| `ACCESS_TOKEN` | Instance owner | Separate Fly log-shipper secret | Fly read-only personal token for organisation log subscription; broader than app deploy token | [Log shipper rotation](#log-shipper) | TODO(owner) |
| `LOKI_URL` | Instance owner | Separate Fly log-shipper secret | Approved Grafana Cloud Loki endpoint (the OCMGR EU stack); routing only | [Log shipper rotation](#log-shipper) | TODO(owner) |
| `LOKI_USERNAME` | Instance owner | Separate Fly log-shipper secret | Grafana Cloud Loki user number; routing only, paired with LOKI_PASSWORD | [Log shipper rotation](#log-shipper) | TODO(owner) |
| `LOKI_PASSWORD` | Instance owner | Separate Fly log-shipper secret | Grafana Cloud access-policy token, stack-scoped to logs:write only; cannot read logs | [Log shipper rotation](#log-shipper) | TODO(owner) |
| `enrichment.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `enrichment.clientId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `enrichment.clientSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `generic.secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.app_id` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.client_id` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.client_secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.webhook_secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.pem` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `github.token` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected installation repositories / org; token scopes per GitHub setup | [Connection rotation](#connection-vault) | TODO(owner) |
| `slack.configToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Customer-owned Slack app setup or webhook verification | [Connection rotation](#connection-vault) | TODO(owner) |
| `slack.clientId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Customer-owned Slack app setup or webhook verification | [Connection rotation](#connection-vault) | TODO(owner) |
| `slack.clientSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Customer-owned Slack app setup or webhook verification | [Connection rotation](#connection-vault) | TODO(owner) |
| `slack.token` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Workspace bot reads plus chat:write and im:write for team notifications | [Connection rotation](#connection-vault) | TODO(owner) |
| `slack.signingSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Customer-owned Slack app setup or webhook verification | [Connection rotation](#connection-vault) | TODO(owner) |
| `commonroom.apiToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `discourse.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `discourse.apiUsername` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `discourse.webhookSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `vanilla.apiToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `vanilla.webhookSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `bevy.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `bevy.webhookSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gainsight-cc.clientId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gainsight-cc.clientSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gainsight-cc.webhookUsername` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gainsight-cc.webhookSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gradual.clientId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gradual.clientSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `gradual.webhookSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `bettermode.clientId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `bettermode.clientSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `bettermode.signingSecret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `circle.secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Optional random attendance receiver URL secret, at least 32 characters; only configured event workflows. Rotate with connection credentials and update each Circle workflow URL. | [Connection rotation](#connection-vault) | TODO(owner) |
| `circle.token` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `circle.headlessAuthToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Optional broad Headless Auth token; OCMGR mints transient member access for one configured admin only, selected course reads and explicitly selected community chat space metadata; no inbox enumeration or per-member impersonation; no refresh token retained | [Connection rotation](#connection-vault) | TODO(owner) |
| `flarum.token` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `verint.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `verint.apiUsername` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `stackoverflow.key` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `dev.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `discord.token` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `meetup.accessToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | This connection only; provider permissions per setup descriptor | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:hubspot.secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:posthog.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:calendly.apiKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:calendly.secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Inbound gateway URL segment for this connection; compared in constant time, redacted from logs | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:calendly.webhookSigningKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | HMAC key for the vendor webhook signature; sent only in the subscription request body, never in a URL | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:typeform.secret` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Inbound gateway URL segment for this connection; compared in constant time, redacted from logs | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:typeform.webhookSigningKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | HMAC key for the vendor webhook signature; sent only in the subscription request body, never in a URL | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:postgres.user` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:postgres.password` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:s3.accessKeyId` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:s3.secretAccessKey` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:snowflake.programmaticAccessToken` | Workspace owner | Encrypted connections.credentials_enc via packages/vault | Role-restricted SQL API: selected warehouse, database, schema and sink tables | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:snowflake.username` | Workspace owner (legacy, unused) | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `piece:snowflake.password` | Workspace owner (legacy, unused) | Encrypted connections.credentials_enc via packages/vault | Selected CRM/warehouse or source; mapped actions only, no core database access | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection OAuth / webhook.clientId` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection OAuth / webhook.clientSecret` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection OAuth / webhook.accessToken` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection OAuth / webhook.refreshToken` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection OAuth / webhook.webhookSecret` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `connection webhook.hookdeckDeliveryToken` | Workspace owner | Encrypted connection vault; copied to the route's Hookdeck destination authentication or cell transformation environment | One prepared gateway route; does not replace provider authentication | [Gateway delivery rotation](../hookdeck.md#rotate-a-gateway-delivery-credential) | TODO(owner) |
| `connection webhook.hookdeckState.pendingDeliveryToken.token` | Workspace owner | Encrypted connection vault, nested gateway state | One recoverable rotation candidate bound to the same receiver and gateway route; removed on promotion | [Gateway delivery rotation](../hookdeck.md#rotate-a-gateway-delivery-credential) | TODO(owner) |
| `connection OAuth / webhook.hookdeckToken` | Workspace owner | Encrypted connection vault | Selected provider and connection; includes auto-enriched OAuth setup fields | [Connection rotation](#connection-vault) | TODO(owner) |
| `state binding / PKCE verifier` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `workspace DEK` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `auth signing private key` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `auth sessions / OAuth refresh and access tokens` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `API key bearer token` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `destination credentials / signingSecret / previousSecret` | Workspace owner; instance owner for auth signing key | Vault/auth store or Outpost; API keys stored hashed | Workspace/API scopes or configured downstream destination only | [Issued credentials](#issued-credentials) | TODO(owner) |
| `MCP Events delivery.secret` | Subscribing agent | Transient in OCMGR; encrypted by Outpost | One subscription destination | [MCP Events](../mcp-events.md) | TODO(owner) |

| `ephemeral_refs.value_enc` | Workspace owner | Workspace vault, tenant DEK and row-bound AAD; keyed deduplication hash, refreshed by DEK rotation | Resolve a 24-hour email/phone reference back to its originating gateway | Expiry sweep and matching member erasure delete rows; workspace vault rotation re-encrypts them | TODO(owner) |
| `gateway.oauth_credentials` | Workspace owner | Workspace vault: gateway_servers.credentials_enc, tenant DEK and row-bound AAD; OAuth clientId/clientSecret, mcp_tokens and grant metadata; never logged or returned | Authorize calls to the configured MCP server | Replace through update_gateway_server, then connect_gateway_server; soft deletion clears ciphertext; revoke the old grant at the provider | TODO(owner) |
| `claude_routine.token` | Workspace owner | Workspace vault: routine_destinations.token_enc, encrypted with tenant DEK and row-bound AAD; write-only; never logged or sent to Outpost | Fire one Claude routine only | Regenerate in Claude, then update_destination with credentials.token; old token is revoked immediately | TODO(owner) |

## Provider credentials

The accountable owner issues a replacement in the provider console with the same
or narrower permissions, installs it through protected environment/secret input,
restarts affected processes, runs `ocmgr doctor --json` and
`ocmgr connection verify <connection-id> --json`, then revokes the previous
credential. Webhook secrets must be changed at sender and receiver together.
For sign-in apps verify a fresh login; for billing verify doctor’s billing check
and a provider test webhook. [Connector setup](../connectors.md),
[billing](../billing.md), [sign-in](../setup.md#signing-in).

## Connection vault

Use the connector’s setup descriptor and [connection setup](../connectors.md).
Replace credentials with `ocmgr connection update <connection-id> --secret-file
<protected-file> --json`; for
OAuth, repeat the owner browser authorization from the connection flow.
Run `ocmgr connection verify <connection-id> --json`, check worker progress,
then revoke superseded provider tokens. The protected file stays outside this
repository and is removed under the owner’s secret-handling procedure.
A workspace DEK rotation re-encrypts values; it does not revoke provider tokens.

New Calendly and Typeform connections generate independent random URL and
webhook signing secrets; new HubSpot connections generate a URL secret.
These values go straight into the connection vault. Explicitly supplied values
are preserved, and editing a connection never regenerates them automatically.

## Database password

Fly flex provisioning keeps the generated `ocmgr` owner password in private
`secrets.json` (`password`) and stages only that owner's `DATABASE_URL` on web
and workers. The generated cluster administrator credential is stored separately
as `postgresAdminPassword` in the same protected state and in the private create
receipt; it is used only for bootstrap/recovery, never staged on applications.
Keep encrypted recovery copies under the owner's secret-store policy. These
are local provisioning fields, not new runtime environment variables. Changing
an owner password requires updating its saved state and every consuming app;
rerunning preparation is not a rotation operation. Retire obsolete private
receipts under the same credential-retention policy after rotation.

Change the login password on the existing database using a secure administrative
session. Updating POSTGRES_PASSWORD alone does not change an existing Postgres
volume. Stage the matching DATABASE_URL in every authorized API/worker process,
restart together, then run `ocmgr doctor --json`. Retain an approved rollback
path during the maintenance window; never put a password in a command history.

## Auth secret

Back up the current OCMGR_AUTH_SECRET separately first. Replacing it can invalidate
sessions and make existing encrypted auth_jwks and OIDC client secrets unreadable.
Re-enter SSO client secrets if the old auth secret cannot be recovered. Use the
[signing-key doctor check](../../packages/cli/src/doctor/checks.ts) recovery
procedure with owner approval of reauthentication before a coordinated restart.
Run `ocmgr doctor --json`, verify a fresh sign-in and reconnect an agent.
This is not routine random replacement of an environment variable.

## Backup credentials

The hosted control plane's backup job has its own bucket key, read-only
database login (`PGPASSWORD` for `control_backup`) and age recipient; rotate
them through the control plane runbook (ocmgr-internal `docs/control-plane.md`), verify a
new successful job run and prove a restore before revoking the old credential.
The product command below does not back up the control database.
Issue a new bucket-scoped access key/session credential, update only the backup
worker, run `ocmgr backup --json` and a restore drill, then revoke the old
provider credential. Replace the age recipient for future dumps only after
securing its private key offline; keep old private and master keys until every
backup needing them expires. [Backup and restore runbook](../hosting.md#backups).

## Outpost

Owner bootstrap and secret aliases (ocmgr-internal `docs/hosted-fly-ops.md`)
and [delivery rotation](../events.md) define the deployed service. Rotate the API
key on core and Outpost together; JWT changes invalidate portal sessions.
Change Redis/broker/database passwords on the actual service and every consumer,
then verify Outpost health and `ocmgr doctor --json`. For the restricted Postgres
password the core migration boot applies OUTPOST_POSTGRES_PASSWORD.
Do not blindly replace the AES key: it decrypts stored destination credentials;
use an upstream-supported re-encryption/re-provision procedure and test recovery.
Bootstrap is idempotent provisioning, not a rotation command.

## Log shipper

The owner replaces ACCESS_TOKEN with a Fly read-only token and LOKI_PASSWORD
with a new logs:write-only Grafana Cloud access-policy token through the Fly
secret store, restarts only the shipper and verifies that new lines arrive in
the stack's Loki before revoking previous credentials. LOKI_URL and
LOKI_USERNAME are secret configuration because they name the destination
stack. Hosting (ocmgr-internal `docs/hosted-fly-ops.md`).

## Issued credentials

API keys: issue a replacement with the same or fewer scopes, update the consumer,
verify access, then `ocmgr apikey revoke <key-id> --json`. OAuth/session tokens:
revoke the consent/session and authorize anew through the owner flow. Connection
state is single-use and expires. Vault DEKs use
[key rotation](../hosting.md#rotating-credential-encryption-keys). Destination
signing secrets use `ocmgr events destination rotate-secret <destination-id> --json`
(check command help) and the downstream overlap/verification procedure in
[events](../events.md). Provider-specific destination credential field names are
returned by `ocmgr events destination types --json`; the customer owns their scopes,
rotation and downstream verification. Outpost encrypts them, not the graph vault.

Legacy `judgment.apiKey` values remain encrypted on disconnected connection rows.
The retired connector has no setup or verification surface and `readCredentials`
returns no credentials for it. The owner separately stages the instance secret;
no migration or agent reads or copies the legacy key.

MCP Events subscriber `delivery.secret` is a `whsec_` Standard Webhooks key
owned by the subscribing agent. OCMGR uses it transiently for verification and
passes it to Outpost's encrypted destination credentials; it never persists or
logs it. Refresh supplies its replacement, with Outpost retaining the previous
key for five minutes. Cancellation, expiry and access revocation delete the
destination. See [MCP Events](../mcp-events.md).

Amplitude sink connections hold `apiKey` (project ingestion/identify key) and
`secretKey` (project Privacy API v1 secret) in the vault only. Rotate through
`ocmgr connection update <id> --credentials <json>` using a secure input file;
run `ocmgr sink verify <sink> --json` before enabling again. No environment
fallback and no values in inventory, delivery logs or audit. Owner: workspace
administrator. Both regions use the same credential names.

| `amplitude.apiKey` | Workspace administrator | Project ingestion and identify | Vault connection record | Rotate project key, update connection, verify sink; never log | 2026-11-09 |
| `amplitude.secretKey` | Workspace administrator | Privacy API v1 only | Vault connection record | Rotate project secret, update connection, verify sink; never log | 2026-11-09 |

Analytics PR 2 credentials are vault-only, without process-environment fallbacks.
PostHog ingestion (`piece:posthog`) and capture/deletion (`posthog-analytics`)
use separate connections and grants. Verification discards vendor person data.

| `segment.writeKey` | Workspace administrator | Segment source tracking, identify and group | Vault connection record | Rotate source key, update connection; verify cannot prove tracking key | 2026-11-09 |
| `segment.publicApiToken` | Workspace administrator | Workspace regulations deletion and read-only verification | Vault connection record | Revoke Public API token, replace and verify sink | 2026-11-09 |
| `mixpanel.projectToken` | Workspace administrator | Project import, profiles, groups and GDPR project selector | Vault connection record | Rotate token, update connection and verify; never log request URLs | 2026-11-09 |
| `mixpanel.gdprToken` | Workspace administrator | GDPR OAuth deletion requests and status | Vault connection record | Revoke OAuth token, replace and verify sink | 2026-11-09 |
| `posthog-analytics.projectApiKey` | Workspace administrator | Project capture events and properties | Vault connection record | Rotate project key, update connection; verification does not test capture | 2026-11-09 |
| `posthog-analytics.personalApiKey` | Workspace administrator | person:write deletion and person:read verification/status | Vault connection record | Revoke personal key, replace and verify sink | 2026-11-09 |

| `auth_sso_provider.oidc_config.clientSecret` | Workspace owner | OIDC authorization-code exchange | Better Auth symmetric encryption under OCMGR_AUTH_SECRET; decrypted only by the plugin adapter | Rotate at the IdP, pipe replacement into `ocmgr sso provider set --client-secret-stdin`, test sign-in; never log | 2026-11-25 |

| `auth_two_factor.secret` | Account owner | Authenticator verification | Better Auth symmetric encryption under OCMGR_AUTH_SECRET | Disable and enroll again, or owner reset; never log or export | 2026-11-25 |
| `auth_two_factor.backup_codes` | Account owner | Single-use sign-in recovery | Better Auth symmetric encryption under OCMGR_AUTH_SECRET | Regenerate with a fresh session; owner reset revokes all codes and trusted devices | 2026-11-25 |
