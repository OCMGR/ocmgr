import { usesDiscordInstanceApp } from '@ocmgr/connector-discord';
import { githubInstanceApp } from '@ocmgr/connector-github';
import { usesOAuthInstanceApp } from '@ocmgr/connector-oauth';
import { slackInstanceApp } from '@ocmgr/connector-slack';
import { type Connector, type ConnectorSetup, renderSetup } from '@ocmgr/core';
import { isCarrierConnection } from './carriers.js';

/**
 * The instance offers its own Slack app (ADR 0026 amendment) and connecting this
 * connection uses it: the same rule as `/connect/slack/start`.
 */
export function slackInstanceOffered(
  config: Record<string, unknown>,
  credentials: Record<string, string>,
): boolean {
  return (
    slackInstanceApp() !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' &&
        (credentials.app_owner === 'instance' ||
          (!credentials.configToken && !credentials.clientId && !credentials.token))))
  );
}

/** Resolve instance availability outside the pure setup renderer. */
export function renderConnectionSetup(
  setup: ConnectorSetup,
  publicUrl: string,
  kind: string,
  config: Record<string, unknown> = {},
  credentials: Record<string, string> = {},
): ConnectorSetup {
  return renderSetup(setup, publicUrl, kind, {
    instanceApp:
      kind === 'github' || kind === 'slack'
        ? (kind === 'github' ? githubInstanceApp() : slackInstanceApp()) !== undefined &&
          (config.app === 'instance' ||
            (config.app !== 'customer' &&
              (credentials.app_owner === 'instance' ||
                (kind === 'github'
                  ? !credentials.app_id
                  : !credentials.clientId && !credentials.configToken && !credentials.token))))
        : kind === 'discord'
          ? usesDiscordInstanceApp(config, credentials)
          : usesOAuthInstanceApp(kind, config, credentials),
  });
}

/** The same readiness rules for setup status and the source health projection. */
export function missingSetupInputs(
  row: { kind: string; name: string; config: Record<string, unknown>; status: string },
  connector: Connector | undefined,
  credentials: Record<string, string>,
  options: { verifying?: boolean } = {},
): string[] {
  // Nobody connects the row a manual activity lands on, so it has no setup to finish.
  const internal = isCarrierConnection(row);
  const setup = connector
    ? renderConnectionSetup(
        connector.setup,
        'http://localhost',
        connector.name,
        row.config,
        credentials,
      )
    : null;
  const missing = internal
    ? []
    : !connector
      ? ['connector']
      : (setup?.inputs ?? [])
          .filter((input) => {
            // All-form Typeform sources discover their forms instead of pinning one,
            // so the descriptor cannot call this required for both modes.
            if (connector?.name === 'piece:typeform' && input.name === 'form_id')
              return row.config.form_mode !== 'all' && !row.config.form_id;
            // A browser-upload CSV has no server path: its rows arrive in batches.
            if (connector?.name === 'csv' && input.name === 'path')
              return row.config.browserUpload !== true && !row.config.path;
            if (connector?.name === 'piece:posthog' && input.name === 'projectId')
              return !row.config.projectId;
            if (!input.required) return false;
            // A usable installed grant does not need its app credentials to ingest.
            if (
              input.kind === 'secret' &&
              (['clientId', 'clientSecret', 'accessToken', 'token'].includes(input.name) ||
                (connector.setup.auth?.kind === 'oauth2' &&
                  connector.setup.auth.tokenInputs?.includes(input.name))) &&
              (credentials.accessToken ||
                credentials.access_token ||
                credentials.token ||
                (credentials.app_id && credentials.pem) ||
                // The instance's own app (ADR 0026 amendment): resolved at use time.
                (credentials.app_owner === 'instance' && credentials.instance_grant))
            )
              return false;
            const value =
              input.kind === 'secret' ? credentials[input.name] : row.config[input.name];
            return value === undefined || value === null || value === '';
          })
          .map((input) => input.name);
  // OAuth app/bootstrap credentials can start authorization, but cannot read
  // the source. Optional pasted tokens and installed grants are alternatives
  // (Slack also accepts access_token); neither needs the app fields to ingest.
  if (
    !internal &&
    ((row.status === 'needs_reauth' && !(options.verifying && connector?.name === 'enrichment')) ||
      (connector?.setup.auth?.kind === 'oauth2' &&
        (connector.name !== 'piece:calendly' || setup?.auth?.kind === 'oauth2') &&
        !(credentials.accessToken ?? credentials.access_token ?? credentials.token) &&
        !(
          (connector.name === 'piece:posthog' || connector.name === 'piece:calendly') &&
          credentials.apiKey
        )))
  )
    missing.push('authorization');
  if (
    !internal &&
    connector?.name === 'discord' &&
    (row.config.app === 'instance' || usesDiscordInstanceApp(row.config, credentials)) &&
    !(row.config.guildId && credentials.app_owner === 'instance' && credentials.instance_grant) &&
    !missing.includes('authorization')
  )
    missing.push('authorization');
  if (
    !internal &&
    connector?.name === 'github' &&
    !credentials.token &&
    !(credentials.app_id && credentials.pem) &&
    !(credentials.app_owner === 'instance' && credentials.instance_grant) &&
    !missing.includes('authorization')
  )
    missing.push('authorization');
  return missing;
}
