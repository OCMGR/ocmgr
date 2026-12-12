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
      'Use an Admin API v2 token from Circle’s Developers → Tokens page. Datum finds your community. Choose a request budget below your remaining Circle allowance; daily sync starts off.',
  },
  github: {
    primary: ['org'],
    introduction: 'Enter your organisation, then connect to create and install its GitHub app.',
  },
  stackoverflow: {
    primary: ['tags'],
    introduction: 'Choose the tags to follow. No account or API key is needed.',
  },
  discord: {
    primary: ['guildId', 'token'],
    introduction:
      'Install a bot with Server Members Intent, View Channels and Read Message History. Message Content Intent is not needed.',
  },
  'piece:posthog': {
    primary: ['apiKey', 'projectId', 'region'],
    introduction:
      'Connect to approve Datum in PostHog and choose a project (HTTPS required), or use a personal API key with person:read, query:read and project:read. Choose the matching cloud region.',
  },
  'piece:typeform': {
    primary: ['clientId', 'clientSecret'],
    introduction:
      'Approve access in Typeform, then choose a form and its email question. Manual IDs and hidden member fields are in advanced settings.',
  },
  'piece:calendly': {
    primary: ['apiKey'],
    introduction:
      'Paste your personal access token. Datum finds your user and organisation and generates the webhook secrets. Account overrides are in advanced settings.',
  },
  'piece:hubspot': {
    primary: ['clientId', 'clientSecret'],
    introduction:
      'Connect your own HubSpot OAuth app to import contacts and companies. This step requests read access. To write to HubSpot as well, choose Authorise for sinks on the connection’s Settings tab once it exists.',
  },
  meetup: {
    primary: ['urlname', 'clientId', 'clientSecret'],
    concise: true,
    introduction:
      'Connect a Meetup group using an approved OAuth client. Meetup requires Pro access for its API.',
  },
  'piece:youtube': {
    primary: ['uploads_playlist', 'clientId', 'clientSecret'],
    concise: true,
    introduction:
      'Import comments and replies from a channel. Authorize the same channel in Google when you connect.',
  },
  'piece:zoom': {
    primary: ['product', 'clientId', 'clientSecret'],
    concise: true,
    introduction:
      'Connect a user-managed General App. Use a separate connection for each Zoom product.',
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
      'Publish and install your Bettermode app in the community, then add its credentials. Match the community’s region. API access and live delivery are checked separately.',
  },
  'piece:snowflake': {
    concise: true,
    primary: ['account', 'programmaticAccessToken', 'database', 'warehouse', 'role'],
    introduction:
      'Send members or organisations to Snowflake using a role-restricted service-user token. Prepare the destination tables with the SQL in the setup guide, then verify the connection.',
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
