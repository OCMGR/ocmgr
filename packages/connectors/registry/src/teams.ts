import {
  type Connector,
  type ConnectorContext,
  connectorRetryAfterMs,
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type PrepareMessage,
  TEAMS_CHANNEL_ID,
  TEAMS_DM_PREFIX,
  TEAMS_USER_ID,
  teamsPermissions,
} from '@ocmgr/core';
import { fetchForKind, readBytesBounded, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';

const id = z.string().regex(TEAMS_USER_ID).toLowerCase();
const config = z.strictObject({ tenantId: id, teamId: id });
type Config = z.infer<typeof config>;
const origin = 'https://graph.microsoft.com';
const root = `${origin}/v1.0`;
const auth = 'https://login.microsoftonline.com/{config.tenantId}/oauth2/v2.0';
const scopes = [
  'offline_access',
  'User.Read',
  'Channel.ReadBasic.All',
  'Team.ReadBasic.All',
  'TeamMember.Read.All',
  'ChannelMessage.Send',
  'ChannelMessage.ReadWrite',
  'Chat.ReadWrite',
];
const fetchGraph = fetchForKind('teams');
const cursorSchema = z.string().max(8192);
const page = z.object({ value: z.array(z.unknown()), '@odata.nextLink': cursorSchema.optional() });
const person = z.object({
  '@odata.type': z.literal('#microsoft.graph.aadUserConversationMember').optional(),
  userId: id,
  tenantId: id.optional(),
  roles: z.array(z.string()),
  email: z.string().nullish(),
  displayName: z.string().nullish(),
});
const channel = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  isArchived: z.boolean().optional(),
});

function invalid(code: string) {
  return new MessageDeliveryError(
    code,
    'Check the Microsoft Teams connection and destination.',
    false,
  );
}

function graph(token: string, signal?: AbortSignal, request = fetchGraph) {
  return async (url: string, method = 'GET', body?: unknown): Promise<unknown> => {
    if (!token) throw invalid('teams_reconnect');
    const timeout = AbortSignal.timeout(10000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await request(url, {
        method,
        signal: deadline,
        redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const { status } = response;
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (status === 429) {
          const wait = connectorRetryAfterMs(response.headers.get('retry-after'), Date.now());
          throw new MessageDeliveryError(
            'ratelimited',
            'Microsoft Graph rate limit.',
            true,
            Math.max(1, Math.ceil((wait ?? 60_000) / 1000)),
          );
        }
        if (status === 401) throw invalid('teams_reconnect');
        // Forbidden can mean a private channel or a team policy, not a lost OAuth grant.
        if (status === 403) throw invalid('teams_forbidden');
        if (status === 404) throw invalid('teams_not_found');
        throw new MessageDeliveryError(
          `teams_http_${status}`,
          'Microsoft Graph request failed.',
          status >= 500 || status === 408,
        );
      }
      if (status === 204) return;
      return await readJsonBounded(response, { signal: deadline });
    } catch (error) {
      if (error instanceof MessageDeliveryError) throw error;
      throw new MessageDeliveryError('teams_unavailable', 'Microsoft Graph is unavailable.', true);
    }
  };
}

function access(credentials: Readonly<Record<string, string>>) {
  return credentials.access_token ?? credentials.accessToken ?? '';
}
function permissions(credentials: Readonly<Record<string, string>>) {
  const scopes = (credentials.scope ?? '').split(/\s+/).filter(Boolean);
  return { scopes, ...teamsPermissions(scopes) };
}
function team(c: Config) {
  return `${root}/teams/${c.teamId}`;
}
function rosterMember(raw: unknown, c: Config) {
  const parsed = person.safeParse(raw);
  if (
    !parsed.success ||
    (parsed.data.tenantId !== undefined && parsed.data.tenantId !== c.tenantId) ||
    parsed.data.roles.some((r) => r.toLowerCase() === 'guest')
  )
    return;
  return parsed.data;
}

// Never send a delegated bearer to a supplied cursor, even after a redirect.
function continuation(base: string, link: string | undefined) {
  if (!link) return null;
  const url = new URL(link);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== new URL(base).pathname ||
    !url.search
  )
    throw invalid('teams_invalid_cursor');
  return base + url.search;
}
async function list(ctx: ConnectorContext<Config>, resource: 'members' | 'channels') {
  const base = `${team(ctx.config)}/${resource}`;
  const get = graph(access(ctx.credentials), ctx.signal);
  const values: unknown[] = [];
  let url: string | null = base;
  const seen = new Set<string>();
  while (url) {
    if (seen.has(url) || seen.size >= 300) throw invalid('teams_invalid_cursor');
    seen.add(url);
    const data = page.parse(await get(url));
    values.push(...data.value);
    url = continuation(base, data['@odata.nextLink']);
  }
  return values;
}

export const teamsConnector: Connector<Config, string> = {
  name: 'teams',
  source: 'generic',
  configSchema: config,
  cursorSchema,
  identityScopeKeys: ['tenantId', 'teamId'],
  setup: {
    auth: {
      kind: 'oauth2',
      authorizeUrl: `${auth}/authorize`,
      tokenUrl: `${auth}/token`,
      scopes,
      pkce: 'S256',
      tokenAuth: 'body',
      refresh: 'standard',
    },
    inputs: [
      {
        name: 'tenantId',
        kind: 'string',
        label: 'Microsoft Entra directory (tenant) ID',
        required: true,
      },
      {
        name: 'teamId',
        kind: 'string',
        label: 'Team ID',
        required: true,
        description: 'The groupId in the link copied from Teams.',
      },
    ],
    humanSteps: [
      {
        human_url: 'https://entra.microsoft.com/',
        what_to_say:
          'Register a Web app for this directory. Grant delegated Microsoft Graph permissions ' +
          scopes.join(', ') +
          '. Sign in as the work account that will post cards. Sync the roster and mark staff as team to enable direct messages. No conversation history is imported.',
      },
    ],
    verify: {
      description:
        'Check Microsoft Graph access to team channels and members and the granted routing permissions.',
    },
  },
  async logo(ctx) {
    const token = access(ctx.credentials);
    if (!token) throw invalid('teams_reconnect');
    const timeout = AbortSignal.timeout(10000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const response = await fetchGraph(`${team(ctx.config)}/photo/$value`, {
      signal,
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      // Graph answers 404 for a team without a picture, and 403 without the consent.
      if (response.status === 404 || response.status === 403) return null;
      throw invalid(`teams_http_${response.status}`);
    }
    return { bytes: await readBytesBounded(response, { maxBytes: 2 * 1024 * 1024, signal }) };
  },
  async verify(ctx) {
    const details = { ...permissions(ctx.credentials), provider: 'teams' };
    try {
      const get = graph(access(ctx.credentials), ctx.signal);
      page.parse(await get(`${team(ctx.config)}/channels?$select=id`));
      page.parse(await get(`${team(ctx.config)}/members?$top=1`));
      return {
        ok: details.chatWrite,
        message: details.chatWrite
          ? 'Microsoft Teams connected.'
          : 'Reconnect Teams with ChannelMessage.Send.',
        details,
      };
    } catch (error) {
      if (error instanceof MessageDeliveryError && error.retryable)
        return {
          ok: false,
          message: 'Microsoft Graph is temporarily unavailable. Verify again later.',
          details: { retryable: true },
        };
      return {
        ok: false,
        message: 'Check the directory, team ID and Microsoft Graph consent.',
        details: { ...details, chatWrite: false, imWrite: false },
      };
    }
  },
  async discover(ctx) {
    const channels = new Map<string, z.infer<typeof channel>>();
    for (const raw of await list(ctx, 'channels')) {
      const c = channel.parse(raw);
      if (!TEAMS_CHANNEL_ID.test(c.id)) continue;
      // Overlapping pages can disagree. Keep any archive flag, even when
      // only the other copy has a usable name.
      const previous = channels.get(c.id);
      const name = c.displayName?.trim();
      channels.set(c.id, {
        id: c.id,
        displayName: previous?.displayName ?? (name && name !== c.id ? name : undefined),
        isArchived: previous?.isArchived || c.isArchived,
      });
    }
    // Only offer named people the sender can actually start a conversation with.
    // The engine subsequently narrows these to Datum staff for this connection.
    const users = new Map<string, string>();
    if (permissions(ctx.credentials).imWrite) {
      const get = graph(access(ctx.credentials), ctx.signal);
      const sender = z.object({ id }).parse(await get(`${root}/me?$select=id`));
      for (const raw of await list(ctx, 'members')) {
        const u = rosterMember(raw, ctx.config);
        if (!u || u.userId === sender.id || users.has(u.userId)) continue;
        const name = u.displayName?.trim();
        if (name && name.toLowerCase() !== u.userId) users.set(u.userId, name);
      }
    }
    // Older grants still support routing. Only request the team label with consent,
    // and never let the label decide whether channels and colleagues can be listed:
    // a refused or failed lookup leaves the name unknown, which the UI says.
    let teamName: string | undefined;
    if (
      permissions(ctx.credentials).scopes.some(
        (s) =>
          s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase() ===
          'team.readbasic.all',
      )
    ) {
      const get = graph(access(ctx.credentials), ctx.signal);
      const info = z
        .object({ displayName: z.string() })
        .safeParse(await get(`${team(ctx.config)}?$select=displayName`).catch(() => undefined));
      if (info.success) teamName = info.data.displayName.trim();
    }
    return {
      channels: [...channels.values()].flatMap(({ id, displayName, isArchived }) =>
        displayName ? [{ id, name: displayName, isArchived, isMember: true }] : [],
      ),
      users: Array.from(users, ([id, name]) => ({ id, name })),
      ...(teamName ? { team: { name: teamName } } : {}),
      tenantId: ctx.config.tenantId,
      teamId: ctx.config.teamId,
    };
  },
  async backfill(ctx, cursor) {
    const base = `${team(ctx.config)}/members`;
    const url = continuation(base, cursor ?? undefined) ?? `${base}?$top=100`;
    const data = page.parse(await graph(access(ctx.credentials), ctx.signal)(url));
    const nextCursor = continuation(base, data['@odata.nextLink']);
    if (nextCursor === url) throw invalid('teams_invalid_cursor');
    const fragments = data.value.flatMap((raw) => {
      const u = rosterMember(raw, ctx.config);
      if (!u) return [];
      // The directory mail attribute alone is not evidence of email ownership.
      return (['name', 'email'] as const).flatMap((field) => {
        const value = (field === 'name' ? u.displayName : u.email)?.trim();
        return value
          ? [
              {
                field,
                value,
                verified: false,
                source: 'generic' as const,
                connectionId: ctx.connectionId,
                externalId: u.userId,
                observedAt: ctx.now(),
                ingestRunId: ctx.ingestRunId,
              },
            ]
          : [];
      });
    });
    return { fragments, activities: [], nextCursor, stats: { requests: 1 } };
  },
};

export function checkTeamsDestination(credentials: Readonly<Record<string, string>>) {
  const { scopes, chatWrite, imWrite } = permissions(credentials);
  const token = !!access(credentials);
  return {
    connector: 'teams',
    scopes,
    hasChatWrite: token && chatWrite,
    hasImWrite: token && imWrite,
    joinChannels: false,
  };
}

// Translate only the two block types and link/date tokens produced by Datum.
// Re-escape every visible string for HTML. Never treat user text as HTML.
function html(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
function visible(text: string) {
  return html(text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
}
// Graph renders a shared HTML body, so include a zone wherever the card shows a time.
const calendarDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
function line(text: string) {
  const accounts = /^(?:Accounts|Also) {2}/.test(text);
  return text
    .split(/(<[^<>]+>)/g)
    .map((part, index) => {
      const link = /^<(https?:\/\/[^|<>]+)\|([^<>]*)>$/i.exec(part);
      if (link?.[1]) return `<a href="${html(link[1])}">${visible(link[2] ?? '')}</a>`;
      const date = /^<!date\^([^^|]+)\^([^|]+)\|([^<>]*)>$/.exec(part);
      if (date) {
        const at = new Date(Number(date[1]) * 1000);
        if (!Number.isFinite(at.getTime())) return visible(date[3] ?? '');
        const day = calendarDate.format(at);
        return date[2]?.includes('{time}')
          ? `${day} at ${at.toISOString().slice(11, 16)} UTC`
          : day;
      }
      // Datum emits emphasis only at the start of a line and code spans
      // only for accounts. Literal titles like 5*8*7 must keep their stars.
      const literal = visible(part);
      if (accounts) return literal.replace(/`([^`]+)`/g, '<code>$1</code>');
      return index === 0 ? literal.replace(/^\*([^*]+)\*(?=\s|$)/, '<strong>$1</strong>') : literal;
    })
    .join('');
}
const element = z.object({ type: z.literal('mrkdwn'), text: z.string() });
const block = z.discriminatedUnion('type', [
  z.object({ type: z.literal('section'), text: element }),
  z.object({ type: z.literal('context'), elements: z.array(element) }),
]);
export function teamsBody(message: Pick<MessagePost, 'text' | 'blocks'>) {
  const lines = message.blocks.flatMap((raw) => {
    const parsed = block.safeParse(raw);
    if (!parsed.success) return [];
    const b = parsed.data;
    return b.type === 'section'
      ? [`<p>${line(b.text.text).replaceAll('\n', '<br>')}</p>`]
      : [b.elements.map((e) => line(e.text)).join(' · ')];
  });
  return {
    body: {
      contentType: 'html',
      content:
        lines.join('<br>').replaceAll('</p><br>', '</p>').replaceAll('<br><p>', '<p>') ||
        visible(message.text),
    },
  };
}

const chatId = z.string().regex(/^19:[a-zA-Z0-9_.:-]{1,512}@[a-zA-Z0-9_.-]+$/);
export function createTeamsPoster(
  settings: Record<string, unknown>,
  credentials: Readonly<Record<string, string>>,
  request = fetchGraph,
): MessagePoster {
  const c = config.parse({ teamId: settings.teamId, tenantId: settings.tenantId });
  const call = graph(access(credentials), undefined, request);
  const grants = permissions(credentials);
  async function requireMember(user: string) {
    if (!TEAMS_USER_ID.test(user) || !grants.imWrite) throw invalid('teams_dm_unavailable');
    const filter = `(microsoft.graph.aadUserConversationMember/userId eq '${user}')`;
    const response = page.parse(
      await call(`${team(c)}/members?$filter=${encodeURIComponent(filter)}`),
    );
    if (!response.value.some((m) => rosterMember(m, c)?.userId === user.toLowerCase()))
      throw invalid('teams_not_member');
  }
  async function messages(destination: string) {
    if (TEAMS_CHANNEL_ID.test(destination))
      return `${team(c)}/channels/${encodeURIComponent(destination)}/messages`;
    if (!destination.startsWith(TEAMS_DM_PREFIX)) throw invalid('teams_invalid_channel');
    const handle = destination.slice(TEAMS_DM_PREFIX.length);
    const user = handle.slice(0, 36);
    const chat = chatId.safeParse(handle.slice(37));
    if (handle[36] !== ':' || !chat.success) throw invalid('teams_invalid_chat');
    await requireMember(user);
    return `${root}/chats/${encodeURIComponent(chat.data)}/messages`;
  }
  async function postPrepared(channelId: string, prepare: PrepareMessage) {
    const url = await messages(channelId);
    const response = await call(url, 'POST', teamsBody(await prepare()));
    const { id: ts } = z.object({ id: z.string().regex(/^\d+$/) }).parse(response);
    return { channelId, ts };
  }
  async function updatePrepared(ref: { channelId: string; ts: string }, prepare: PrepareMessage) {
    if (!/^\d+$/.test(ref.ts)) throw invalid('teams_invalid_message');
    const url = await messages(ref.channelId);
    await call(`${url}/${ref.ts}`, 'PATCH', teamsBody(await prepare()));
  }
  return {
    async openDirectMessage(user) {
      await requireMember(user);
      const me = z.object({ id }).parse(await call(`${root}/me?$select=id`));
      if (me.id === user.toLowerCase()) throw invalid('teams_self_dm');
      const members = [me.id, user].map((uid) => ({
        '@odata.type': '#microsoft.graph.aadUserConversationMember',
        roles: ['owner'],
        'user@odata.bind': `${root}/users('${uid}')`,
      }));
      const chat = z
        .object({ id: chatId, chatType: z.literal('oneOnOne') })
        .parse(await call(`${root}/chats`, 'POST', { chatType: 'oneOnOne', members }));
      return `${TEAMS_DM_PREFIX + user}:${chat.id}`;
    },
    postPrepared,
    updatePrepared,
    post: (post) => postPrepared(post.channelId, async () => post),
    update: (ref, post) => updatePrepared(ref, async () => post),
  };
}
