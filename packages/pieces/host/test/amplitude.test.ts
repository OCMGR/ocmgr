import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import {
  type AmplitudeDeletion,
  AmplitudeDeletionReceipt,
  type AmplitudeEvent,
  amplitudeDelete,
  amplitudeDeletionStatus,
  amplitudeIdentify,
  amplitudeTrack,
  amplitudeUserId,
  createAmplitudeBatcher,
} from '../src/amplitude.js';
import type { PieceConfig } from '../src/runtime.js';
import { invokeSinkAction, sinkMappingById, sinkPieceMapping } from '../src/sinks.js';

const event = (n = 0) => ({
  user_id: 'member-id',
  event_type: 'Community: GitHub issue opened',
  time: 1700000000000,
  insert_id: `event-${n}`,
});
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ctx = (fetch: typeof globalThis.fetch, region: 'us' | 'eu' = 'us') => ({
  apiKey: 'secret-api-key',
  secretKey: 'secret-project-key',
  region,
  fetch,
});
describe('reviewed Amplitude transport', () => {
  it.each(['us', 'eu'] as const)('uses the %s HTTP V2 origin and numeric times', async (region) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response({ code: 200, events_ingested: 1 }));
    expect((await amplitudeTrack(ctx(fetch, region), [event()]))[0]?.status).toBe('ok');
    expect(fetch.mock.calls[0]?.[0]).toBe(
      `${region === 'us' ? 'https://api2.amplitude.com' : 'https://api.eu.amplitude.com'}/2/httpapi`,
    );
    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      api_key: 'secret-api-key',
      events: [event()],
    });
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });
  it('splits at 2000 and recursively on 413, preserving per-event outcomes', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, options) => {
      const body = JSON.parse(options?.body as string);
      return response({}, body.events.length > 1000 ? 413 : 200);
    });
    const result = await amplitudeTrack(
      ctx(fetch),
      Array.from({ length: 2001 }, (_, i) => event(i)),
      true,
    );
    expect(result).toHaveLength(2001);
    expect(result.every((r) => r.status === 'ok')).toBe(true);
    for (const [url, options] of fetch.mock.calls) {
      expect(url).toBe('https://api2.amplitude.com/batch');
      expect(JSON.parse(options?.body as string).events.length).toBeLessThanOrEqual(2000);
    }
  });
  it.each([false, true])(
    'splits rejected profile batches, stopping at one row (groups=%s)',
    async (groups) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_, options) => {
        const form = new URLSearchParams(String(options?.body));
        const rows = JSON.parse(form.get('identification') ?? '[]');
        return response({}, rows.length > 1 || rows[0].bad ? 413 : 200);
      });
      const rows = ['first', 'second', 'third'].map((id) => ({
        [groups ? 'group_value' : 'user_id']: id,
        bad: id === 'second',
      }));
      expect(await amplitudeIdentify(ctx(fetch), rows, groups)).toMatchObject([
        { status: 'ok', farId: 'first' },
        { status: 'skipped', code: 413 },
        { status: 'ok', farId: 'third' },
      ]);
      expect(fetch).toHaveBeenCalledTimes(5);
    },
  );
  it('respects Retry-After without shortening a daily hold or sending later profile chunks', async () => {
    const limited = (body: object = {}, retry = '300') =>
      Response.json(body, { status: 429, headers: { 'Retry-After': retry } });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(limited({ exceeded_daily_quota_users: ['member-id'] }))
      .mockResolvedValueOnce(response({}, 413))
      .mockResolvedValueOnce(limited({}, 'Tue, 01 Dec 2026 00:05:00 GMT'));
    const local = { ...ctx(fetch), now: () => new Date('2026-12-01T00:00:00Z') };
    expect(await amplitudeTrack(local, [event()], true)).toMatchObject([
      { status: 'retry', seconds: 300 },
    ]);
    expect(await amplitudeTrack(local, [event()])).toMatchObject([
      { status: 'retry', seconds: 86400 },
    ]);
    expect(
      await amplitudeIdentify(local, [{ user_id: 'first' }, { user_id: 'second' }]),
    ).toMatchObject([
      { status: 'retry', seconds: 300 },
      { status: 'retry', seconds: 300 },
    ]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('rechecks admission on the valid subset after a partial refusal', async () => {
    const deadline = 8e15;
    const clock = vi.spyOn(Date, 'now');
    try {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        clock.mockReturnValue(deadline);
        return response({ silenced_events: [1] }, 400);
      });
      expect(
        await amplitudeTrack({ ...ctx(fetch), admissionDeadline: deadline }, [event(), event(1)]),
      ).toMatchObject([
        // Part of the batch had reached Amplitude, so this is not "nothing was sent".
        { status: 'retry', paced: true, waitReason: 'admission_deadline', mayHaveWritten: true },
        { status: 'skipped' },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
  it('holds unsent chunks after a batch rate limit instead of immediately sending them', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response({}, 429));
    const result = await amplitudeTrack(
      ctx(fetch),
      Array.from({ length: 2001 }, (_, i) => event(i)),
      true,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(2001);
    for (const outcome of result)
      expect(outcome).toMatchObject({ status: 'retry', paced: true, seconds: 15 });
  });
  it('attributes invalid indices and resends only the valid subset with original insert IDs', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ events_with_invalid_fields: { user_id: [1] }, error: 'secret-api-key' }, 400),
      )
      .mockResolvedValueOnce(response({ code: 200 }));
    const result = await amplitudeTrack(ctx(fetch), [event(0), event(1), event(2)], true);
    expect(result.map((r) => r.status)).toEqual(['ok', 'skipped', 'ok']);
    expect(
      JSON.parse(fetch.mock.calls[1]?.[1]?.body as string).events.map(
        (e: { insert_id: string }) => e.insert_id,
      ),
    ).toEqual(['event-0', 'event-2']);
    expect(JSON.stringify(result)).not.toContain('secret-api-key');
  });
  it.each([
    [false, {}, 60],
    [false, { throttled_users: { 'member-id': 1 } }, 30],
    [true, {}, 15],
    [true, { exceeded_daily_quota_users: ['member-id'] }, 86400],
  ] as const)('returns durable pacing for batch=%s', async (batch, body, seconds) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(body, 429));
    expect((await amplitudeTrack(ctx(fetch), [event()], batch))[0]).toMatchObject({
      status: 'retry',
      paced: true,
      seconds,
    });
  });
  it('form encodes identify ops and group identify, chunking users at 100', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(1));
    const item = {
      user_id: 'member-id',
      user_properties: { $set: { ocmgr_segments: ['A & B'] }, $unset: { old: '-' } },
    };
    await amplitudeIdentify(
      ctx(fetch),
      Array.from({ length: 101 }, () => item),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      new URLSearchParams(fetch.mock.calls[0]?.[1]?.body as string).get('identification'),
    ).toContain('A & B');
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    await amplitudeIdentify(
      ctx(fetch, 'eu'),
      [
        {
          group_type: 'ocmgr_organisation',
          group_value: 'org-id',
          group_properties: { $set: { members: 4 } },
        },
      ],
      true,
    );
    expect(fetch.mock.lastCall?.[0]).toBe('https://api.eu.amplitude.com/groupidentify');
  });
  it('requests asynchronous deletion with Basic auth, preserving only the reference', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      response({
        day: '2026-11-20',
        status: 'staging',
        amplitude_ids: [1],
        error: 'secret-project-key',
      }),
    );
    const result = await amplitudeDelete(ctx(fetch, 'eu'), ['ada@example.com']);
    expect(fetch.mock.lastCall?.[0]).toBe(
      'https://analytics.eu.amplitude.com/api/2/deletions/users',
    );
    expect(fetch.mock.lastCall?.[1]?.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from('secret-api-key:secret-project-key').toString('base64')}`,
    });
    expect(JSON.parse(fetch.mock.lastCall?.[1]?.body as string)).toEqual({
      user_ids: ['ada@example.com'],
      requester: 'ocmgr',
      ignore_invalid_id: 'true',
    });
    expect(result).toEqual({
      status: 'ok',
      response: {
        state: 'requested',
        day: '2026-11-20',
        days: ['2026-11-20'],
        vendorStatus: 'staging',
        userIds: ['ada@example.com'],
      },
    });
  });
  it('accepts arrays and case-insensitive privacy job statuses, retaining every day', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      response([
        { day: '2026-12-02', status: 'Done' },
        { day: '2026-11-20', status: 'Staging' },
        { day: '2026-11-20', status: 'SUBMITTED' },
      ]),
    );
    expect(await amplitudeDelete(ctx(fetch), ['member-id'])).toMatchObject({
      status: 'ok',
      response: {
        state: 'requested',
        day: '2026-11-20',
        days: ['2026-11-20', '2026-12-02'],
        vendorStatus: 'staging',
      },
    });
    expect(await amplitudeDeletionStatus(ctx(fetch), '2026-11-20', '2026-12-02')).toMatchObject({
      status: 'ok',
      response: [{ status: 'done' }, { status: 'staging' }, { status: 'submitted' }],
    });
  });
  it.each([{}, [], { day: '2026-11-20', status: 'Unfamiliar' }, 'not JSON'])(
    'records an unfamiliar HTTP 200 deletion receipt as accepted without reposting: %j',
    async (body) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () =>
          typeof body === 'string' ? new Response(body) : response(body),
        );
      const result = await amplitudeDelete(ctx(fetch), ['member-id']);
      expect(result).toMatchObject({
        status: 'ok',
        response: { state: 'requested', vendorStatus: 'unknown', userIds: ['member-id'] },
      });
      if (result.status !== 'ok') throw new Error('expected an accepted receipt');
      await amplitudeDelete(
        ctx(fetch),
        ['member-id'],
        AmplitudeDeletionReceipt.parse(result.response),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it('requests at most 100 IDs and resumes from persisted receipts without reposting accepted IDs', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => response({ day: '2026-11-20', status: 'Staging' }));
    const ids = Array.from({ length: 201 }, (_, i) => `member-${i}`);
    let previous: AmplitudeDeletion | undefined;
    for (let n = 0; n < 3; n++) {
      const result = await amplitudeDelete(ctx(fetch), ids, previous);
      expect(fetch).toHaveBeenCalledTimes(n + 1);
      if (n < 2) {
        expect(result).toMatchObject({ status: 'retry', paced: true, seconds: 1 });
        if (result.status !== 'retry') throw new Error('expected another chunk');
        previous = AmplitudeDeletionReceipt.optional().parse(result.deletionReceipt);
      } else {
        expect(result).toMatchObject({ status: 'ok' });
        if (result.status !== 'ok') throw new Error('expected final receipt');
        expect(AmplitudeDeletionReceipt.parse(result.response).userIds).toEqual(ids);
      }
    }
    expect(
      fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).user_ids.length),
    ).toEqual([100, 100, 1]);
    expect(fetch.mock.calls.flatMap(([, init]) => JSON.parse(String(init?.body)).user_ids)).toEqual(
      ids,
    );
  });
  it('distinguishes a request-level 400 from indexed event rejection', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response({ error: 'secret-api-key' }, 400));
    expect(await amplitudeTrack(ctx(fetch), [event()])).toEqual([
      { status: 'skipped', code: 400, reason: 'Amplitude request refused (400)' },
    ]);
    expect(await amplitudeDelete(ctx(fetch), ['member-id'])).toEqual({
      status: 'skipped',
      code: 400,
      reason: 'Amplitude refused the project-scoped deletion request (400)',
    });
  });
  it.each([401, 403])('holds track and identify on credential refusal %s', async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response({ error: 'secret-api-key' }, status));
    for (const result of [
      await amplitudeTrack(ctx(fetch), [event()]),
      await amplitudeIdentify(ctx(fetch), [{ user_id: 'member-id' }]),
    ])
      expect(result).toEqual([
        expect.objectContaining({
          status: 'retry',
          paced: true,
          credentialRefused: true,
          seconds: 3600,
        }),
      ]);
  });
  it('never forwards keys or the Basic header through host errors, outcomes or log calls', async () => {
    const basic = `Basic ${Buffer.from('secret-api-key:secret-project-key').toString('base64')}`;
    const sensitive = ['secret-api-key', 'secret-project-key', basic, basic.slice(6)];
    const mapping = sinkMappingById('amplitude');
    const log = vi.fn();
    for (const mode of ['throw', 400, 401, 403, 429, 500, 200] as const) {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (mode === 'throw') throw new Error(sensitive.join(' '));
        return response({ error: sensitive.join(' '), day: '2026-11-20', status: 'Staging' }, mode);
      });
      for (const action of ['upsert', 'redact'] as const) {
        const operation = mapping.sink.actions[action];
        if (!operation) throw new Error('missing action');
        const context = {
          config: { region: 'us' },
          credentials: ctx(fetch),
          log,
          pieceStore: {},
          now: () => '2026-11-09T00:00:00Z',
        } as unknown as ConnectorContext<PieceConfig>;
        const result = await invokeSinkAction(context, {
          sink: mapping,
          piece: sinkPieceMapping(mapping),
          action: operation,
          tokens: {
            key: 'member-id',
            fields: action === 'redact' ? { user_ids: ['member-id'] } : { event: event() },
          },
          runtime: { amplitudeFetch: fetch },
        });
        // The engine stores these reviewed reasons in last_error; it never stores provider prose.
        const observed = JSON.stringify({ result, log: log.mock.calls });
        for (const secret of sensitive) expect(observed).not.toContain(secret);
      }
    }
  });
  it('checks deletion jobs without a probe user and sanitizes failures', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response([{ day: '2026-11-09', status: 'done', app: 'private' }]))
      .mockRejectedValueOnce(new Error('secret-api-key secret-project-key'));
    expect(await amplitudeDeletionStatus(ctx(fetch), '2026-11-09', '2026-11-09')).toEqual({
      status: 'ok',
      response: [{ day: '2026-11-09', status: 'done' }],
    });
    expect(fetch.mock.calls[0]?.[1]?.method).toBe('GET');
    const result = await amplitudeDelete(ctx(fetch), ['member-id']);
    expect(JSON.stringify(result)).not.toMatch(/secret-api-key|secret-project-key/);
  });
  it.each(['upsert', 'merge', 'redact', 'dissolve'] as const)(
    'dispatches mapped %s through the host without invoking a piece',
    async (action) => {
      const mapping = sinkMappingById('amplitude');
      const operation = mapping.sink.actions[action];
      if (!operation) throw new Error('missing lifecycle operation');
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          response(action === 'redact' ? { day: '2026-11-20', status: 'staging' } : { code: 200 }),
        );
      const invoke = vi.fn().mockRejectedValue(new Error('No piece may receive these keys'));
      const context = {
        connectionId: 'connection-id',
        ingestRunId: 'run-id',
        config: { region: 'eu' },
        credentials: { apiKey: 'project-api-key', secretKey: 'project-secret-key' },
        now: () => '2026-11-09T00:00:00Z',
        pieceStore: {},
      } as unknown as ConnectorContext<PieceConfig>;
      const fields =
        action === 'redact'
          ? { user_ids: ['member-id'] }
          : action === 'dissolve'
            ? {
                group: {
                  group_type: 'ocmgr_organisation',
                  group_value: 'org-id',
                  group_properties: { $set: { members: 0 } },
                },
              }
            : { user_id: 'member-id', properties: { ocmgr_member_id: 'member-id' } };
      const result = await invokeSinkAction(context, {
        sink: mapping,
        piece: sinkPieceMapping(mapping),
        action: operation,
        tokens: { key: 'member-id', survivor: 'survivor-id', fields },
        runtime: { amplitudeFetch: fetch, invoke },
      });
      expect(result.status).toBe('ok');
      expect(invoke).not.toHaveBeenCalled();
      expect(String(fetch.mock.lastCall?.[0])).toContain(
        action === 'redact'
          ? '/api/2/deletions/users'
          : action === 'dissolve'
            ? '/groupidentify'
            : '/identify',
      );
      if (action === 'merge')
        expect(
          new URLSearchParams(fetch.mock.lastCall?.[1]?.body as string).get('identification'),
        ).toContain('"ocmgr_merged_into":"survivor-id"');
    },
  );

  it('batches concurrent page writes and keeps one result per delivery', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response({ code: 200 }));
    const dispatch = createAmplitudeBatcher();
    const result = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        dispatch(ctx(fetch), { kind: 'event', value: event(i), batch: true }),
      ),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(20);
    expect(
      JSON.parse(fetch.mock.calls[0]?.[1]?.body as string).events.map(
        (e: AmplitudeEvent) => e.insert_id,
      ),
    ).toEqual(Array.from({ length: 20 }, (_, i) => event(i).insert_id));
  });
  it.each(['null', 'anonymous', 'undefined', 'none', 'abc', '-1', '0'])(
    'refuses invalid ID %s',
    (value) => expect(amplitudeUserId(value)).toBe(false),
  );
});
