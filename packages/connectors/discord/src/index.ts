import type { Connector, ConnectorContext, ConnectorSetup } from '@ocmgr/core';
import { providerTimestamp, verificationFailure, verificationGuidance } from '@ocmgr/core';
import { ApiError, type ClientOptions } from './client.js';
import { DiscordConfig, DiscordCursor, DiscordPollState } from './config.js';
import { DiscordInstanceAppError, discordClient } from './instance-app.js';
import { activity, fragments } from './parse.js';
import { messageThreads } from './thread-ref.js';

export * from './client.js';
export * from './config.js';
export * from './instance-app.js';

interface User {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
  bot?: boolean;
}
interface Member {
  user: User;
  nick?: string | null;
  joined_at?: string | null;
}
interface Channel {
  id: string;
  name: string;
  type: number;
  nsfw?: boolean;
  permission_overwrites?: { id: string; type: number; allow: string; deny: string }[];
  owner_id?: string;
  parent_id?: string;
  guild_id?: string;
  thread_metadata?: { create_timestamp?: string; archive_timestamp?: string };
}
interface Message {
  content?: string;
  id: string;
  author: User;
  webhook_id?: string;
  timestamp: string;
  type: number;
  thread?: Channel;
  message_reference?: {
    type?: number;
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
  };
  referenced_message?: { id: string; author?: User } | null;
  reactions?: { count: number; emoji: { id: string | null; name: string | null } }[];
}
type Ctx = ConnectorContext<DiscordConfig>;
/** `DEFAULT` and `REPLY`: the message types a person writes. */
const AUTHORED_MESSAGE_TYPES = new Set([0, 19]);
export const discordSetup: ConnectorSetup = {
  ownApp: {
    vendor: 'Discord',
    customerApp: true,
    connectLabel: 'Save and verify bot',
    instance: {
      description: 'Add Datum’s bot to a server you manage.',
      values: [
        {
          label: 'Permission',
          kind: 'text',
          value: 'View Channels and Read Message History; message content is discarded.',
        },
      ],
      note: 'No app registration needed.',
    },
    steps: [
      {
        title: 'Create an application and bot',
        instruction: 'Create a bot and configure its intents.',
        values: [
          {
            label: 'Server Members Intent',
            kind: 'choice',
            value: 'On',
          },
          {
            label: 'Message Content Intent',
            kind: 'choice',
            value: 'Off',
          },
        ],
        link: {
          url: 'https://discord.com/developers/applications',
          label: 'Open Discord applications',
        },
      },
      {
        title: 'Install the bot',
        instruction: 'Install the bot to your server with these permissions.',
        values: [
          {
            label: 'Install permissions',
            kind: 'events',
            value: ['View Channels', 'Read Message History'],
          },
        ],
      },
      {
        title: 'Paste the bot token and server ID',
        instruction:
          'Turn on Developer Mode in Discord, then copy the server ID. Datum stores the bot token encrypted.',
        values: [],
        inputs: ['token', 'guildId'],
      },
    ],
  },
  inputs: [
    {
      name: 'enabled',
      label: 'Enable recurring sync',
      kind: 'boolean',
      required: false,
      description:
        'Opt in to 15-minute message polling. Each cycle also reconciles members and accessible active/archived threads. Message edits and deletions are not a change feed.',
    },
    { name: 'guildId', label: 'Server ID', kind: 'string', required: true },
    { name: 'token', label: 'Bot token', kind: 'secret', required: true, env: 'DISCORD_BOT_TOKEN' },
    {
      name: 'messages',
      label: 'Read message activity',
      kind: 'boolean',
      required: false,
      description:
        'On by default. Counts/timestamps/channel metadata only; message content is discarded.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://discord.com/developers/applications',
      what_to_say:
        'Create an application and bot, enable Server Members Intent, and install it to the server with View Channels and Read Message History. Do not enable Message Content Intent. Enter the bot token in Bot token, and the server ID (copied with Developer Mode on) in Server ID.',
    },
  ],
  verify: {
    description: 'Checks the bot identity, server and member-list access (Server Members Intent).',
  },
};
function userFragments(ctx: Ctx, user: User) {
  return fragments(ctx, 'discord', user.id, {
    handle: user.username,
    name: user.global_name,
    profile_url: `https://discord.com/users/${user.id}`,
    avatar_url: user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
      : undefined,
  });
}
export function createDiscordConnector(
  options: ClientOptions = {},
): Connector<DiscordConfig, DiscordCursor> {
  const client = (ctx: Ctx) => {
    if (
      !ctx.config.guildId ||
      (ctx.config.app === 'instance' && ctx.credentials.app_owner !== 'instance')
    )
      throw new DiscordInstanceAppError(
        'Complete Discord authorization with Connect before reading this server.',
      );
    return discordClient(
      ctx.credentials,
      ctx.connectionId,
      ctx.config.guildId,
      ctx.config.baseUrl,
      { ...options, deferRateLimits: ctx.deferRateLimits ?? false },
    );
  };
  const discover = async (ctx: Ctx) => {
    const api = client(ctx);
    const guild = await api.request<{
      id: string;
      name: string;
      roles?: { id: string; permissions: string }[];
    }>(`/guilds/${ctx.config.guildId}`, {}, ctx.signal);
    const channels = await api.request<Channel[]>(
      `/guilds/${ctx.config.guildId}/channels`,
      {},
      ctx.signal,
    );
    const everyone = guild.roles?.find((role) => role.id === ctx.config.guildId);
    const readable = (channel: Channel) => {
      if (
        !everyone ||
        !/^\d+$/.test(everyone.permissions) ||
        !Array.isArray(channel.permission_overwrites) ||
        channel.nsfw
      )
        return false;
      const required = 1024n | 65536n; // VIEW_CHANNEL and READ_MESSAGE_HISTORY
      let permissions = BigInt(everyone.permissions);
      for (const overwrite of channel.permission_overwrites) {
        if (!/^\d+$/.test(overwrite.allow) || !/^\d+$/.test(overwrite.deny)) return false;
        // A role/member-specific restriction is still restricted correspondence.
        if ((BigInt(overwrite.deny) & required) !== 0n) return false;
        if (overwrite.type === 0 && overwrite.id === ctx.config.guildId)
          permissions |= BigInt(overwrite.allow);
      }
      return (permissions & required) === required;
    };
    const publicChannels = channels.filter(readable);
    return {
      guild: { id: guild.id, name: guild.name },
      archiveChannels: publicChannels
        .filter((c) => [0, 5, 15, 16].includes(c.type))
        .map(({ id, name, type }) => ({ id, name, type })),
      channels: publicChannels
        .filter((c) => [0, 5].includes(c.type))
        .map(({ id, name }) => ({ id, name })),
    };
  };
  return {
    name: 'discord',
    durableState: true,
    identityScopeKeys: ['guildId'],
    identityScopePinKeys: ['guildId'],
    polling: {
      intervalMinutes: 15,
      defaultEnabled: false,
      // Each channel resumes from its own completed message watermark.
      walk: 'incremental',
    },
    source: 'discord',
    setup: discordSetup,
    configSchema: DiscordConfig,
    cursorSchema: DiscordCursor,
    discover,
    async logo(ctx) {
      const guild = await client(ctx).request<{ id: string; icon?: string | null }>(
        `/guilds/${ctx.config.guildId}`,
        {},
        ctx.signal,
      );
      return guild.icon && /^[a-z0-9_]+$/i.test(guild.icon)
        ? {
            url: `https://cdn.discordapp.com/icons/${ctx.config.guildId}/${guild.icon}.png?size=256`,
          }
        : null;
    },
    async verify(ctx) {
      let checkingMembers = false;
      try {
        const api = client(ctx);
        const discovered = await discover(ctx);
        await api.request('/users/@me', {}, ctx.signal);
        checkingMembers = true;
        await api.request(`/guilds/${ctx.config.guildId}/members`, { limit: 1 }, ctx.signal);
        return {
          ok: true,
          message: 'Discord bot and Server Members Intent verified.',
          details: {
            ...discovered,
            ...(ctx.credentials.app_owner === 'instance' ? { app: 'instance' } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          message:
            checkingMembers && error instanceof ApiError && error.status === 403
              ? ctx.credentials.app_owner === 'instance'
                ? verificationGuidance.discord.instance
                : verificationGuidance.discord.members
              : verificationFailure('discord', error),
          details: {
            ...(ctx.credentials.app_owner === 'instance' ? { app: 'instance' } : {}),
            hint:
              ctx.credentials.app_owner === 'instance'
                ? checkingMembers && error instanceof ApiError && error.status === 403
                  ? 'Ask the instance operator to enable Server Members Intent in the Discord application Bot settings.'
                  : 'Add the Datum bot again using Connect in Settings → Sources.'
                : 'Check DISCORD_BOT_TOKEN, guildId and Server Members Intent; see connection setup discord.',
          },
        };
      }
    },
    async backfill(ctx, cursor) {
      const api = client(ctx);
      if (!ctx.config.guildId) throw new DiscordInstanceAppError();
      const c = cursor
        ? { ...cursor, incremental: cursor.incremental ?? ctx.config.enabled === true }
        : DiscordCursor.parse({ incremental: ctx.config.enabled === true });
      const rawState = ctx.pieceStore?.['discord:messages'];
      const saved =
        rawState === undefined
          ? { guildId: ctx.config.guildId, channels: {} as Record<string, string> }
          : DiscordPollState.parse(rawState);
      if (saved.guildId !== ctx.config.guildId)
        throw new Error(
          'Discord server changed; create a new connection to keep message checkpoints separate.',
        );
      // A saved cursor can outlive a change to collection settings. Stop the entire
      // message batch without fetching or advancing its durable watermark.
      if (!ctx.config.messages && ['messages', 'thread_messages', 'archives'].includes(c.stream)) {
        if (c.stream === 'thread_messages' && !c.threadBatch)
          throw new Error('Invalid Discord thread message checkpoint.');
        const resumeThreads =
          c.stream === 'messages' ||
          (c.stream === 'thread_messages' && c.threadBatch?.returnTo === 'threads');
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: resumeThreads
            ? {
                ...c,
                stream: 'threads',
                threadBatch: undefined,
                before: null,
                messageHighWater: null,
              }
            : null,
        };
      }
      const root = `/guilds/${ctx.config.guildId}`;
      if (c.stream === 'members') {
        const rows = await api.request<Member[]>(
          `${root}/members`,
          { limit: ctx.config.pageSize, ...(c.after ? { after: c.after } : {}) },
          ctx.signal,
        );
        const members = rows.filter((m) => !m.user.bot);
        const after = rows.at(-1)?.user.id;
        if (rows.length && after === c.after)
          throw new Error('Discord member cursor did not advance.');
        let skippedJoins = 0;
        return {
          fragments: members.flatMap((m) => userFragments(ctx, m.user)),
          activities: members.flatMap((m) => {
            // A replay may spell the same join with a different UTC offset.
            const at = providerTimestamp(m.joined_at);
            if (!at) {
              skippedJoins++;
              return [];
            }
            return [
              activity(ctx, 'discord', `joined:${m.user.id}:${at}`, m.user.id, 'joined', at, {
                guild_id: ctx.config.guildId,
              }),
            ];
          }),
          stats: { members: members.length, ...(skippedJoins ? { skippedJoins } : {}) },
          nextCursor:
            rows.length === ctx.config.pageSize && after
              ? { ...c, after }
              : { ...c, stream: 'channels', after: null },
        };
      }
      if (c.stream === 'channels') {
        const { channels, archiveChannels } = await discover(ctx);
        return {
          fragments: [],
          activities: [],
          stats: { channels: channels.length },
          nextCursor: {
            ...c,
            channels,
            archiveChannels,
            channelIndex: 0,
            stream: ctx.config.messages && channels.length ? 'messages' : 'threads',
          },
        };
      }
      const visible = await discover(ctx);
      const publicParents = new Set(visible.archiveChannels.map((channel) => channel.id));
      if (c.stream === 'threads' || c.stream === 'archives') {
        let threads: Channel[];
        let next: DiscordCursor | null;
        const warnings: string[] = [];
        if (c.stream === 'threads') {
          const data = await api.request<{ threads: Channel[] }>(
            `${root}/threads/active`,
            {},
            ctx.signal,
          );
          const remaining = data.threads
            .filter((thread) => c.threadAfter == null || BigInt(thread.id) > BigInt(c.threadAfter))
            .sort((a, b) =>
              BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0,
            );
          threads = remaining.slice(0, ctx.config.pageSize);
          next =
            remaining.length > ctx.config.pageSize
              ? { ...c, threadAfter: threads.at(-1)?.id ?? null }
              : ctx.config.messages && c.archiveChannels.length
                ? {
                    ...c,
                    stream: 'archives',
                    archiveIndex: 0,
                    archiveKind: 'public',
                    archiveBefore: null,
                  }
                : null;
        } else {
          const parent = c.archiveChannels[c.archiveIndex];
          if (!parent) return { fragments: [], activities: [], stats: {}, nextCursor: null };
          const advanceArchive = (): DiscordCursor | null => {
            return c.archiveIndex + 1 < c.archiveChannels.length
              ? {
                  ...c,
                  archiveIndex: c.archiveIndex + 1,
                  archiveKind: 'public',
                  archiveBefore: null,
                }
              : null;
          };
          if (c.archiveKind !== 'public' || !publicParents.has(parent.id))
            return { fragments: [], activities: [], stats: {}, nextCursor: advanceArchive() };
          const endpoint = 'threads/archived/public';
          let data: { threads: Channel[]; has_more: boolean };
          try {
            data = await api.request(
              `/channels/${parent.id}/${endpoint}`,
              {
                limit: ctx.config.pageSize,
                ...(c.archiveBefore ? { before: c.archiveBefore } : {}),
              },
              ctx.signal,
            );
          } catch (error) {
            if (!(error instanceof ApiError) || ![403, 404].includes(error.status)) throw error;
            return {
              fragments: [],
              activities: [],
              stats: { unavailableArchives: 1 },
              warnings: [
                `Discord ${c.archiveKind} thread archive in channel ${parent.id} is inaccessible; this history was not read.`,
              ],
              nextCursor: advanceArchive(),
            };
          }
          if (!Array.isArray(data.threads) || typeof data.has_more !== 'boolean')
            throw new Error('Discord returned malformed thread archive pagination.');
          threads = data.threads;
          if (threads.length > ctx.config.pageSize)
            throw new Error('Discord thread archive exceeded its requested page size.');
          if (threads.some((t) => t.parent_id !== parent.id))
            throw new Error('Discord returned a thread from another parent channel.');
          const last = threads.at(-1);
          const before = last?.thread_metadata?.archive_timestamp;
          if (data.has_more && (!before || before === c.archiveBefore))
            throw new Error('Discord archive cursor did not advance.');
          next = data.has_more ? { ...c, archiveBefore: before as string } : advanceArchive();
        }
        if (threads.some((t) => t.guild_id && t.guild_id !== ctx.config.guildId))
          throw new Error('Discord returned a thread from another server.');
        threads = threads.filter(
          (t) => [10, 11].includes(t.type) && t.parent_id && publicParents.has(t.parent_id),
        );
        const owners = new Map<string, User>();
        for (const thread of threads) {
          if (!thread.owner_id || owners.has(thread.owner_id)) continue;
          try {
            const user = await api.request<User>(`/users/${thread.owner_id}`, {}, ctx.signal);
            if (user.id !== thread.owner_id)
              throw new Error('Discord returned a mismatched thread owner.');
            owners.set(user.id, user);
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            warnings.push(
              `Discord thread owner ${thread.owner_id} is unavailable; its thread activity was omitted.`,
            );
          }
        }
        const humans = threads.filter(
          (thread) =>
            thread.owner_id && owners.has(thread.owner_id) && !owners.get(thread.owner_id)?.bot,
        );
        return {
          fragments: [...owners.values()]
            .filter((owner) => !owner.bot)
            .flatMap((owner) => userFragments(ctx, owner)),
          activities: humans.flatMap((t) =>
            t.owner_id
              ? [
                  activity(
                    ctx,
                    'discord',
                    `thread:${t.id}`,
                    t.owner_id,
                    'thread_created',
                    t.thread_metadata?.create_timestamp ??
                      new Date(Number((BigInt(t.id) >> 22n) + 1420070400000n)).toISOString(),
                    {
                      title: t.name,
                      guild_id: ctx.config.guildId,
                      thread_ref: `discord:thread:${t.id}`,
                    },
                    `https://discord.com/channels/${ctx.config.guildId}/${t.id}`,
                  ),
                ]
              : [],
          ),
          stats: { threads: humans.length, skippedThreads: threads.length - humans.length },
          warnings,
          nextCursor:
            ctx.config.messages && threads.length
              ? {
                  ...(next ?? c),
                  stream: 'thread_messages',
                  before: null,
                  messageHighWater: null,
                  threadBatch: {
                    channels: threads.map(({ id, name }) => ({ id, name })),
                    index: 0,
                    returnTo: next?.stream === 'archives' ? 'archives' : next ? 'threads' : 'done',
                  },
                }
              : next,
        };
      }
      const batch = c.stream === 'thread_messages' ? c.threadBatch : undefined;
      if (c.stream === 'thread_messages' && !batch)
        throw new Error('Invalid Discord thread message checkpoint.');
      const nextChannel = (): DiscordCursor | null => {
        if (batch) {
          if (batch.index + 1 < batch.channels.length)
            return {
              ...c,
              before: null,
              messageHighWater: null,
              threadBatch: { ...batch, index: batch.index + 1 },
            };
          return batch.returnTo === 'done'
            ? null
            : {
                ...c,
                stream: batch.returnTo,
                threadBatch: undefined,
                before: null,
                messageHighWater: null,
              };
        }
        return c.channelIndex + 1 < c.channels.length
          ? { ...c, channelIndex: c.channelIndex + 1, before: null, messageHighWater: null }
          : { ...c, stream: 'threads', before: null, messageHighWater: null };
      };
      const channel = batch ? batch.channels[batch.index] : c.channels[c.channelIndex];
      if (!channel) throw new Error('Invalid Discord message cursor: channel missing.');
      let rows: Message[];
      try {
        let publicChannel = visible.channels.some((c) => c.id === channel.id);
        if (batch) {
          const current = await api.request<Channel>(`/channels/${channel.id}`, {}, ctx.signal);
          publicChannel =
            current.id === channel.id &&
            [10, 11].includes(current.type) &&
            Boolean(current.parent_id && publicParents.has(current.parent_id)) &&
            (!current.guild_id || current.guild_id === ctx.config.guildId);
        }
        if (!publicChannel)
          return { fragments: [], activities: [], stats: {}, nextCursor: nextChannel() };
        rows = await api.request<Message[]>(
          `/channels/${channel.id}/messages`,
          { limit: ctx.config.pageSize, ...(c.before ? { before: c.before } : {}) },
          ctx.signal,
        );
      } catch (error) {
        if (!(error instanceof ApiError) || ![403, 404].includes(error.status)) throw error;
        return {
          fragments: [],
          activities: [],
          stats: {},
          warnings: [
            'Discord channel ' +
              channel.id +
              ' is inaccessible; grant View Channel and Read Message History to include it.',
          ],
          nextCursor: nextChannel(),
        };
      }
      const before = rows.at(-1)?.id;
      if (rows.length && before === c.before)
        throw new Error('Discord message cursor did not advance.');
      // Messages are newest-first. Keep walking backward until the previous
      // completed channel watermark; never advance it after just the first page.
      const previous = saved.channels[channel.id];
      const lower = c.incremental ? previous : undefined;
      const crossed = lower !== undefined && rows.some((row) => BigInt(row.id) <= BigInt(lower));
      const highWater = c.messageHighWater ?? rows[0]?.id ?? null;
      const more = rows.length === ctx.config.pageSize && Boolean(before) && !crossed;
      if (!more && highWater && (previous === undefined || BigInt(highWater) > BigInt(previous)))
        saved.channels[channel.id] = highWater;
      const messages = rows.filter(
        (m) =>
          !m.author.bot &&
          m.webhook_id == null &&
          (lower === undefined || BigInt(m.id) > BigInt(lower)),
      );
      // Only what a person wrote is a message. Discord also lists system
      // messages under the user they concern — "joined the server" (type 7,
      // the system channel's default welcome) under the joiner, pins, boosts,
      // "started a thread" — and counting those would credit a member who never
      // posted with a message on top of their join.
      const authored = messages.filter((m) => AUTHORED_MESSAGE_TYPES.has(m.type ?? 0));
      const resolveThread = messageThreads(ctx.config.guildId, channel.id, rows, (id) =>
        api.request<Message>(
          `/channels/${channel.id}/messages/${encodeURIComponent(id)}`,
          {},
          ctx.signal,
        ),
      );
      const threadRefs = new Map<string, string>();
      for (const message of authored) {
        const ref = batch ? `discord:thread:${channel.id}` : await resolveThread(message);
        if (ref) threadRefs.set(message.id, ref);
      }
      return {
        fragments: messages.flatMap((m) => userFragments(ctx, m.author)),
        activities: authored.map((m) => {
          const event = activity(
            ctx,
            'discord',
            `message:${m.id}`,
            m.author.id,
            'message',
            m.timestamp,
            {
              networkVisibility: 'public',
              channel_id: channel.id,
              ...(batch ? { thread_id: channel.id } : {}),
              ...(threadRefs.has(m.id) ? { thread_ref: threadRefs.get(m.id) } : {}),
              channel_name: channel.name,
              message_type: m.type,
              ...(m.type === 19 &&
              (m.message_reference?.type ?? 0) === 0 &&
              m.message_reference?.message_id &&
              m.message_reference.channel_id === channel.id &&
              (m.message_reference.guild_id === undefined ||
                m.message_reference.guild_id === ctx.config.guildId)
                ? {
                    reply_to_message_id: m.message_reference.message_id,
                  }
                : {}),
              reaction_count: m.reactions?.reduce((sum, r) => sum + r.count, 0) ?? 0,
            },
            `https://discord.com/channels/${ctx.config.guildId}/${channel.id}/${m.id}`,
            m.content,
          );
          const target = event.payload.reply_to_message_id;
          event.context = {
            version: 1,
            visibility: 'public',
            contentKey: event.externalId,
            ...(typeof target === 'string'
              ? {
                  response: {
                    kind: 'reply',
                    targetContentKey: `message:${target}`,
                    ...(m.referenced_message?.id === target &&
                    m.referenced_message.author &&
                    !m.referenced_message.author.bot
                      ? { targetIdentityExternalId: m.referenced_message.author.id }
                      : {}),
                  },
                }
              : {}),
          };
          return event;
        }),
        stats: { messages: authored.length },
        pieceStore: { ...ctx.pieceStore, 'discord:messages': saved },
        nextCursor: more && before ? { ...c, before, messageHighWater: highWater } : nextChannel(),
      };
    },
  };
}
export const discordConnector = createDiscordConnector();
