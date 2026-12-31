import {
  type BackfillPage,
  type ConnectorContext,
  ConnectorRateLimitError,
  PieceCredentialError,
  textPrefix,
} from '@ocmgr/core';
import { z } from 'zod';
import type { PieceMapping } from './catalogue.js';
import { mapPieceResult } from './connector.js';
import {
  callPiece,
  type PieceConfig,
  PieceHttpError,
  type PieceRuntime,
  readRetryAfterSeconds,
} from './runtime.js';

const Id = z.string().regex(/^[A-Za-z0-9]{6,32}$/);
const Token = z.string().min(1).max(256);
const Form = z.object({ id: Id, title: z.string().max(1000) });
const MAX_FORMS = 1000;
export const TypeformOverrides = z
  .record(
    Id,
    z.strictObject({
      email_field_ref: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      identity_field: z
        .string()
        .regex(/^[A-Za-z0-9_]{1,64}$/)
        .optional(),
    }),
  )
  .refine((value) => Object.keys(value).length <= MAX_FORMS, 'At most 1000 form overrides');
const Census = z.strictObject({
  page: z.number().int().min(1).max(5),
  forms: z.array(Form).max(MAX_FORMS),
  complete: z.boolean(),
});
const Walk = z.strictObject({
  census: Census,
  index: z.number().int().min(0).max(MAX_FORMS),
  before: Token.nullable(),
});
const Subscription = z.strictObject({
  fingerprint: z.string().max(64),
  misses: z.number().int().min(0).max(2),
  active: z.boolean(),
  pending: z.boolean().default(false),
  recheckGrant: z.literal(true).optional(),
});
const Counts = z.strictObject({
  formsDiscovered: z.number().int().nonnegative(),
  formsSubscribed: z.number().int().nonnegative(),
  formsUnavailable: z.number().int().nonnegative(),
});
const Lifecycle = z.strictObject({
  cycleFingerprint: z.string().max(64).default(''),
  census: Census,
  index: z.number().int().min(0).max(MAX_FORMS),
  subscriptions: z.record(Id, Subscription),
  cleanup: z.array(Id).max(MAX_FORMS),
  unavailable: z.number().int().nonnegative().default(0),
  complete: z.boolean(),
  /** The last finished cycle, reported until the census in progress finishes. */
  completed: Counts.nullable().default(null),
});
type Ctx = ConnectorContext<PieceConfig>;
const empty = (): BackfillPage => ({ fragments: [], activities: [], nextCursor: null, stats: {} });
const census = () => ({ page: 1, forms: [], complete: false });
const bounded = <T>(value: T): T => {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 512 * 1024)
    throw new PieceCredentialError(
      'Typeform account exceeds the 512 KiB checkpoint limit. Use single-form sources.',
    );
  return value;
};
const row = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export type TypeformRequest = (
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  query?: Record<string, unknown>,
  body?: unknown,
) => Promise<unknown>;

/** Fixed reviewed API origin through the pinned piece's checked custom action. */
export function typeformRequest(
  mapping: PieceMapping,
  ctx: Ctx,
  runtime: PieceRuntime,
): TypeformRequest {
  return async (method, path, query = {}, body) => {
    const outcome = await callPiece(
      mapping,
      ctx,
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: {
          method,
          url: { url: path },
          headers: {},
          queryParams: query,
          body_type: body === undefined ? 'none' : 'json',
          ...(body === undefined ? {} : { body: { data: body } }),
          failsafe: false,
          timeout: 30,
          followRedirects: false,
        },
      },
      runtime,
      30_000,
    );
    const result = row(outcome.result);
    const status = Number(result.status ?? 200);
    if (status === 429 || status === 503)
      throw new ConnectorRateLimitError(readRetryAfterSeconds(row(result.headers)));
    if (status < 200 || status >= 300) throw new PieceHttpError(status);
    return result.body;
  };
}

/** One page; never prune subscriptions until an entire bounded census succeeds. */
async function listPage(read: TypeformRequest, current: z.infer<typeof Census>) {
  const body = row(await read('GET', '/forms', { page: current.page, page_size: 200 }));
  const parsed = z
    .object({ items: z.array(Form).max(200), page_count: z.number().int().min(0).max(5) })
    .safeParse(body);
  if (!parsed.success)
    throw new PieceCredentialError(
      'Typeform form discovery exceeded its supported bound or returned invalid metadata. Use single-form sources.',
    );
  const known = new Map(current.forms.map((form) => [form.id, form]));
  for (const form of parsed.data.items) known.set(form.id, form);
  if (known.size > MAX_FORMS)
    throw new PieceCredentialError('Typeform supports at most 1000 accessible forms per source.');
  const complete = current.page >= parsed.data.page_count;
  return bounded({
    page: complete ? current.page : current.page + 1,
    forms: [...known.values()],
    complete,
  });
}

/** Only explicitly chosen identity inputs are read; unknown forms stay anonymous. */
export function mapTypeformAll(
  mapping: PieceMapping,
  ctx: Ctx,
  form: { id: string; title: string },
  records: unknown,
  stream = 'responses',
) {
  const id = Id.parse(form.id);
  const override = TypeformOverrides.parse(ctx.config.form_overrides ?? {})[id] ?? {};
  const config = {
    ...ctx.config,
    form_id: id,
    email_field_ref: undefined,
    identity_field: undefined,
    ...override,
  };
  const items = Array.isArray(records) ? records : [records];
  const page = mapPieceResult(
    mapping,
    stream,
    items.map((record) => ({ ...row(record), ocmgr_parent: form })),
    { ...ctx, config },
  );
  // Forms can use different hidden-ID vocabularies. Never turn coincidentally
  // equal hidden IDs or response tokens into the same account across forms.
  const actor = (value: string) => `form:${id}:${value}`;
  page.fragments = page.fragments.map((fragment) => ({
    ...fragment,
    externalId: actor(fragment.externalId),
  }));
  page.activities = page.activities.map((activity) => ({
    ...activity,
    externalId: `form:${id}:${activity.externalId}`,
    identityExternalId: actor(activity.identityExternalId),
    // `threadRefOf` reads the payload; an activity has no thread field of its own.
    payload: { ...activity.payload, thread_ref: `typeform:form:${id}` },
  }));
  return page;
}

/** Explicit history: paginated census, then one response page for one form. */
export async function typeformAllBackfill(
  mapping: PieceMapping,
  ctx: Ctx,
  cursor: unknown,
  read: TypeformRequest,
) {
  const state =
    cursor == null ? { census: census(), index: 0, before: null } : Walk.parse(bounded(cursor));
  const page = empty();
  if (!state.census.complete) {
    state.census = await listPage(read, state.census);
    page.stats.requests = 1;
    return {
      page,
      cursor: state.census.complete && !state.census.forms.length ? null : bounded(state),
    };
  }
  const form = state.census.forms[state.index];
  if (!form) return { page, cursor: null };
  try {
    const body = row(
      await read('GET', `/forms/${form.id}/responses`, {
        page_size: 1000,
        completed: 'true',
        ...(state.before ? { before: state.before } : {}),
      }),
    );
    const items = z.array(z.unknown()).max(1000).safeParse(body.items);
    if (!items.success)
      throw new PieceCredentialError('Typeform returned an invalid response page.');
    const mapped = mapTypeformAll(mapping, ctx, form, items.data);
    let before: string | null = null;
    if (items.data.length === 1000) {
      const token = Token.safeParse(row(items.data.at(-1)).token);
      if (!token.success || token.data === state.before)
        throw new PieceCredentialError(
          'Typeform response pagination did not advance. Restart the import.',
        );
      before = token.data;
    }
    const next = { ...state, before, index: before ? state.index : state.index + 1 };
    return {
      page: { ...mapped, stats: { ...mapped.stats, requests: 1, formsRead: 1 } },
      cursor: next.index >= state.census.forms.length ? null : bounded(next),
    };
  } catch (error) {
    if (!(error instanceof PieceHttpError) || ![403, 404].includes(error.status)) throw error;
    page.stats.formsUnavailable = 1;
    const next = { ...state, index: state.index + 1, before: null };
    return { page, cursor: next.index >= state.census.forms.length ? null : bounded(next) };
  }
}

export const TYPEFORM_ALL_STATE = 'typeform:all';
/** Retain remote cleanup IDs while a replacement grant discovers its own forms. */
export function typeformStateAfterRegrant(previous: unknown) {
  const result = Lifecycle.safeParse(previous);
  if (!result.success) return null;
  const subscriptions = Object.fromEntries(
    Object.entries(result.data.subscriptions).map(([id, entry]) => [
      id,
      { ...entry, fingerprint: '', recheckGrant: true, misses: 0 },
    ]),
  );
  return {
    ...result.data,
    subscriptions,
    census: census(),
    index: 0,
    completed: null,
    complete: false,
    unavailable: 0,
    cleanup: [],
  };
}

/** One provider request per tick. PUT/DELETE use stable tags and are retry-safe. */
export async function reconcileTypeformAll(
  ctx: Ctx,
  webhookUrl: string | undefined,
  fingerprint: string | undefined,
  read: TypeformRequest,
) {
  const previous = ctx.pieceStore?.[TYPEFORM_ALL_STATE];
  let state =
    previous === undefined
      ? ({
          cycleFingerprint: fingerprint ?? '',
          census: census(),
          index: 0,
          subscriptions: {},
          cleanup: [],
          unavailable: 0,
          complete: false,
          completed: null,
        } as z.infer<typeof Lifecycle>)
      : Lifecycle.parse(bounded(previous));
  if (Object.keys(state.subscriptions).length > MAX_FORMS)
    throw new PieceCredentialError('Typeform subscription state exceeds its supported bound.');
  if (state.complete || (ctx.config.enabled && state.cycleFingerprint !== fingerprint))
    state = {
      ...state,
      cycleFingerprint: fingerprint ?? '',
      census: census(),
      index: 0,
      cleanup: [],
      unavailable: 0,
      complete: false,
    };
  const page = empty();
  const finish = () => ({
    page,
    store: { ...ctx.pieceStore, [TYPEFORM_ALL_STATE]: bounded(state) },
    complete: state.complete,
  });
  const tag = `/webhooks/ocmgr-${ctx.connectionId}`;
  if (!ctx.config.enabled) {
    // Those counts describe subscriptions this is about to remove.
    state.completed = null;
    const id = Object.keys(state.subscriptions).find(
      (key) => state.subscriptions[key]?.active || state.subscriptions[key]?.pending,
    );
    if (!id) {
      state.complete = true;
      return finish();
    }
    try {
      await read('DELETE', `/forms/${Id.parse(id)}${tag}`);
    } catch (error) {
      if (!(error instanceof PieceHttpError) || ![403, 404].includes(error.status)) throw error;
    }
    delete state.subscriptions[id];
    return finish();
  }
  if (
    !webhookUrl ||
    (ctx.credentials.secret?.length ?? 0) < 32 ||
    (ctx.credentials.webhookSigningKey?.length ?? 0) < 32 ||
    !fingerprint
  )
    throw new PieceCredentialError(
      'Prepare the Typeform webhook URL and signing secrets before enabling all forms.',
    );
  if (!state.census.complete) {
    state.census = await listPage(read, state.census);
    if (state.census.complete) {
      const seen = new Set(state.census.forms.map((form) => form.id));
      for (const [id, entry] of Object.entries(state.subscriptions)) {
        entry.misses = seen.has(id) ? 0 : Math.min(2, entry.misses + 1);
        if (entry.misses >= 2) {
          if (entry.active || entry.pending) state.cleanup.push(id);
          else delete state.subscriptions[id];
        }
      }
    }
    return finish();
  }
  while (state.index < state.census.forms.length) {
    const form = state.census.forms[state.index];
    if (!form) break;
    if (
      state.subscriptions[form.id]?.active &&
      state.subscriptions[form.id]?.fingerprint === fingerprint
    ) {
      state.index++;
      continue;
    }
    if (!state.subscriptions[form.id] && Object.keys(state.subscriptions).length >= MAX_FORMS) {
      // Keep existing subscriptions until two complete censuses and a detail
      // check confirm a loss. Try cleanup first, then retry this same form.
      if (state.cleanup.length) break;
      // No confirmed departure yet. Revisit the new form in the next census.
      state.index++;
      continue;
    }
    // Persist intent on an earlier tick than the provider request. Even a
    // timeout/crash after PUT, or a concurrent disable, retains the stable tag
    // to clean up. Pending deliveries retry until the result commits.
    if (!state.subscriptions[form.id]?.pending) {
      state.subscriptions[form.id] = { fingerprint: '', misses: 0, active: false, pending: true };
      return finish();
    }
    try {
      await read(
        'PUT',
        `/forms/${form.id}${tag}`,
        {},
        {
          url: webhookUrl,
          enabled: true,
          secret: ctx.credentials.webhookSigningKey,
          verify_ssl: true,
        },
      );
      state.subscriptions[form.id] = { fingerprint, misses: 0, active: true, pending: false };
    } catch (error) {
      if (!(error instanceof PieceHttpError) || ![403, 404].includes(error.status)) throw error;
      state.subscriptions[form.id] = { fingerprint: '', misses: 0, active: false, pending: false };
      state.unavailable++;
      page.stats.formsUnavailable = 1;
    }
    state.index++;
    return finish();
  }
  const removed = state.cleanup.shift();
  if (removed) {
    // Page-based listing can drift during writes. A missing row alone is never
    // enough to revoke a working subscription; confirm loss with its detail API.
    try {
      const detail = await read('GET', `/forms/${removed}`);
      if (state.subscriptions[removed]?.pending) {
        const form = Form.safeParse(detail);
        if (!form.success || form.data.id !== removed)
          throw new PieceCredentialError('Typeform returned invalid form metadata.');
        if (state.census.forms.length >= MAX_FORMS)
          throw new PieceCredentialError('Typeform form discovery exceeded its supported bound.');
        state.census.forms.push(form.data);
      }
    } catch (error) {
      if (!(error instanceof PieceHttpError) || ![403, 404].includes(error.status)) throw error;
      delete state.subscriptions[removed];
      state.unavailable++;
      page.stats.formsUnavailable = 1;
    }
    return finish();
  }
  state.complete = true;
  state.completed = {
    formsDiscovered: state.census.forms.length,
    formsSubscribed: Object.values(state.subscriptions).filter(
      (entry) => entry.active && !entry.recheckGrant,
    ).length,
    formsUnavailable: state.unavailable,
  };
  Object.assign(page.stats, state.completed);
  return finish();
}

export function typeformCoverage(ctx: Ctx) {
  const state = Lifecycle.safeParse(ctx.pieceStore?.[TYPEFORM_ALL_STATE]);
  if (!state.success) return { coverageAvailable: false };
  // A census restarts every cycle, so a healthy source is mid-census for part of
  // each one. Only a source that has never finished one reports it as incomplete.
  return {
    coverageAvailable: true,
    ...(state.data.completed ?? {
      formsDiscovered: state.data.census.forms.length,
      formsSubscribed: Object.values(state.data.subscriptions).filter(
        (entry) => entry.active && !entry.recheckGrant,
      ).length,
      formsUnavailable: state.data.unavailable,
    }),
    discoveryComplete: state.data.complete || state.data.completed !== null,
  };
}

/**
 * A delivery that beat its subscription's commit. It carries a delay so that
 * ingestion defers it as received: a plain error marks it failed, the recovery
 * sweep skips failed rows, and it would then need a manual replay (ADR 0028).
 */
class TypeformSubscriptionPendingError extends Error {
  readonly retryAfterSeconds = 60;
  constructor() {
    super('Typeform subscription setup is still committing; retry this delivery.');
    this.name = 'TypeformSubscriptionPendingError';
  }
}

export function typeformSubscriptionStatus(store: Ctx['pieceStore'], payload: unknown) {
  const form = Id.safeParse(row(row(payload).form_response).form_id);
  const state = Lifecycle.safeParse(store?.[TYPEFORM_ALL_STATE]);
  if (!form.success || !state.success) return 'unavailable';
  const subscription = state.data.subscriptions[form.data];
  if (subscription?.recheckGrant)
    return state.data.census.forms.some((item) => item.id === form.data)
      ? 'pending'
      : 'unavailable';
  if (
    subscription?.pending ||
    (!subscription && state.data.census.forms.some((item) => item.id === form.data))
  )
    return 'pending';
  return subscription?.active ? 'active' : 'unavailable';
}

/** Reject old/revoked/unknown form deliveries, even if the shared HMAC is valid. */
export function typeformAllWebhook(mapping: PieceMapping, ctx: Ctx, payload: unknown) {
  const response = row(row(payload).form_response);
  const id = response.form_id;
  const status = typeformSubscriptionStatus(ctx.pieceStore, payload);
  if (status === 'pending') throw new TypeformSubscriptionPendingError();
  if (status === 'unavailable' || typeof id !== 'string') {
    return { ...empty(), stats: { formsUnavailable: 1 } };
  }
  return mapTypeformAll(
    mapping,
    ctx,
    { id, title: textPrefix(String(row(response.definition).title ?? ''), 1000) },
    response,
    'submissions',
  );
}
