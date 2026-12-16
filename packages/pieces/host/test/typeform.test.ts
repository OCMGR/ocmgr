/**
 * `piece:typeform`: one `form_submitted` per response, and an
 * allowlist of exactly the identity fields the operator named, plus the five
 * `utm_*` hidden fields and `oc_click` as attribution (ADR 0046). Any other
 * answer, hidden field or metadata reaching a record fails here.
 */
import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const response = (token: string, member: string, email: string) => ({
  form_id: 'lT4Z3j',
  token,
  response_id: token,
  landed_at: '2026-09-20T08:59:00Z',
  submitted_at: '2026-09-20T09:00:00Z',
  metadata: {
    user_agent: 'SECRET-UA',
    referer: 'https://SECRET-REFERER',
    network_id: 'SECRET-NET',
  },
  hidden: {
    member_id: member,
    utm_source: 'newsletter',
    oc_click: 'AbCdEfGhIjKlMnOp',
    gclid: 'SECRET-GCLID',
    landing_page: 'https://SECRET-LANDING',
  },
  calculated: { score: 42 },
  definition: {
    id: 'lT4Z3j',
    title: 'Community survey',
    fields: [{ id: 'q9', ref: 'feedback', title: 'SECRET-QUESTION', type: 'long_text' }],
  },
  answers: [
    { type: 'email', email, field: { id: 'q1', ref: 'work_email', type: 'email' } },
    {
      type: 'email',
      email: 'secret-personal@example.com',
      field: { id: 'q2', ref: 'personal_email', type: 'email' },
    },
    {
      type: 'text',
      text: 'SECRET-ANSWER',
      field: { id: 'q9', ref: 'feedback', type: 'long_text' },
    },
    { type: 'choice', choice: { label: 'SECRET-CHOICE' }, field: { id: 'q3', ref: 'role' } },
    { type: 'phone_number', phone_number: '+442079460000', field: { id: 'q4', ref: 'phone' } },
  ],
});

const CONFIG = { form_id: 'lT4Z3j', identity_field: 'member_id', email_field_ref: 'work_email' };

async function deliver(body: unknown, config: Record<string, string> = CONFIG) {
  const runtime = fakeRuntime((_url, _q, invocation) =>
    invocation.kind === 'trigger-run'
      ? // The pinned trigger's run returns `[e.payload.body.form_response]`.
        {
          ok: true,
          result: [(invocation.payload as { body: { form_response: unknown } }).body.form_response],
          store: {},
        }
      : undefined,
  );
  const connector = createPieceConnector(pieceMapping('piece:typeform'), runtime);
  const handle = connector.handleWebhook;
  if (!handle) throw new Error('typeform has a webhook trigger');
  const result = await handle(
    { ...context(connector.configSchema.parse(config)), webhookVerified: true },
    {
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/piece/c/s',
      headers: {},
      rawBody: JSON.stringify(body),
    },
  );
  return { result, runtime };
}

describe('piece:typeform', () => {
  it.each(['single', 'all'])(
    'reports authentication rejection for %s-form verification without provider data',
    async (mode) => {
      const runtime = fakeRuntime((_url, _query, invocation) =>
        invocation.kind === 'verify'
          ? { ok: true, result: { valid: null }, store: {} }
          : { status: 401, body: { message: 'SECRET provider response' } },
      );
      const connector = createPieceConnector(pieceMapping('typeform'), runtime);
      const result = await connector.verify(
        context(connector.configSchema.parse(mode === 'all' ? { form_mode: 'all' } : CONFIG)),
      );
      expect(result).toEqual({
        ok: false,
        message:
          'Typeform rejected the access token. Reconnect Typeform or replace the token, then verify again.',
        details: { status: 401 },
      });
      expect(JSON.stringify(result)).not.toContain('SECRET');
      expect(runtime.asked.map((request) => request.kind)).toEqual(['verify', 'action']);
    },
  );

  it.each([403, 404, 429, 503])(
    'does not classify HTTP %s as rejected authentication',
    async (status) => {
      const runtime = fakeRuntime((_url, _query, invocation) =>
        invocation.kind === 'verify'
          ? { ok: true, result: { valid: null }, store: {} }
          : { status, body: {} },
      );
      const connector = createPieceConnector(pieceMapping('typeform'), runtime);
      const result = await connector.verify(context(connector.configSchema.parse(CONFIG)));
      expect(result.ok).toBe(false);
      expect(result.details).not.toHaveProperty('status', 401);
      expect(result.message).not.toMatch(/Reconnect Typeform/);
      expect(result.message).toContain(
        status === 429
          ? 'limiting requests'
          : status === 503
            ? 'temporarily unavailable'
            : String(status),
      );
    },
  );

  it('records one submission on the named hidden field, with the form title', async () => {
    const { result, runtime } = await deliver({
      event_id: 'E1',
      event_type: 'form_response',
      form_response: response('tok-1', 'm-1234', 'Ada@Example.com'),
    });
    expect(result.activities).toEqual([
      expect.objectContaining({
        externalId: 'tok-1',
        identityExternalId: 'respondent:m-1234',
        type: 'form_submitted',
        occurredAt: '2026-09-20T09:00:00.000Z',
        payload: { title: 'Community survey' },
        attribution: { version: 1, utmSource: 'newsletter', clickToken: 'AbCdEfGhIjKlMnOp' },
      }),
    ]);
    expect(result.fragments.map((f) => [f.field, f.value, f.verified])).toEqual([
      ['email', 'ada@example.com', false],
    ]);
    // The host subscribed the webhook and the gateway checked its signature;
    // mapping a delivery runs no piece at all.
    expect(runtime.asked).toEqual([]);
  });

  it('stores no answer, question, hidden field or metadata the operator did not name', async () => {
    const { result } = await deliver({
      form_response: response('tok-1', 'm-1234', 'ada@example.com'),
    });
    const text = stored(result);
    expect(text).not.toMatch(/SECRET/i);
    expect(text).not.toContain('+442079460000');
    expect(text).not.toContain('42');
    // Exactly the allowlist: the named email, the named id, the token, the title.
    const values = new Set([
      ...result.fragments.map((f) => f.value),
      ...result.activities.flatMap((a) => Object.values(a.payload ?? {})),
    ]);
    expect([...values].sort()).toEqual(['Community survey', 'ada@example.com']);
    // Attribution is the closed list of six hidden fields, never gclid or a URL.
    expect(result.activities.map((a) => a.attribution)).toEqual([
      { version: 1, utmSource: 'newsletter', clickToken: 'AbCdEfGhIjKlMnOp' },
    ]);
  });

  it('rechecks the selected form before mapping a queued delivery', async () => {
    const form_response = response('saved', 'member', 'member@example.test');
    const { result } = await deliver({ form_response }, { ...CONFIG, form_id: 'NewForm' });
    expect(result.fragments).toEqual([]);
    expect(result.activities).toEqual([]);
    expect((await deliver({ form_response })).result.activities).toHaveLength(1);
    const { form_id, ...legacy } = form_response;
    expect((await deliver({ form_response: legacy })).result.activities).toHaveLength(1);
    expect(
      (await deliver({ form_response: { ...legacy, definition: { id: 'OtherForm' }, form_id } }))
        .result.activities,
    ).toEqual([]);
  });

  it('stores no attribution when a hidden field holds an email address', async () => {
    const form = response('tok-3', 'm-1234', 'ada@example.com');
    const { result } = await deliver({
      form_response: {
        ...form,
        hidden: { member_id: 'm-1234', utm_content: 'grace@example.com' },
      },
    });
    expect(result.activities).toHaveLength(1);
    expect(result.activities[0]?.attribution).toBeUndefined();
    expect(stored(result)).not.toContain('grace@example.com');
  });

  it('is idempotent: a redelivered response is the same activity', async () => {
    const body = { form_response: response('tok-9', 'm-9', 'ada@example.com') };
    const first = await deliver(body);
    const again = await deliver(body);
    expect(again.result.activities.map((a) => a.externalId)).toEqual(['tok-9']);
    expect(first.result.activities.map((a) => a.externalId)).toEqual(['tok-9']);
    expect(again.result.providerEventId).toBe(first.result.providerEventId);
  });

  it('reads no answer at all when nothing is named, keying on the response token', async () => {
    const { result } = await deliver(
      { form_response: response('tok-2', 'm-1', 'ada@example.com') },
      { form_id: 'lT4Z3j' },
    );
    expect(result.fragments).toEqual([]);
    expect(result.activities[0]?.identityExternalId).toBe('response:tok-2');
    expect(stored(result)).not.toContain('example.com');
  });

  it('backfills completed responses newest first, paging before the last token', async () => {
    const pagesAsked: unknown[] = [];
    const runtime = fakeRuntime((url, query) => {
      if (url === '/forms/lT4Z3j' && !('before' in query) && !('page_size' in query))
        return { status: 200, body: { id: 'lT4Z3j', title: 'Community survey', fields: [] } };
      if (url === '/forms/lT4Z3j/responses') {
        pagesAsked.push(query.before ?? null);
        if (query.before === undefined)
          return {
            status: 200,
            body: {
              total_items: 2,
              items: [
                response('tok-b', 'm-2', 'b@example.com'),
                response('tok-a', 'm-1', 'a@example.com'),
              ],
            },
          };
        return { status: 200, body: { total_items: 2, items: [] } };
      }
      return undefined;
    });
    const connector = createPieceConnector(pieceMapping('piece:typeform'), runtime);
    const ctx = context(connector.configSchema.parse(CONFIG));
    const activities = [];
    let cursor = null;
    for (let i = 0; i < 10; i++) {
      const page = await connector.backfill(ctx, cursor);
      activities.push(...page.activities);
      expect(stored(page)).not.toMatch(/SECRET/i);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(activities.map((a) => [a.externalId, a.payload])).toEqual([
      ['tok-b', { title: 'Community survey' }],
      ['tok-a', { title: 'Community survey' }],
    ]);
    expect(pagesAsked).toEqual([null, 'tok-a']);
  });

  it('refuses config that would name a path, a pointer or a second field', () => {
    const connector = createPieceConnector(pieceMapping('piece:typeform'));
    for (const bad of [
      { form_id: '../forms' },
      { form_id: 'lT4Z3j', identity_field: 'member_id/../answers' },
      { form_id: 'lT4Z3j', identity_field: 'a,b' },
      { form_id: 'lT4Z3j', email_field_ref: 'work email' },
    ])
      expect(() => connector.configSchema.parse(bad)).toThrow();
    expect(pieceMapping('piece:typeform').piece.setup.auth).toMatchObject({
      scopes: ['forms:read', 'responses:read', 'webhooks:write', 'offline'],
    });
  });
});
