import { setTimeout as sleep } from 'node:timers/promises';
import {
  type ConnectorContext,
  ConnectorMonthlyBudgetError,
  ConnectorRateLimitError,
  ConnectorRequestError,
  verificationGuidance,
} from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyLimitError,
  readTextBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { z } from 'zod';
import { BUDGET_KEY, CircleBudget, type CircleConfig, type CircleOptionalScope } from './config.js';

export interface ClientOptions {
  fetch?: typeof fetch;
}
export type BudgetLedger = Map<string, CircleBudget>;
const savedBudget = (ctx: ConnectorContext<CircleConfig>) =>
  ctx.pieceStore?.[BUDGET_KEY] === undefined
    ? undefined
    : CircleBudget.parse(ctx.pieceStore[BUDGET_KEY]);
export function budgetSnapshot(
  ctx: ConnectorContext<CircleConfig>,
  ledger: BudgetLedger,
): CircleBudget {
  const now = Date.parse((ctx.processingNow ?? ctx.now)());
  const window = new Date(now).toISOString().slice(0, 7);
  const saved = savedBudget(ctx);
  const live = ledger.get(ctx.connectionId);
  return {
    window,
    attempts: Math.max(
      saved?.window === window ? saved.attempts : 0,
      live?.window === window ? live.attempts : 0,
    ),
    nextRequestAt: Math.max(saved?.nextRequestAt ?? 0, live?.nextRequestAt ?? 0),
  };
}
export const Page = z.object({
  page: z.number().int().positive(),
  per_page: z.number().int().positive(),
  has_next_page: z.boolean(),
  /** The total across pages, where Circle sends it. Only ever a cross-check. */
  count: z.number().int().nonnegative().nullable().optional().catch(null),
  records: z.array(z.record(z.string(), z.unknown())).max(100),
});
/**
 * A non-2xx from the Admin API, carrying the status so a caller can tell a row
 * that is *gone* from a source that is merely unwell. Only the former may be
 * skipped; a 500 must keep the checkpoint where it is and retry.
 */
export class CircleHttpError extends Error {
  constructor(
    readonly status: number,
    readonly service: 'Admin API' | 'Headless API' = 'Admin API',
  ) {
    super(
      `Circle ${service} returned HTTP ${status}. Check token, community access and API allowance.`,
    );
    this.name = 'CircleHttpError';
  }
}
/** The statuses that mean "this record will never resolve", not "try later". */
export function circleRecordGone(error: unknown): boolean {
  return error instanceof CircleHttpError && [403, 404, 410].includes(error.status);
}
export class CircleOptionalScopeError extends CircleHttpError {
  constructor(
    cause: CircleHttpError,
    readonly scope: CircleOptionalScope,
  ) {
    super(cause.status, cause.service);
    this.name = 'CircleOptionalScopeError';
  }
}
/**
 * A check that decides whether an optional read may happen said no: a demoted
 * admin, a missing Headless token, a binding that does not match. Thrown before
 * anything from the refused read reaches a page, so these guards keep their force
 * when the walk then leaves the phase instead of stopping.
 */
export class CircleScopeRefusal extends Error {
  constructor(
    message: string,
    readonly scope: CircleOptionalScope,
  ) {
    super(message);
    this.name = 'CircleScopeRefusal';
  }
}
/**
 * What a failed optional read means for the walk, or null when it must keep the
 * checkpoint and retry. An Admin 401 stays null: every required phase depends on
 * that token, so it is a connection failure and not an optional one.
 */
export function circleOptionalFailure(error: unknown): CircleOptionalScope | 'record' | null {
  if (error instanceof CircleOptionalScopeError || error instanceof CircleScopeRefusal)
    return error.scope;
  if (error instanceof CircleHttpError && error.service === 'Headless API' && error.status === 401)
    return 'headless-access';
  return circleRecordGone(error) ? 'record' : null;
}
export class CircleClient {
  constructor(
    private readonly ctx: ConnectorContext<CircleConfig>,
    private readonly options: ClientOptions = {},
    private readonly ledger: BudgetLedger = new Map(),
  ) {}
  /**
   * Start from what every process has spent, not only this one: the ledger is empty
   * after a restart, and the counter is where a webhook's calls are on record.
   */
  async syncBudget(): Promise<void> {
    const durable = await this.ctx.requestCounter?.read();
    if (!durable) return;
    const budget = budgetSnapshot(this.ctx, this.ledger);
    if (durable.period !== budget.window || durable.attempts <= budget.attempts) return;
    if (!this.ledger.has(this.ctx.connectionId) && this.ledger.size >= 10000) return;
    this.ledger.set(this.ctx.connectionId, { ...budget, attempts: durable.attempts });
  }
  private untilNextMonth(): ConnectorRateLimitError {
    return new ConnectorMonthlyBudgetError(new Date((this.ctx.processingNow ?? this.ctx.now)()));
  }
  /** Avoid spending the last few calls reminting an actor without finishing a batch. */
  requireBudget(attempts: number): void {
    const budget = budgetSnapshot(this.ctx, this.ledger);
    const usable = Math.max(1, Math.floor(this.ctx.config.monthlyRequestBudget * 0.9));
    if (attempts > usable)
      throw new Error('Circle request budget is too small for the selected Headless operation.');
    if (budget.attempts + attempts > usable) throw this.untilNextMonth();
  }
  async get(path: string, params: Record<string, string> = {}): Promise<unknown> {
    if (!this.ctx.credentials.token)
      throw new Error('Circle Admin API token is missing; store token in the connection vault.');
    return this.request(`/api/admin/v2/${path}`, `Token ${this.ctx.credentials.token}`, params);
  }
  async headlessAuth(memberId: string): Promise<unknown> {
    if (!this.ctx.credentials.headlessAuthToken)
      throw new CircleScopeRefusal(
        'Circle Headless Auth token is missing; store headlessAuthToken in the connection vault.',
        'headless-access',
      );
    if (!/^[1-9]\d{0,15}$/.test(memberId) || !Number.isSafeInteger(Number(memberId)))
      throw new Error('Circle Headless admin member ID is invalid.');
    if (memberId !== this.ctx.config.headlessMemberId)
      throw new Error('Circle Headless authentication is limited to its configured admin.');
    return this.request(
      '/api/v1/headless/auth_token',
      `Bearer ${this.ctx.credentials.headlessAuthToken}`,
      {},
      {
        community_member_id: Number(memberId),
      },
    );
  }
  async headlessGet(
    path: string,
    token: string,
    params: Record<string, string> = {},
  ): Promise<unknown> {
    // This client cannot become a general member API/DM proxy. Only the fixed
    // actor, selected-space verification, named-room metadata and course snapshots exist.
    if (
      !/^(community_member|spaces\/[1-9]\d*|courses\/[1-9]\d*\/quiz_attempts|chat_threads\/[1-9]\d*|messages\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(
        path,
      )
    )
      throw new Error('Circle Headless read path is not supported.');
    if (
      path.startsWith('messages/') &&
      path !== `messages/${this.ctx.config.chatAccessCheck?.roomUuid}`
    )
      throw new Error('Circle room metadata is limited to the selected chat access check.');
    if (
      path.startsWith('chat_threads/') &&
      path !== `chat_threads/${this.ctx.config.chatAccessCheck?.threadId}`
    )
      throw new Error('Circle thread metadata is limited to the selected chat access check.');
    return this.request(`/api/headless/v1/${path}`, `Bearer ${token}`, params);
  }
  /** Selected room only. Callers verify current actor/space/room binding before reading content. */
  async chatMessages(token: string, reference?: string): Promise<unknown> {
    const selected = this.ctx.config.chatAccessCheck;
    if (!this.ctx.config.chatEnabled || !selected)
      throw new Error('Circle chat collection is not enabled for a selected space.');
    if (
      reference !== undefined &&
      (!/^[1-9]\d{0,15}$/.test(reference) || !Number.isSafeInteger(Number(reference)))
    )
      throw new Error('Circle chat reference is invalid.');
    return this.request(
      `/api/headless/v1/messages/${selected.roomUuid}/chat_room_messages`,
      `Bearer ${token}`,
      {
        previous_per_page: String(this.ctx.config.pageSize),
        next_per_page: '0',
        ...(reference ? { id: reference } : {}),
      },
    );
  }
  /** Only thread IDs discovered inside the already-bound selected room reach this helper. */
  async chatThread(token: string, threadId: string): Promise<unknown> {
    if (
      !this.ctx.config.chatEnabled ||
      !this.ctx.config.chatAccessCheck ||
      !/^[1-9]\d{0,15}$/.test(threadId) ||
      !Number.isSafeInteger(Number(threadId))
    )
      throw new Error('Circle selected chat thread is invalid.');
    return this.request(`/api/headless/v1/chat_threads/${threadId}`, `Bearer ${token}`, {});
  }
  private async request(
    path: string,
    authorization: string,
    params: Record<string, string>,
    body?: Record<string, number>,
  ): Promise<unknown> {
    this.ctx.signal?.throwIfAborted();
    const budget = budgetSnapshot(this.ctx, this.ledger);
    const now = Date.parse((this.ctx.processingNow ?? this.ctx.now)());
    // This is conservative OCMGR accounting, not a provider billing counter.
    const usable = Math.max(1, Math.floor(this.ctx.config.monthlyRequestBudget * 0.9));
    if (budget.attempts >= usable) throw this.untilNextMonth();
    const delay = Math.max(0, budget.nextRequestAt - now);
    if (delay > 0 && (this.ctx.deferRateLimits || delay > 1000))
      throw new ConnectorRateLimitError(Math.ceil(delay / 1000));
    for (const [key, value] of this.ledger)
      if (value.window !== budget.window && value.nextRequestAt <= now) this.ledger.delete(key);
    if (!this.ledger.has(this.ctx.connectionId) && this.ledger.size >= 10000)
      throw new Error('Circle request ledger capacity reached; wait for next accounting window.');
    budget.attempts++;
    budget.nextRequestAt = now + delay + 1000;
    this.ledger.set(this.ctx.connectionId, budget);
    // On record before the call: a crash after it loses nothing. The piece store's
    // saved attempts form a floor, so initialising a counter preserves the current
    // period's usage. The ledger's own figure is no floor: it may already include
    // a concurrent call's add.
    if (this.ctx.requestCounter) {
      const saved = savedBudget(this.ctx);
      const total = await this.ctx.requestCounter.add(
        budget.window,
        saved?.window === budget.window ? saved.attempts : 0,
        1,
      );
      const live = this.ledger.get(this.ctx.connectionId);
      if (live?.window === budget.window) live.attempts = Math.max(live.attempts, total);
      // Another process took the last of it after this one's snapshot.
      if (total > usable) throw this.untilNextMonth();
    }
    if (delay > 0)
      await sleep(delay, undefined, this.ctx.signal ? { signal: this.ctx.signal } : {});
    const url = new URL(path, 'https://app.circle.so');
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const timeout = AbortSignal.timeout(30000);
    const signal = this.ctx.signal ? AbortSignal.any([timeout, this.ctx.signal]) : timeout;
    let response: Response;
    try {
      response = await (this.options.fetch ?? policyFetch)(url, {
        headers: {
          Authorization: authorization,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      // Invalid header values and transport implementations can echo credentials.
      throw new ConnectorRequestError(
        timeout.aborted ? 'timeout' : 'network',
        verificationGuidance.circle.transport,
        refusedDestination(error),
      );
    }
    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      const seconds =
        retry && /^\d+(\.\d+)?$/.test(retry)
          ? Number(retry)
          : retry && Number.isFinite(Date.parse(retry))
            ? Math.ceil(
                (Date.parse(retry) - Date.parse((this.ctx.processingNow ?? this.ctx.now)())) / 1000,
              )
            : 300;
      const safeSeconds = Number.isFinite(seconds)
        ? Math.min(86400, Math.max(1, Math.ceil(seconds)))
        : 300;
      budget.nextRequestAt =
        Date.parse((this.ctx.processingNow ?? this.ctx.now)()) + safeSeconds * 1000;
      // Cleanup cannot replace the rate limit or hold the request open forever.
      void response.body?.cancel().catch(() => undefined);
      throw new ConnectorRateLimitError(safeSeconds);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new CircleHttpError(
        response.status,
        path.startsWith('/api/admin/') ? 'Admin API' : 'Headless API',
      );
    }
    // Reject unexpectedly large rich-text responses before retaining them in memory.
    if (!response.body) throw new Error('Circle returned an empty response');
    let text: string;
    try {
      text = await readTextBounded(response, { maxBytes: 8 * 1024 * 1024, signal });
    } catch (error) {
      if (error instanceof ResponseBodyLimitError)
        throw new Error('Circle response exceeded 8 MiB; reduce pageSize.');
      throw new ConnectorRequestError(
        timeout.aborted ? 'timeout' : 'network',
        'Circle response stream failed',
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Circle returned invalid JSON');
    }
  }
  async page(path: string, page: number, params: Record<string, string> = {}) {
    const result = Page.parse(
      await this.get(path, {
        ...params,
        page: String(page),
        per_page: String(this.ctx.config.pageSize),
      }),
    );
    if (
      result.page !== page ||
      result.per_page !== this.ctx.config.pageSize ||
      result.records.length > this.ctx.config.pageSize
    )
      throw new Error('Circle returned unexpected pagination metadata');
    if (result.has_next_page && result.records.length === 0)
      throw new Error('Circle returned an empty non-terminal page');
    return result;
  }
}
