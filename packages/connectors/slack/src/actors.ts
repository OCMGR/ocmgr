import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { z } from 'zod';
import { SlackApiError, type SlackClient } from './api-client.js';
import type { SlackApiConfig } from './api-config.js';
import type { SlackUser } from './parse.js';

export const SLACK_ACTORS = 'slack:actors';
export const ACTOR_LOOKUPS_PER_PAGE = 20;
export const ACTOR_CACHE_LIMIT = 2000;
export const ACTOR_PAGE_LIMIT = 1000;
// At most ~400 KiB even for maximum-length IDs, leaving room in the shared
// 1 MiB piece store for poll and Tightknit state. Reject oversized input BEFORE Zod.
const CACHE_BYTES = 400 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
export const SlackActorId = z.string().min(1).max(128);
export const UNCLASSIFIED_ACTORS_WARNING =
  'Slack: activity by accounts Slack would not describe (user_not_found or user_not_visible) was left out. A removed account or Slack Connect visibility is the usual cause; if access returns, a full re-walk reads that activity.';
const Entry = z.object({
  human: z.boolean(),
  checkedAt: z.iso.datetime(),
  /** Slack would not describe this account: unclassified, so not a person and not a bot. */
  unavailable: z.literal(true).optional(),
});
const Cache = z.object({
  connectionId: z.string(),
  teamId: z.string(),
  entries: z.record(SlackActorId, Entry),
});

/** A graph identity is not evidence of a person: the graph can contain bots. */
export class SlackActors {
  private teamId: string | undefined;
  private entries = new Map<string, z.infer<typeof Entry>>();
  private readonly pendingSeeds: SlackUser[] = [];
  private readonly users = new Map<string, SlackUser>();
  private readonly erased = new Set<string>();
  private readonly unavailable = new Set<string>();
  private lookupsLeft = ACTOR_LOOKUPS_PER_PAGE;

  constructor(
    private readonly ctx: ConnectorContext<SlackApiConfig>,
    private readonly client: SlackClient,
    /** The token's workspace. A token never changes workspace, so a caller may remember it. */
    private readonly tokenTeam: () => Promise<unknown> = async () =>
      (await client.call<{ team_id?: string }>('auth.test')).data.team_id,
  ) {}

  seed(users: readonly SlackUser[]): void {
    if (this.teamId) for (const user of users) this.remember(user);
    else this.pendingSeeds.push(...users);
  }

  /** When Slack was asked. On a delayed webhook `now` is when the event was observed. */
  private clock(): string {
    return this.ctx.processingNow?.() ?? this.ctx.now();
  }

  private async ready(): Promise<void> {
    if (this.teamId) return;
    // Bind cached classifications to the actual token workspace, including
    // legacy unpinned connections. Never reuse one workspace's IDs in another.
    const teamId = await this.tokenTeam();
    if (typeof teamId !== 'string' || !teamId || teamId.length > 128)
      throw new Error('Slack returned invalid workspace metadata for account classification.');
    if (this.ctx.config.teamId && this.ctx.config.teamId !== teamId)
      throw new Error('Slack account classification requires the configured workspace.');
    const raw = this.ctx.pieceStore?.[SLACK_ACTORS];
    const bounded =
      typeof raw === 'object' &&
      raw !== null &&
      'entries' in raw &&
      typeof raw.entries === 'object' &&
      raw.entries !== null &&
      Object.keys(raw.entries).length <= ACTOR_CACHE_LIMIT &&
      Buffer.byteLength(JSON.stringify(raw)) <= CACHE_BYTES;
    const cached = Cache.safeParse(bounded ? raw : undefined);
    if (
      cached.success &&
      cached.data.connectionId === this.ctx.connectionId &&
      cached.data.teamId === teamId
    ) {
      const now = Date.parse(this.clock());
      for (const [id, entry] of Object.entries(cached.data.entries)) {
        const age = now - Date.parse(entry.checkedAt);
        if (age >= 0 && age < TTL_MS) this.entries.set(id, entry);
      }
    }
    this.teamId = teamId;
    for (const user of this.pendingSeeds) this.remember(user);
    this.pendingSeeds.length = 0;
  }

  private remember(user: SlackUser): boolean {
    if (!SlackActorId.safeParse(user?.id).success) return false;
    // Slackbot is explicitly exceptional: Slack reports is_bot=false for it.
    // is_app_user is no evidence: it means a user who authorised the calling app.
    const bot = user.id === 'USLACKBOT' || user.is_bot === true;
    // Missing metadata is unknown, never a positive human classification.
    if (!bot && user.is_bot !== false) return false;
    this.put(user.id, { human: !bot, checkedAt: this.clock() });
    this.users.set(user.id, user);
    return true;
  }

  private put(id: string, entry: z.infer<typeof Entry>): void {
    this.entries.delete(id);
    this.entries.set(id, entry);
    while (this.entries.size > ACTOR_CACHE_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** Unknown IDs are checkpointed, not silently dropped or treated as people. */
  async resolve(ids: readonly string[]): Promise<string[]> {
    if (!ids.length && !this.pendingSeeds.length) return [];
    await this.ready();
    let unique = [...new Set(ids)].filter((id) => id !== 'USLACKBOT');
    if (
      unique.length > ACTOR_PAGE_LIMIT ||
      unique.some((id) => !SlackActorId.safeParse(id).success)
    )
      throw new Error(
        'Slack account classification exceeds 1,000 actors per page. Reduce messagesPerPage or membersPerPage and retry; the source page has not advanced.',
      );
    for (const id of (await this.ctx.erasedIdentityExternalIds?.(unique)) ?? []) {
      this.erased.add(id);
      this.entries.delete(id);
      this.users.delete(id);
    }
    unique = unique.filter((id) => !this.erased.has(id));
    // Preserve this page's already-known people while inserting new IDs. A
    // page fits entirely in the cache, including across classification cursors.
    for (const id of unique) {
      const entry = this.entries.get(id);
      if (entry) {
        this.entries.delete(id);
        this.entries.set(id, entry);
      }
    }
    const unknown = unique.filter((id) => !this.entries.has(id));
    const batch = unknown.slice(0, this.lookupsLeft);
    for (const id of batch) await this.lookup(id);
    for (const id of unique) if (this.entries.get(id)?.unavailable) this.unavailable.add(id);
    return unknown.slice(batch.length);
  }

  private async lookup(id: string): Promise<SlackUser | undefined> {
    this.lookupsLeft--;
    // These two say this one account cannot be read, so retrying cannot help
    // and throwing would hold the whole source page forever. Cached so that a
    // page with more of them than one pass may look up still settles. Every
    // other failure may be about the token or Slack, and still fails closed.
    const response = await this.client
      .call<{ user?: SlackUser }>('users.info', { user: id })
      .catch((error: unknown) => {
        if (
          error instanceof SlackApiError &&
          ['user_not_found', 'user_not_visible'].includes(error.code)
        )
          return null;
        throw error;
      });
    if (response === null) {
      this.put(id, { human: false, checkedAt: this.clock(), unavailable: true });
      this.users.delete(id);
      this.unavailable.add(id);
      return undefined;
    }
    const user = response.data.user;
    if (!user || user.id !== id || !this.remember(user))
      throw new Error(
        'Slack returned incomplete account classification; retry after checking access.',
      );
    return user;
  }

  /** Profiles stay transient. A companion may checkpoint resolved fragments
   * when this same page-wide request budget is exhausted. */
  async profile(id: string): Promise<SlackUser | undefined> {
    const cached = this.users.get(id);
    if (cached) return cached;
    if (this.lookupsLeft <= 0) return undefined;
    return this.lookup(id);
  }

  /** Accounts this page referenced that Slack would not describe. */
  get unavailableCount(): number {
    return this.unavailable.size;
  }

  human(id: string): boolean {
    return !this.erased.has(id) && id !== 'USLACKBOT' && this.entries.get(id)?.human === true;
  }

  store(base: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!this.teamId) return base ?? {};
    return {
      ...base,
      [SLACK_ACTORS]: {
        connectionId: this.ctx.connectionId,
        teamId: this.teamId,
        entries: Object.fromEntries(this.entries),
      },
    };
  }
}

export function actorIds(fragments: IdentityFragment[], activities: ActivityEvent[]): string[] {
  return [
    ...new Set([
      ...fragments.map((fragment) => fragment.externalId),
      ...activities.map((activity) => activity.identityExternalId),
    ]),
  ];
}
