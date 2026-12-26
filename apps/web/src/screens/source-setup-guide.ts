/** First-run fields only; required descriptor inputs always remain visible. */
export const SETUP_GUIDES: Record<
  string,
  { primary: string[]; introduction: string; concise?: boolean }
> = {
  dev: {
    primary: ['organization', 'apiKey'],
    concise: true,
    introduction:
      'Enter your DEV organization username and an API key from Settings → Extensions. Datum imports members, articles and comments. Tags are not supported.',
  },
  discourse: {
    primary: ['baseUrl', 'apiKey', 'apiUsername', 'enabled'],
    concise: true,
    introduction:
      'Enter your forum URL, admin API key and the admin username it acts as. Choose daily sync below. Optional webhooks and import settings are in advanced settings.',
  },
  circle: {
    primary: ['token', 'monthlyRequestBudget'],
    introduction:
      'Use an Admin API v2 token from Circle’s Developers → Tokens page. Datum finds your community. Daily sync starts off.',
  },
  github: {
    primary: ['org'],
    introduction: 'This server has no Datum GitHub app. Create your own in 2 steps, then connect.',
  },
  stackoverflow: {
    primary: ['tags'],
    introduction: 'Choose the tags to follow. No account or API key is needed.',
  },
  discord: {
    primary: ['guildId', 'token'],
    introduction: 'This server has no Datum Discord app. Create your own in 3 steps, then connect.',
  },
  'piece:posthog': {
    primary: ['apiKey', 'projectId', 'region'],
    introduction:
      'Connect to approve Datum in PostHog and choose a project (HTTPS required), or use a personal API key with person:read, query:read and project:read. Choose the matching cloud region.',
  },
  'piece:typeform': {
    primary: ['clientId', 'clientSecret'],
    introduction:
      'This server has no Datum Typeform app. Create your own in 2 steps, then connect.',
  },
  'piece:calendly': {
    primary: ['apiKey'],
    introduction:
      'Paste your personal access token. Datum finds your user and organization and generates the webhook secrets. Account overrides are in advanced settings.',
  },
  'piece:hubspot': {
    primary: ['clientId', 'clientSecret'],
    introduction: 'This server has no Datum HubSpot app. Create your own in 5 steps, then connect.',
  },
  teams: {
    primary: ['tenantId', 'teamId', 'clientId', 'clientSecret'],
    introduction:
      'Connect one team with a Microsoft Entra web app. Cards appear under the work account you sign in with. Sync the roster for staff DMs. Datum does not import chat history.',
  },
  meetup: {
    primary: ['urlname', 'clientId', 'clientSecret'],
    concise: true,
    introduction: 'This server has no Datum Meetup app. Create your own in 2 steps, then connect.',
  },
  'piece:youtube': {
    primary: ['uploads_playlist', 'clientId', 'clientSecret'],
    concise: true,
    introduction: 'This server has no Datum Google app. Create your own in 4 steps, then connect.',
  },
  'piece:zoom': {
    primary: ['product', 'clientId', 'clientSecret'],
    concise: true,
    introduction: 'This server has no Datum Zoom app. Create your own in 4 steps, then connect.',
  },
  luma: {
    concise: true,
    primary: ['apiKey'],
    introduction:
      'Use a calendar API key from Luma Plus. Datum imports events and guests automatically. Add the webhook signing secret in this source’s Settings for live updates.',
  },
  flarum: {
    primary: ['baseUrl', 'token', 'authMode', 'enabled'],
    concise: true,
    introduction:
      'Enter your forum URL and token. Datum finds the user and version when available. Use a dedicated account permitted to search users and read the intended discussions.',
  },
  bettermode: {
    primary: ['clientId', 'clientSecret', 'networkId', 'region'],
    introduction:
      'This server has no Datum Bettermode app. Create your own in 3 steps, then connect.',
  },
  'piece:snowflake': {
    concise: true,
    primary: ['account', 'programmaticAccessToken', 'database', 'warehouse', 'role'],
    introduction:
      'Send members or organizations to Snowflake using a role-restricted service-user token. Prepare the destination tables with the SQL in the setup guide, then verify the connection.',
  },
};

/** Let people paste the public form URL without asking them to extract an ID. */
export function formId(value: string): string {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  const url = new URL(trimmed);
  const match = /^\/to\/([A-Za-z0-9]{6,32})\/?$/.exec(url.pathname);
  if (!match) throw new Error('Use a Typeform form ID or its public /to/ form URL.');
  return match[1] as string;
}

/** UI conveniences only: the saved config keeps the connector's canonical IDs. */
export function meetupGroup(value: string): string {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const match = /^\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
    if (
      url.protocol === 'https:' &&
      ['meetup.com', 'www.meetup.com'].includes(url.hostname) &&
      match
    )
      return match[1] as string;
  } catch {
    /* Report the supported format below. */
  }
  throw new Error('Use a Meetup group name or its https://www.meetup.com/group-name/ URL.');
}

export function youtubeUploads(value: string): string {
  let id = value.trim();
  if (/^https?:\/\//i.test(id)) {
    try {
      const url = new URL(id);
      if (!['youtube.com', 'www.youtube.com'].includes(url.hostname)) throw new Error();
      id =
        /^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/.exec(url.pathname)?.[1] ??
        (url.pathname === '/playlist' ? (url.searchParams.get('list') ?? '') : '');
    } catch {
      id = '';
    }
  }
  if (/^U[CU][A-Za-z0-9_-]{22}$/.test(id)) return `UU${id.slice(2)}`;
  throw new Error(
    'Use a YouTube channel ID (UC…), /channel/ URL or uploads playlist ID (UU…). A channel @handle cannot be used here.',
  );
}
