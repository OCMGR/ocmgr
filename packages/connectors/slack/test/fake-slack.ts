/**
 * A `fetch` that serves the recorded fixtures under `./fixtures/api` the way
 * slack.com/api would: form-encoded POSTs, `{ok: true, …}` bodies, cursor
 * paging through `response_metadata.next_cursor`, `x-oauth-scopes` on every
 * response, and — on demand — the failure modes the connector has to survive
 * (429 with `Retry-After`, `missing_scope`, `not_in_channel`).
 *
 * The cursor is the offset into the list, as a string. Slack's is opaque, and
 * so is this one as far as the connector is concerned.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dirname, 'fixtures', 'api');

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as T;
}

export const ALL_SCOPES = [
  'users:read',
  'users:read.email',
  'users.profile:read',
  'team:read',
  'channels:read',
  'channels:join',
  'channels:history',
  'reactions:read',
];

export interface FakeOptions {
  /** Scopes reported in `x-oauth-scopes`; default every scope in the manifest. */
  scopes?: string[];
  /**
   * Behave like an install without `users:read.email`: no `profile.email` on
   * any member, and the scope absent from the header.
   */
  noEmailScope?: boolean;
  /** Answer the first call to each of these methods with 429 + `Retry-After: 3`. */
  rateLimitOnce?: string[];
  /** Answer *every* call to these methods with 429 (the connector must give up and degrade). */
  rateLimitAlways?: string[];
  /** Answer these methods with `{ok: false, error: 'missing_scope'}`. */
  missingScope?: string[];
  /** Channel ids whose `conversations.history` answers `not_in_channel` until joined. */
  notInChannel?: string[];
  /** Answer the first call to each of these methods with a 500. */
  serverErrorOnce?: string[];
  /**
   * Serve only these members from `users.list`, in this order. The fixture rows
   * themselves are untouched: this is the workspace's own list order, which is
   * the thing `verify`'s probe is at the mercy of.
   */
  userIds?: string[];
}

export interface FakeSlack {
  fetch: typeof fetch;
  /** `method` of every call, in order. */
  calls: string[];
  /** Parameters of every call, in order. */
  params: Array<Record<string, string>>;
  /** Channels the bot has joined through `conversations.join`. */
  joined: string[];
  /** The served history, per channel; a test may add messages between runs. */
  history: Record<string, Array<Record<string, unknown>>>;
  threads: Record<string, Array<Record<string, unknown>>>;
}

interface Member {
  id: string;
  is_bot?: boolean;
  profile?: Record<string, unknown>;
}

export function fakeSlack(options: FakeOptions = {}): FakeSlack {
  const calls: string[] = [];
  const params: Array<Record<string, string>> = [];
  const joined: string[] = [];
  const rateLimitPending = new Set(options.rateLimitOnce ?? []);
  const serverErrorPending = new Set(options.serverErrorOnce ?? []);
  const rateLimitAlways = new Set(options.rateLimitAlways ?? []);
  const missingScope = new Set(options.missingScope ?? []);
  const notInChannel = new Set(options.notInChannel ?? []);
  const scopes = (options.scopes ?? ALL_SCOPES).filter(
    (s) => !(options.noEmailScope === true && s === 'users:read.email'),
  );

  const users = fixture<Member[]>('users');
  const listed =
    options.userIds === undefined
      ? users
      : options.userIds.map((id) => {
          const member = users.find((u) => u.id === id);
          if (member === undefined) throw new Error(`no fixture user ${id}`);
          return member;
        });
  const channels = fixture<Record<string, unknown>[]>('channels');
  const members = fixture<Record<string, string[]>>('members');
  const history = fixture<Record<string, Array<Record<string, unknown>>>>('history');
  const threads: Record<string, Array<Record<string, unknown>>> = {};
  const profiles = fixture<Record<string, unknown>>('profiles');
  const team = fixture<Record<string, unknown>>('team');

  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    'content-type': 'application/json; charset=utf-8',
    'x-oauth-scopes': scopes.join(','),
    ...extra,
  });
  const ok = (body: Record<string, unknown>): Response =>
    new Response(JSON.stringify({ ok: true, ...body }), { status: 200, headers: headers() });
  const fail = (error: string, extra: Record<string, unknown> = {}): Response =>
    new Response(JSON.stringify({ ok: false, error, ...extra }), {
      status: 200,
      headers: headers(),
    });

  /** One page of `list`, plus the `next_cursor` Slack would send with it. */
  const page = (key: string, list: unknown[], p: Record<string, string>): Response => {
    const limit = Number(p.limit ?? '100');
    const from = Number(p.cursor ?? '0');
    const slice = list.slice(from, from + limit);
    const next = from + limit;
    return ok({
      [key]: slice,
      ...(next < list.length ? { response_metadata: { next_cursor: String(next) } } : {}),
    });
  };

  /** An install without `users:read.email` gets the member object minus the address. */
  const withoutEmail = (m: Member): Member => {
    if (options.noEmailScope !== true) return m;
    const { email: _dropped, ...profile } = m.profile ?? {};
    return { ...m, profile };
  };

  const doFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input);
    const method = url.slice(url.lastIndexOf('/') + 1);
    const body = new URLSearchParams(String(init?.body ?? ''));
    const p = Object.fromEntries(body.entries());
    calls.push(method);
    params.push(p);

    if (serverErrorPending.delete(method)) {
      return new Response('upstream error', { status: 500, headers: headers() });
    }
    if (rateLimitAlways.has(method) || rateLimitPending.delete(method)) {
      return new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
        status: 429,
        headers: headers({ 'retry-after': '3' }),
      });
    }
    if (missingScope.has(method)) {
      return fail('missing_scope', { needed: 'users.profile:read', provided: scopes.join(',') });
    }

    switch (method) {
      case 'auth.test':
        return ok({
          url: 'https://acme-community.slack.com/',
          team: team.name,
          team_id: team.id,
          user: 'ocmgr',
          user_id: 'U0BOT',
          bot_id: 'B0BOT',
        });
      case 'team.info':
        return ok({ team });
      case 'users.list':
        return page('members', listed.map(withoutEmail), p);
      case 'users.info': {
        // Any fixture member, listed or not: one who joined after the list was read.
        const user =
          users.find((u) => u.id === p.user) ??
          (p.user === 'U1' ? { id: 'U1', is_bot: false } : undefined);
        return user === undefined ? fail('user_not_found') : ok({ user: withoutEmail(user) });
      }
      case 'users.profile.get': {
        const profile = profiles[p.user ?? ''];
        return profile === undefined ? fail('user_not_found') : ok({ profile });
      }
      case 'conversations.list': {
        const list = channels.filter(
          (c) => p.exclude_archived !== 'true' || c.is_archived !== true,
        );
        return page('channels', list, p);
      }
      case 'conversations.info': {
        const channel = channels.find((c) => c.id === p.channel);
        return channel ? ok({ channel }) : fail('channel_not_found');
      }
      case 'conversations.members': {
        const list = members[p.channel ?? ''];
        return list === undefined ? fail('channel_not_found') : page('members', list, p);
      }
      case 'conversations.join': {
        joined.push(p.channel ?? '');
        notInChannel.delete(p.channel ?? '');
        return ok({ channel: { id: p.channel } });
      }
      case 'conversations.replies': {
        const list = threads[`${p.channel}:${p.ts}`];
        if (!list) return fail('thread_not_found');
        return page(
          'messages',
          list.filter((m) => !p.oldest || Number(m.ts) > Number(p.oldest)),
          p,
        );
      }
      case 'conversations.history': {
        if (notInChannel.has(p.channel ?? '')) return fail('not_in_channel');
        const list = history[p.channel ?? ''];
        if (list === undefined) return fail('channel_not_found');
        // `oldest` is exclusive, as Slack's is without `inclusive`.
        const oldest = p.oldest === undefined ? null : Number(p.oldest);
        return page(
          'messages',
          oldest === null ? list : list.filter((m) => Number(m.ts) > oldest),
          p,
        );
      }
      default:
        return fail('unknown_method');
    }
  };

  return { fetch: doFetch, calls, params, joined, history, threads };
}
