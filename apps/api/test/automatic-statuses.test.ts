import { createSegment } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('automatic status and snooze parity', () => {
  let h: ApiHarness;
  let memberId: string;
  let segmentId: string;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      memberId = (await seedIdentity(tx, await seedConnection(tx))).memberId;
      segmentId = (
        await createSegment(tx, {
          name: 'New programme',
          definition: { source: 'github' },
          statuses: [
            {
              key: 'new',
              label: 'New',
              tone: 'accent',
              filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
            },
          ],
        })
      ).id;
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('returns attribution, accepts snooze alone and shares default/toggle filtering and history', async () => {
    expect(await h.json(`/v1/segments/${segmentId}`)).toMatchObject({ automatic_statuses: 1 });
    const path = `/v1/segments/${segmentId}/members/${memberId}/status`;
    expect(await h.json(path)).toMatchObject({ status: 'new', setByType: 'system' });
    const future = new Date(Date.now() + 86400000).toISOString();
    expect(await h.json(path, post({ snooze_until: future }))).toMatchObject({
      status: 'new',
      setByType: 'system',
      snoozedUntil: future,
    });
    expect(await h.json(`/v1/members?segment=${segmentId}`)).toMatchObject({ total: 0 });
    expect(await h.json(`/v1/members?segment=${segmentId}&show_snoozed=true`)).toMatchObject({
      total: 1,
    });
    const tool = TOOLS_BY_NAME.get('set_segment_member_status');
    if (!tool) throw new Error('missing tool');
    await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      { segment: segmentId, memberId, status: 'new', snooze_until: null },
    );
    expect(await h.json(path)).toMatchObject({
      status: 'new',
      setByType: 'api',
      snoozedUntil: null,
    });
    expect(await h.json(`/v1/segments/${segmentId}/history`)).toMatchObject({
      transitions: expect.arrayContaining([
        expect.objectContaining({
          direction: 'status',
          reason: expect.objectContaining({ by: 'manual' }),
        }),
      ]),
    });
  });
});
