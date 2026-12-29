import type { Connector } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { classifyError } from '../src/errors.js';
import { evaluateTone, parseToneLabels } from '../src/tone-eval.js';
import { type ToneEvent, toneIsRoot, toneState } from '../src/tone-state.js';

const event = (body: string, title?: string): ToneEvent => ({
  eventId: 'e-1',
  threadRef: 'discourse:topic:1',
  source: 'discourse',
  type: 'post_created',
  isRoot: false,
  ...(title === undefined ? {} : { title }),
  body,
});

describe('the tone state never carries a contact detail to the provider', () => {
  it('rewrites an address and a phone number in place and keeps the sentence', () => {
    const state = toneState(
      event(
        'This release broke my deploy, write to ada.lovelace@example.com or call +44 20 7946 0958 if you can help.',
        'Outage, contact grace@example.org',
      ),
    );
    expect(state).not.toBeNull();
    expect(state?.body).toContain('This release broke my deploy');
    expect(state?.body).toContain('[contact removed]');
    expect(state?.body).not.toContain('ada.lovelace@example.com');
    expect(state?.body).not.toMatch(/7946/);
    expect(state?.title).toBe('Outage, contact [contact removed]');
  });

  it('leaves years, counts and version numbers alone', () => {
    const body = 'We shipped 2026.10 to 12000 members in 3 regions and nothing broke at all.';
    expect(toneState(event(body))?.body).toBe(body);
  });

  it.each([
    'ada@例え.テスト',
    '用户@example.com',
    '用户@例子.广告',
    'josé@exämple.org',
    '📮@example.com',
  ])('removes the entire internationalized mailbox from body and title: %s', (address) => {
    const state = toneState(
      event(`Please contact ${address} about this problem.`, `Contact ${address}`),
    );
    expect(state?.body).toBe('Please contact [contact removed] about this problem.');
    expect(state?.title).toBe('Contact [contact removed]');
  });

  it('declines percent-encoded internationalized contact details', () => {
    expect(
      toneState(
        event(`Please contact ${encodeURIComponent('用户@例子.广告')} about this problem.`),
      ),
    ).toBeNull();
  });

  it('does not ask about text whose contact it cannot rewrite, such as an encoded address', () => {
    expect(
      toneState(event('Thanks so much, reach me through ada%40example.com whenever you like.')),
    ).toBeNull();
  });

  it('judges an ordinary message unchanged', () => {
    const body = 'This makes me happy, very happy indeed, thank you all.';
    expect(toneState(event(body))?.body).toBe(body);
  });
});

describe('tone metadata privacy', () => {
  it.each(['ada@example.com', '用户@例子.广告', 'Call +44 20 7946 0958', 'ada%40example.com'])(
    'declines contact-bearing event metadata: %s',
    (value) => {
      const safe = event('This release is very helpful, thank you so much.');
      expect(toneState({ ...safe, type: value })).toBeNull();
      expect(toneState({ ...safe, source: value })).toBeNull();
    },
  );

  it('preserves ordinary source and activity types', () => {
    expect(toneState(event('This release is very helpful, thank you so much.'))).toMatchObject({
      source: 'discourse',
      type: 'post_created',
    });
  });
});

describe('tone evaluation refusals are classified, not INTERNAL', () => {
  it('a connection that is not in the workspace is NOT_FOUND', async () => {
    // A plain Error would report INTERNAL: exit 1 and a generic 500 over REST
    // and hosted MCP, even when the connection is simply not in this workspace.
    const tx = { select: () => ({ from: () => ({ where: async () => [] }) }) };
    const db = { tenant: async (_ws: string, fn: (t: unknown) => unknown) => fn(tx) };
    const error = await evaluateTone(
      db as unknown as Parameters<typeof evaluateTone>[0],
      '00000000-0000-4000-8000-000000000001',
      {
        connection: '00000000-0000-4000-8000-000000000002',
        labels: [{ event_id: '00000000-0000-4000-8000-000000000003', label: 'neutral' }],
      },
      { connectorFor: () => undefined },
    ).catch((e: unknown) => e);
    expect(classifyError(error)).toMatchObject({ code: 'NOT_FOUND' });
  });
  it('the fake provider without its variable is CONFIG, before anything is read', async () => {
    const saved = process.env.OCMGR_JUDGMENT_FAKE;
    delete process.env.OCMGR_JUDGMENT_FAKE;
    try {
      const db = {
        tenant: async () => {
          throw new Error('read the workspace');
        },
      };
      const error = await evaluateTone(
        db as unknown as Parameters<typeof evaluateTone>[0],
        '00000000-0000-4000-8000-000000000001',
        {
          connection: '00000000-0000-4000-8000-000000000002',
          labels: [{ event_id: '00000000-0000-4000-8000-000000000003', label: 'neutral' }],
          provider: 'fake',
        },
        { connectorFor: () => undefined },
      ).catch((e: unknown) => e);
      expect(classifyError(error)).toMatchObject({ code: 'CONFIG' });
      expect((error as Error).message).toContain('OCMGR_JUDGMENT_FAKE=1');
    } finally {
      if (saved !== undefined) process.env.OCMGR_JUDGMENT_FAKE = saved;
    }
  });
  it('no configured provider is CONFIG, not an evaluation nobody answered', async () => {
    const eventId = '00000000-0000-4000-8000-000000000003';
    // The snapshot read, then the provider lookup: an instance with no key.
    const reads: unknown[] = [
      {
        connection: { id: '00000000-0000-4000-8000-000000000002', kind: 'slack', config: {} },
        rows: [
          {
            id: eventId,
            external_id: 'msg:C1:1.000001',
            thread_ref: null,
            source: 'slack',
            type: 'message',
            payload: {},
            occurred_at: '2026-09-28T00:00:00Z',
          },
        ],
      },
      null,
    ];
    let reread = false;
    const db = { tenant: async () => reads.shift() };
    const error = await evaluateTone(
      db as unknown as Parameters<typeof evaluateTone>[0],
      '00000000-0000-4000-8000-000000000001',
      {
        connection: '00000000-0000-4000-8000-000000000002',
        labels: [{ event_id: eventId, label: 'neutral' }],
      },
      {
        connectorFor: () =>
          ({
            readActivityBodies: async () => {
              reread = true;
              return new Map();
            },
          }) as unknown as Connector,
      },
    ).catch((e: unknown) => e);
    expect(classifyError(error)).toMatchObject({ code: 'CONFIG' });
    expect(reread).toBe(false);
  });
  it('a source that cannot be re-read is CONNECTOR, without its message', async () => {
    const eventId = '00000000-0000-4000-8000-000000000003';
    // The snapshot read, then the credential decision (already usable: no refresh).
    const reads: unknown[] = [
      {
        connection: { id: '00000000-0000-4000-8000-000000000002', kind: 'slack', config: {} },
        rows: [
          {
            id: eventId,
            external_id: 'msg:C1:1.000001',
            thread_ref: null,
            source: 'slack',
            type: 'message',
            payload: {},
            occurred_at: '2026-09-28T00:00:00Z',
          },
        ],
      },
      { ready: { token: 'x' } },
    ];
    const db = { tenant: async () => reads.shift() };
    const connector = {
      name: 'slack',
      configSchema: { parse: (v: unknown) => v },
      setup: { inputs: [] },
      readActivityBodies: async () => {
        throw Object.assign(new Error('Unexpected token in "my private words"'), {
          code: 'invalid_auth',
          status: 401,
        });
      },
    } as unknown as Connector;
    const error = await evaluateTone(
      db as unknown as Parameters<typeof evaluateTone>[0],
      '00000000-0000-4000-8000-000000000001',
      {
        connection: '00000000-0000-4000-8000-000000000002',
        labels: [{ event_id: eventId, label: 'neutral' }],
      },
      {
        connectorFor: () => connector,
        // Never reached: the source read fails first.
        provider: { id: 'fake', capCalls: 1, provider: {} as never },
      },
    ).catch((e: unknown) => e);
    const classified = classifyError(error);
    expect(classified).toMatchObject({
      code: 'CONNECTOR',
      details: { connector: 'slack', stage: 'read', providerCode: 'invalid_auth', status: 401 },
    });
    expect(classified.message).not.toContain('private words');
  });
  it('refuses conflicting duplicate CSV headings and accepts either column order', () => {
    const id = '12345678-1234-4567-8123-123456789012';
    const other = '12345678-1234-4567-8123-123456789013';
    expect(() => parseToneLabels(`event_id,label,label\n${id},negative,positive`)).toThrow(
      'Invalid tone labels',
    );
    expect(() => parseToneLabels(`event_id,label,event_id\n${id},neutral,${other}`)).toThrow(
      'Invalid tone labels',
    );
    expect(parseToneLabels(`label,event_id\nneutral,${id}`)).toEqual([
      { event_id: id, label: 'neutral' },
    ]);
  });
  it('an unreadable labels file is USAGE', () => {
    let error: unknown;
    try {
      parseToneLabels('event_id,label\nnot-a-uuid,happy');
    } catch (e) {
      error = e;
    }
    expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
  });
});

it('distinguishes Discord thread messages and direct replies from roots', () => {
  expect(toneIsRoot('discord', 'thread_created', {})).toBe(true);
  expect(toneIsRoot('discord', 'message', {})).toBe(true);
  expect(toneIsRoot('discord', 'message', { reply_to_message_id: '1' })).toBe(false);
  expect(toneIsRoot('discord', 'message', { thread_id: '1' })).toBe(false);
});

it('clips the title and body at complete characters', () => {
  const body = 'x'.repeat(3999);
  const title = 'y'.repeat(499);
  expect(toneState(event(`${body}🎉`, `${title}🎉`))).toMatchObject({ body, title });
});
