import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, pieceConfigSchema } from '../src/connector.js';
import { PieceHttpError } from '../src/runtime.js';
import {
  mapTypeformAll,
  reconcileTypeformAll,
  TYPEFORM_ALL_STATE,
  type TypeformRequest,
  typeformAllBackfill,
  typeformAllWebhook,
  typeformCoverage,
  typeformStateAfterRegrant,
  typeformSubscriptionStatus,
} from '../src/typeform-all.js';
import { context, fakeRuntime } from './breadth-fakes.js';

const mapping = pieceMapping('typeform');
const a = { id: 'FormAA', title: 'Survey A' };
const b = { id: 'FormBB', title: 'Survey B' };
const response = {
  token: 'same-token',
  submitted_at: '2026-10-31T12:00:00Z',
  hidden: { member_id: 'SECRET-ID' },
  answers: [{ email: 'never@example.com', field: { ref: 'email' } }, { text: 'SECRET-ANSWER' }],
};
const ctx = () => ({
  ...context({ enabled: true, form_mode: 'all' }),
  credentials: { secret: 'g'.repeat(32), webhookSigningKey: 's'.repeat(32) },
});
const url = 'https://receiver.example/webhook';
async function reconcile(read: TypeformRequest, initial = ctx(), ticks = 30) {
  let current = initial;
  for (let i = 0; i < ticks; i++) {
    const result = await reconcileTypeformAll(current, url, 'f'.repeat(64), read);
    current = { ...current, pieceStore: result.store };
    if (result.complete) return { current, result };
  }
  throw new Error('Lifecycle did not terminate');
}

describe('all accessible Typeform forms', () => {
  it('retains cleanup IDs while a new grant establishes its own active subscriptions', async () => {
    const first = await reconcile(async (_method, path) =>
      path === '/forms' ? { items: [a, b], page_count: 1 } : {},
    );
    const store = {
      [TYPEFORM_ALL_STATE]: typeformStateAfterRegrant(
        first.current.pieceStore?.[TYPEFORM_ALL_STATE],
      ),
    };
    const status = (state: typeof first.current.pieceStore, id: string) =>
      typeformSubscriptionStatus(state, { form_response: { form_id: id } });
    expect(status(store, a.id)).toBe('unavailable');
    expect(typeformCoverage({ ...ctx(), pieceStore: store })).toMatchObject({ formsSubscribed: 0 });
    const removed: string[] = [];
    await reconcileTypeformAll(
      { ...ctx(), config: { enabled: false, form_mode: 'all' }, pieceStore: store },
      url,
      'f'.repeat(64),
      async (method, path) => {
        expect(method).toBe('DELETE');
        removed.push(path);
        return {};
      },
    );
    expect(removed[0]).toContain(a.id);
    const next = await reconcile(
      async (_method, path) => (path === '/forms' ? { items: [b], page_count: 1 } : {}),
      { ...ctx(), pieceStore: store },
    );
    expect(status(next.current.pieceStore, b.id)).toBe('active');
    expect(status(next.current.pieceStore, a.id)).toBe('unavailable');
    expect(typeformCoverage(next.current)).toMatchObject({
      formsDiscovered: 1,
      formsSubscribed: 1,
    });
  });

  it('does not report zero coverage when verification has no lifecycle checkpoint', async () => {
    expect(typeformCoverage(ctx())).toEqual({ coverageAvailable: false });
    const listed = await reconcileTypeformAll(ctx(), url, 'f'.repeat(64), async () => ({
      items: [a],
      page_count: 1,
    }));
    expect(typeformCoverage({ ...ctx(), pieceStore: listed.store })).toMatchObject({
      coverageAvailable: true,
      formsDiscovered: 1,
      formsSubscribed: 0,
      discoveryComplete: false,
    });
  });

  it('keeps reporting the last finished cycle while the next census runs', async () => {
    const first = await reconcile(async (_method, path) =>
      path === '/forms' ? { items: [a], page_count: 1 } : {},
    );
    const finished = {
      coverageAvailable: true,
      formsDiscovered: 1,
      formsSubscribed: 1,
      formsUnavailable: 0,
      discoveryComplete: true,
    };
    expect(typeformCoverage(first.current)).toEqual(finished);
    // A new form appears on the first of two pages: the cycle is now in progress.
    const census = await reconcileTypeformAll(first.current, url, 'f'.repeat(64), async () => ({
      items: [a, b],
      page_count: 2,
    }));
    const running = { ...first.current, pieceStore: census.store };
    expect(census.complete).toBe(false);
    expect(typeformCoverage(running)).toEqual(finished);
    const next = await reconcile(
      async (_method, path) => (path === '/forms' ? { items: [a, b], page_count: 2 } : {}),
      running,
    );
    expect(typeformCoverage(next.current)).toEqual({
      ...finished,
      formsDiscovered: 2,
      formsSubscribed: 2,
    });
    // Disabling removes subscriptions, so the old counts stop describing anything.
    const disabled = await reconcileTypeformAll(
      { ...next.current, config: { ...next.current.config, enabled: false } },
      url,
      'f'.repeat(64),
      async () => ({}),
    );
    expect(typeformCoverage({ ...next.current, pieceStore: disabled.store })).toMatchObject({
      formsSubscribed: 1,
    });
  });

  it('does not call form_id required in a descriptor shared with all-form sources', () => {
    const { inputs, verify } = mapping.piece.setup;
    expect(inputs.find((input) => input.name === 'form_id')?.required).toBe(false);
    expect(verify?.description).toMatch(/form discovery for an all-form/);
  });

  it('leaves the probe request count out of what verify reports', async () => {
    const runtime = fakeRuntime((path, _query, invocation) =>
      invocation.kind === 'verify'
        ? { ok: true, result: { valid: true }, store: {} }
        : path === '/forms'
          ? { status: 200, body: { items: [a], page_count: 1 } }
          : undefined,
    );
    const result = await createPieceConnector(mapping, runtime).verify(ctx());
    expect(result.ok).toBe(true);
    expect(result.details).toEqual({ formMode: 'all', coverageAvailable: false });
  });

  it('persists intent before a reactivation PUT and retries immediate deliveries until it commits', async () => {
    const failed = await reconcile(async (method, path) => {
      if (path === '/forms') return { items: [a], page_count: 1 };
      if (method === 'PUT') throw new PieceHttpError(403);
      return {};
    });
    const census = await reconcileTypeformAll(failed.current, url, 'f'.repeat(64), async () => ({
      items: [a],
      page_count: 1,
    }));
    const pending = await reconcileTypeformAll(
      { ...failed.current, pieceStore: census.store },
      url,
      'f'.repeat(64),
      async () => {
        throw new Error('No request before intent persists');
      },
    );
    const waiting = { ...failed.current, pieceStore: pending.store };
    expect(() =>
      typeformAllWebhook(mapping, waiting, { form_response: { ...response, form_id: a.id } }),
    ).toThrow(expect.objectContaining({ retryAfterSeconds: 60 }));
    const subscribed = await reconcileTypeformAll(waiting, url, 'f'.repeat(64), async (method) => {
      expect(method).toBe('PUT');
      return {};
    });
    expect(
      typeformAllWebhook(
        mapping,
        { ...waiting, pieceStore: subscribed.store },
        { form_response: { ...response, form_id: a.id } },
      ).activities,
    ).toHaveLength(1);
  });

  it('retains intent after a provider timeout so disabling can remove an uncertain subscription', async () => {
    const listed = await reconcileTypeformAll(ctx(), url, 'f'.repeat(64), async () => ({
      items: [a],
      page_count: 1,
    }));
    const pending = await reconcileTypeformAll(
      { ...ctx(), pieceStore: listed.store },
      url,
      'f'.repeat(64),
      async () => {
        throw new Error('No provider request');
      },
    );
    const waiting = { ...ctx(), pieceStore: pending.store };
    await expect(
      reconcileTypeformAll(waiting, url, 'f'.repeat(64), async () => {
        throw new Error('Transport timeout after write');
      }),
    ).rejects.toThrow();
    const cleaned = await reconcileTypeformAll(
      { ...waiting, config: { ...waiting.config, enabled: false } },
      url,
      'f'.repeat(64),
      async (method, path) => {
        expect(method).toBe('DELETE');
        expect(path).toContain('/forms/FormAA/webhooks/ocmgr-');
        return {};
      },
    );
    expect(cleaned.store[TYPEFORM_ALL_STATE]).toMatchObject({ subscriptions: {} });
  });

  it('validates per-form identity choices without accepting legacy global fields or unsafe keys', () => {
    const schema = pieceConfigSchema(mapping);
    expect(schema.parse({}).form_mode).toBe('single');
    expect(
      schema.parse({ form_mode: 'all', form_overrides: { FormAA: { email_field_ref: 'email' } } }),
    ).toMatchObject({ form_mode: 'all' });
    for (const config of [
      { form_mode: 'all', form_id: 'FormAA' },
      { form_mode: 'all', email_field_ref: 'email' },
      { form_overrides: { '../escape': {} } },
      { form_overrides: { FormAA: { arbitrary_answer: 'text' } } },
    ])
      expect(() => schema.parse(config)).toThrow();
    expect(createPieceConnector(mapping).identityScopeKeys).toContain('form_mode');
  });

  it('keeps anonymous IDs distinct per form and equal across history and signed delivery', () => {
    const first = mapTypeformAll(mapping, ctx(), a, [response]);
    const second = mapTypeformAll(mapping, ctx(), b, [response]);
    const live = mapTypeformAll(
      mapping,
      ctx(),
      a,
      { ...response, definition: { title: a.title } },
      'submissions',
    );
    expect(first.activities[0]?.externalId).toBe('form:FormAA:same-token');
    expect(first.activities[0]?.identityExternalId).toBe('form:FormAA:response:same-token');
    expect(second.activities[0]?.identityExternalId).not.toBe(
      first.activities[0]?.identityExternalId,
    );
    expect(live.activities[0]).toMatchObject({
      externalId: first.activities[0]?.externalId,
      identityExternalId: first.activities[0]?.identityExternalId,
      payload: { thread_ref: 'typeform:form:FormAA' },
    });
    expect(JSON.stringify(first)).not.toMatch(/SECRET|never@example/);
  });

  it('reads only the selected form override and does not unify colliding hidden IDs', () => {
    const configured = {
      ...ctx(),
      config: {
        enabled: true,
        form_mode: 'all',
        form_overrides: {
          FormAA: { identity_field: 'member_id' },
          FormBB: { identity_field: 'member_id' },
        },
      },
    };
    const first = mapTypeformAll(mapping, configured, a, [response]);
    const second = mapTypeformAll(mapping, configured, b, [response]);
    expect(first.activities[0]?.identityExternalId).toBe('form:FormAA:respondent:SECRET-ID');
    expect(second.activities[0]?.identityExternalId).toBe('form:FormBB:respondent:SECRET-ID');
    expect(JSON.stringify(first)).not.toContain('SECRET-ANSWER');
  });

  it('enumerates every page before draining response cursors and resumes without leaking answers into checkpoints', async () => {
    const calls: string[] = [];
    const read: TypeformRequest = async (_method, path, query) => {
      calls.push(path);
      if (path === '/forms') return { items: query?.page === 1 ? [a] : [b], page_count: 2 };
      return { items: [response] };
    };
    let cursor: unknown = null;
    const activities = [];
    for (let i = 0; i < 10; i++) {
      const result = await typeformAllBackfill(mapping, ctx(), cursor, read);
      cursor = JSON.parse(JSON.stringify(result.cursor));
      expect(JSON.stringify(cursor)).not.toMatch(/SECRET|never@example|answers/);
      activities.push(...result.page.activities);
      if (cursor === null) break;
    }
    expect(calls).toEqual([
      '/forms',
      '/forms',
      '/forms/FormAA/responses',
      '/forms/FormBB/responses',
    ]);
    expect(activities).toHaveLength(2);
    expect(cursor).toBeNull();
  });

  it('reports unavailable forms but retries provider outages without advancing', async () => {
    const first = await typeformAllBackfill(mapping, ctx(), null, async () => ({
      items: [a, b],
      page_count: 1,
    }));
    const unavailable = await typeformAllBackfill(mapping, ctx(), first.cursor, async () => {
      throw new PieceHttpError(404);
    });
    expect(unavailable.page.stats.formsUnavailable).toBe(1);
    await expect(
      typeformAllBackfill(mapping, ctx(), unavailable.cursor, async () => {
        throw new PieceHttpError(503);
      }),
    ).rejects.toThrow();
    expect(first.cursor).toMatchObject({ index: 0 });
  });

  it('pages responses by their final token, rejects non-advancing pages, then advances to the next form', async () => {
    const listed = await typeformAllBackfill(mapping, ctx(), null, async () => ({
      items: [a, b],
      page_count: 1,
    }));
    const full = Array.from({ length: 1000 }, (_, index) => ({
      ...response,
      token: `response-${index}`,
    }));
    const first = await typeformAllBackfill(
      mapping,
      ctx(),
      listed.cursor,
      async (_m, path, query) => {
        expect(path).toBe('/forms/FormAA/responses');
        expect(query).not.toHaveProperty('before');
        return { items: full };
      },
    );
    expect(first.cursor).toMatchObject({ index: 0, before: 'response-999' });
    await expect(
      typeformAllBackfill(mapping, ctx(), first.cursor, async () => ({ items: full })),
    ).rejects.toThrow('pagination did not advance');
    const final = await typeformAllBackfill(mapping, ctx(), first.cursor, async (_m, _p, query) => {
      expect(query).toMatchObject({ before: 'response-999' });
      return { items: [response] };
    });
    expect(final.cursor).toMatchObject({ index: 1, before: null });
  });

  it('refuses oversized discovery without truncating forms or hiding UTF-8 checkpoint costs', async () => {
    await expect(
      typeformAllBackfill(mapping, ctx(), null, async () => ({ items: [a], page_count: 6 })),
    ).rejects.toThrow('supported bound');
    const large = Array.from({ length: 200 }, (_, index) => ({
      id: `Form${String(index).padStart(4, '0')}`,
      title: '\u754c'.repeat(1000),
    }));
    await expect(
      typeformAllBackfill(mapping, ctx(), null, async () => ({ items: large, page_count: 1 })),
    ).rejects.toThrow('512 KiB');
  });

  it('adds new forms with stable webhook tags, leaves unchanged forms alone, and rejects unknown deliveries', async () => {
    const writes: string[] = [];
    let forms = [a];
    const read: TypeformRequest = async (method, path) => {
      if (method !== 'GET') writes.push(`${method} ${path}`);
      return path === '/forms' ? { items: forms, page_count: 1 } : {};
    };
    const first = await reconcile(read);
    expect(writes).toHaveLength(1);
    forms = [a, b];
    const second = await reconcile(read, first.current);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain('/forms/FormBB/webhooks/ocmgr-');
    const live = typeformAllWebhook(mapping, second.current, {
      form_response: { ...response, form_id: a.id },
    });
    expect(live.activities).toHaveLength(1);
    expect(
      typeformAllWebhook(mapping, second.current, {
        form_response: { ...response, form_id: 'FormCC' },
      }).activities,
    ).toHaveLength(0);
  });

  it('does not prune on partial/failed census, confirms two completed omissions, and ignores revoked deliveries', async () => {
    const initial = await reconcile(async (_method, path) =>
      path === '/forms' ? { items: [a], page_count: 1 } : {},
    );
    const original = JSON.stringify(initial.current.pieceStore);
    await expect(
      reconcileTypeformAll(initial.current, url, 'f'.repeat(64), async () => {
        throw new PieceHttpError(503);
      }),
    ).rejects.toThrow();
    expect(JSON.stringify(initial.current.pieceStore)).toBe(original);
    const missing: TypeformRequest = async (_method, path) => {
      if (path === '/forms') return { items: [], page_count: 0 };
      throw new PieceHttpError(403);
    };
    const once = await reconcile(missing, initial.current);
    expect(
      typeformAllWebhook(mapping, once.current, { form_response: { ...response, form_id: a.id } })
        .activities,
    ).toHaveLength(1);
    const twice = await reconcile(missing, once.current);
    expect(
      typeformAllWebhook(mapping, twice.current, { form_response: { ...response, form_id: a.id } })
        .activities,
    ).toHaveLength(0);
    expect(twice.result.page.stats.formsUnavailable).toBe(1);
  });

  it('makes room for a replacement at the form limit after confirming the old form is gone', async () => {
    const fingerprint = 'f'.repeat(64);
    const earlier = Array.from({ length: 1000 }, (_, i) => ({
      id: `Form${1000 + i}`,
      title: 'Survey',
    }));
    const current = [...earlier.slice(1), b];
    const subscription = { fingerprint, misses: 0, active: true, pending: false };
    let ctxWithState = {
      ...ctx(),
      pieceStore: {
        [TYPEFORM_ALL_STATE]: {
          cycleFingerprint: fingerprint,
          census: { page: 5, forms: earlier, complete: true },
          subscriptions: Object.fromEntries(earlier.map((form) => [form.id, subscription])),
          index: 1000,
          cleanup: [],
          unavailable: 0,
          complete: true,
          completed: { formsDiscovered: 1000, formsSubscribed: 1000, formsUnavailable: 0 },
        },
      } as Record<string, unknown>,
    };
    const attempts: string[] = [];
    let failDetail = true;
    const read: TypeformRequest = async (method, path, query) => {
      if (path === '/forms') {
        const offset = (Number(query?.page) - 1) * 200;
        return { items: current.slice(offset, offset + 200), page_count: 5 };
      }
      attempts.push(`${method} ${path}`);
      if (path === '/forms/Form1000') {
        if (failDetail) throw new PieceHttpError(503);
        throw new PieceHttpError(404);
      }
      expect(method).toBe('PUT');
      expect(path).toBe(`/forms/${b.id}/webhooks/ocmgr-${ctxWithState.connectionId}`);
      return {};
    };
    async function tick() {
      const result = await reconcileTypeformAll(ctxWithState, url, fingerprint, read);
      ctxWithState = { ...ctxWithState, pieceStore: result.store };
      const state = result.store[TYPEFORM_ALL_STATE];
      expect(Object.keys(state.subscriptions).length).toBeLessThanOrEqual(1000);
      return state;
    }
    for (let i = 0; i < 5; i++) await tick();
    expect((await tick()).complete).toBe(true);
    expect(attempts).toEqual([]);
    for (let i = 0; i < 5; i++) await tick();
    await expect(tick()).rejects.toThrow();
    failDetail = false;
    const cleaned = await tick();
    expect(cleaned.subscriptions.Form1000).toBeUndefined();
    expect((await tick()).subscriptions[b.id]).toMatchObject({ pending: true });
    expect((await tick()).subscriptions[b.id]).toMatchObject({ active: true });
    expect((await tick()).completed).toEqual({
      formsDiscovered: 1000,
      formsSubscribed: 1000,
      formsUnavailable: 1,
    });
    expect(attempts).toEqual([
      'GET /forms/Form1000',
      'GET /forms/Form1000',
      `PUT /forms/${b.id}/webhooks/ocmgr-${ctxWithState.connectionId}`,
    ]);
  });

  it('removes only this connection’s known subscriptions when explicitly disabled, one request per tick', async () => {
    const initial = await reconcile(async (_method, path) =>
      path === '/forms' ? { items: [a, b], page_count: 1 } : {},
    );
    const calls: string[] = [];
    const disabled = await reconcile(
      async (method, path) => {
        calls.push(`${method} ${path}`);
        return {};
      },
      { ...initial.current, config: { ...initial.current.config, enabled: false } },
    );
    expect(calls).toHaveLength(2);
    expect(
      calls.every((call) => call.startsWith('DELETE /forms/') && call.includes('/webhooks/ocmgr-')),
    ).toBe(true);
    expect(JSON.stringify(disabled.current.pieceStore?.[TYPEFORM_ALL_STATE])).not.toContain(
      '"active":true',
    );
  });
});
