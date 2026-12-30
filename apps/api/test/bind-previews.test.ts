import type { EventsClient } from '@ocmgr/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkBackfill, checkBulk, mappings } from '../../../packages/engine/test/preview-cases.js';
import { checkReplay } from '../../../packages/events/test/replay-case.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('bind previews over REST', () => {
  let h: ApiHarness;
  const queued = vi.fn(async () => ({ queued: true }));
  const relabel = vi.fn(async () => {});
  const publish = vi.fn(async () => {});
  beforeEach(async () => {
    vi.clearAllMocks();
    h = await apiHarness({
      enqueueSinkBackfill: queued,
      relabel,
      eventsClient: () =>
        ({ publish, health: async () => ({ ok: true }) }) as unknown as EventsClient,
    });
  });
  afterEach(async () => {
    await h?.close();
  });
  async function post<T>(path: string, body: object): Promise<T> {
    const response = await h.request(path, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const { error } = (await response.json()) as { error: { code: string } };
      expect(response.status).toBe(error.code === 'USAGE' ? 400 : 409);
      throw error;
    }
    return (await response.json()) as T;
  }
  it.each(mappings)('binds %s before enqueueing', async (mapping) => {
    const url = (sink: string) => `/v1/sinks/${sink}/backfill`;
    await checkBackfill(
      h.t,
      h.workspaceId,
      mapping,
      (sink) => post(url(sink), { preview: true }),
      (sink, scope_version) => post(url(sink), { scope_version }),
      () => expect(queued).not.toHaveBeenCalled(),
    );
    expect(queued).toHaveBeenCalledTimes(2);
  });
  it('checks bulk undo before removal and relabel', async () => {
    const path = '/v1/merges:bulk-undo';
    await checkBulk(
      h.t,
      h.workspaceId,
      (connection_id) => post(path, { filter: { connection_id }, reason: 'test', dry_run: true }),
      (connection_id, review) =>
        post(path, {
          filter: { connection_id, until: review?.until },
          reason: 'test',
          scope_version: review?.scopeVersion,
        }),
      () => expect(relabel).not.toHaveBeenCalled(),
    );
  });
  it('bounds replay', async () => {
    await checkReplay(h.t, h.workspaceId, (input) => post('/v1/events/publish', input));
    expect(publish).toHaveBeenCalled();
  });
  it('refuses invalid combinations', async () => {
    const id = h.workspaceId,
      scope_version = 'a'.repeat(64);
    await expect(
      post('/v1/merges:bulk-undo', {
        filter: { connection_id: id },
        reason: 'test',
        scope_version,
        dry_run: true,
      }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      post(`/v1/sinks/${id}/backfill`, { preview: true, scope_version }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(post('/v1/events/publish', { through_position: 'invalid' })).rejects.toMatchObject(
      { code: 'USAGE' },
    );
    await expect(
      post('/v1/events/publish', { through_position: '0', event_id: id }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(queued).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
