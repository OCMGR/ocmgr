/** Built from deploy/slack-manifest.yaml; the parity test prevents drift. */
import { createHash } from 'node:crypto';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';

export class SlackManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackManifestError';
  }
}
export const SLACK_BASE_MANIFEST = {
  _metadata: {
    major_version: 1,
    minor_version: 3,
  },
  display_information: {
    name: 'Datum',
    description:
      'Community identity graph — reads members and activity, never posts unless you add a routing rule.',
    background_color: '#1f2933',
  },
  features: {
    bot_user: {
      display_name: 'Datum',
      always_online: false,
    },
  },
  oauth_config: {
    scopes: {
      bot: [
        'users:read',
        'users:read.email',
        'users.profile:read',
        'team:read',
        'channels:read',
        'channels:join',
        'channels:history',
        'reactions:read',
        'chat:write',
        'im:write',
      ],
    },
  },
  settings: {
    org_deploy_enabled: false,
    socket_mode_enabled: false,
    token_rotation_enabled: false,
  },
};
export const SLACK_BOT_SCOPES = SLACK_BASE_MANIFEST.oauth_config.scopes.bot;
export const SLACK_BOT_EVENTS = [
  'team_join',
  'user_change',
  'member_joined_channel',
  'message.channels',
  'reaction_added',
];
export const SLACK_MANIFEST_HASH = createHash('sha256')
  .update(JSON.stringify({ manifest: SLACK_BASE_MANIFEST, events: SLACK_BOT_EVENTS }))
  .digest('hex');
export function renderSlackManifest(publicUrl: string, connectionId: string, events = true) {
  const base = new URL(publicUrl);
  if (base.protocol !== 'https:')
    throw new SlackManifestError('Slack app setup requires a public HTTPS URL');
  return {
    ...SLACK_BASE_MANIFEST,
    oauth_config: {
      ...SLACK_BASE_MANIFEST.oauth_config,
      redirect_urls: [new URL('/connect/slack/callback', base).href],
    },
    settings: {
      ...SLACK_BASE_MANIFEST.settings,
      interactivity: { is_enabled: false },
      ...(events
        ? {
            event_subscriptions: {
              request_url: new URL(`/webhooks/slack/${encodeURIComponent(connectionId)}`, base)
                .href,
              bot_events: SLACK_BOT_EVENTS,
            },
          }
        : {}),
    },
  };
}
async function manifestCall(
  method: string,
  token: string,
  values: Record<string, string>,
  fetcher: typeof fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(values),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new SlackManifestError('Slack manifest request could not be completed');
  }
  if (!response.ok)
    throw new SlackManifestError(`Slack manifest request failed (${response.status})`);
  let data: unknown;
  try {
    data = await readJsonBounded(response);
  } catch {
    throw new SlackManifestError('Slack returned unreadable manifest data');
  }
  if (!data || typeof data !== 'object' || !('ok' in data) || data.ok !== true)
    throw new SlackManifestError(
      'Slack refused the app manifest; check the configuration token and manifest',
    );
  return data;
}
const CreatedApp = z.object({
  app_id: z.string().min(1),
  credentials: z.object({
    client_id: z.string().min(1),
    client_secret: z.string().min(1),
    verification_token: z.string().min(1),
    signing_secret: z.string().min(1),
  }),
});
export interface SlackAppRegistration {
  config: { app_id: string };
  credentials: Record<string, string>;
}
/** Persist must COMMIT before resolving: update can synchronously verify our webhook. */
export async function createSlackManifestApp(input: {
  configToken: string;
  publicUrl: string;
  connectionId: string;
  persist: (app: SlackAppRegistration) => Promise<void>;
  fetch?: typeof fetch;
}) {
  const fetcher = input.fetch ?? policyFetch;
  // Register without event subscriptions first: its new signing secret cannot be
  // known locally until creation has returned and the credential transaction commits.
  const parsed = CreatedApp.safeParse(
    await manifestCall(
      'apps.manifest.create',
      input.configToken,
      { manifest: JSON.stringify(renderSlackManifest(input.publicUrl, input.connectionId, false)) },
      fetcher,
    ),
  );
  if (!parsed.success) throw new SlackManifestError('Slack returned invalid app credentials');
  const data = parsed.data;
  const app: SlackAppRegistration = {
    config: { app_id: data.app_id },
    credentials: {
      clientId: data.credentials.client_id,
      clientSecret: data.credentials.client_secret,
      verification_token: data.credentials.verification_token,
      signingSecret: data.credentials.signing_secret,
    },
  };
  await input.persist(app);
  await updateSlackManifestApp({ ...input, appId: data.app_id });
  return { appId: data.app_id, manifestHash: SLACK_MANIFEST_HASH };
}
export async function updateSlackManifestApp(input: {
  configToken: string;
  publicUrl: string;
  connectionId: string;
  appId: string;
  fetch?: typeof fetch;
}) {
  await manifestCall(
    'apps.manifest.update',
    input.configToken,
    {
      app_id: input.appId,
      manifest: JSON.stringify(renderSlackManifest(input.publicUrl, input.connectionId)),
    },
    input.fetch ?? policyFetch,
  );
  return { appId: input.appId, manifestHash: SLACK_MANIFEST_HASH };
}
