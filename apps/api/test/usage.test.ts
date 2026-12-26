import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runQuery } from '@ocmgr/engine';
import { TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('usage surfaces', () => {
  let h: ApiHarness;
  let other: string;
  beforeAll(async () => {
    h = await apiHarness();
    other = await seedWorkspace(h.t.system);
    const day = new Date().toISOString().slice(0, 10);
    for (const [ws, count] of [
      [h.workspaceId, 17],
      [other, 99],
    ] as const) {
      await h.t.superuser.query(
        'insert into usage_days(workspace_id,day,metric,count) values ($1,$2,$3,$4)',
        [ws, day, 'events_in', count],
      );
    }
  });
  afterAll(async () => h?.close());
  it('returns identical REST, MCP and CLI data with read access', async () => {
    const rest = await h.json('/v1/usage', { token: h.readToken });
    const tool = TOOLS_BY_NAME.get('get_usage');
    const mcp = await tool?.handler(
      {
        workspaceId: h.workspaceId,
        actor: { type: 'api' },
        writeEnabled: false,
        adminEnabled: false,
        run: (fn) => h.t.db.tenant(h.workspaceId, fn),
      },
      {},
    );
    const cli = await exec(
      process.execPath,
      [
        fileURLToPath(new URL('../../../packages/cli/dist/bin.js', import.meta.url)),
        'usage',
        '--json',
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: h.t.url,
          OCMGR_WORKSPACE: h.workspaceId,
        },
      },
    );
    expect(rest).toEqual(mcp);
    expect(JSON.parse(cli.stdout)).toEqual(rest);
    expect(rest).toMatchObject({
      months: [{ totals: { events_in: 17 } }, { totals: { events_in: 0 } }],
    });
    // Usage is a report; nothing in it is a price, an allowance or a limit.
    expect(Object.keys(rest as object).sort()).toEqual(
      ['days', 'family', 'judgment', 'months', 'refreshed_at', 'tone'].sort(),
    );
  });
  it('exposes the tenant-filtered barrier view to run_query', async () => {
    expect(
      (await runQuery(h.t.db, h.workspaceId, { sql: 'select count from analytics.usage_days' }))
        .rows,
    ).toEqual([{ count: '17' }]);
    expect(
      (await runQuery(h.t.db, other, { sql: 'select count from analytics.usage_days' })).rows,
    ).toEqual([{ count: '99' }]);
  });
});
