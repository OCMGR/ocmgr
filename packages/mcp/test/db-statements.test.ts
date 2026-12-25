import { describe, expect, it, vi } from 'vitest';
import {
  DbStatementsInput,
  DbStatementsOutput,
  dbStatementsAccess,
  statementsSql,
} from '../src/db-statements.js';
import { invokeTool, TOOLS_BY_NAME, type ToolContext } from '../src/index.js';
import { listedInMode } from '../src/tool-list.js';

const statement = {
  queryId: '9223372036854775807',
  query: 'select $1',
  truncated: false,
  calls: 4,
  totalMs: 12,
  meanMs: 3,
  maxMs: 6,
  stddevMs: 1.5,
  rows: 4,
  sharedBlksHit: 3,
  sharedBlksRead: 1,
  hitRatio: 0.75,
  sharedBlkReadMs: null,
  sharedBlkWriteMs: null,
  tempBlksWritten: 2,
  walBytes: 9,
};
function fixture(
  options: {
    installed?: boolean;
    readable?: boolean;
    hidden?: boolean;
    allowed?: boolean;
    error?: string;
    signature?: string;
  } = {},
) {
  const query = vi.fn(async (text: string) => {
    if (text.includes('from pg_extension'))
      return { rows: options.installed === false ? [] : [{ namespace: 'public' }] };
    if (text.includes('pg_has_role'))
      return { rows: [{ readable: options.readable !== false, role: 'ocmgr' }] };
    if (text.includes('from pg_proc'))
      return {
        rows: [
          {
            role: 'ocmgr',
            database: 'only_me',
            allowed: options.allowed !== false,
            signature: options.signature ?? 'pg_stat_statements_reset(oid,oid,bigint,boolean)',
          },
        ],
      };
    if (options.error)
      throw Object.assign(new Error('private driver detail'), { code: options.error });
    if (text.includes('pg_stat_statements_info'))
      return {
        rows: [
          {
            database: 'only_me',
            trackIoTiming: false,
            statsSince: new Date('2026-11-30T00:00:00Z'),
            dealloc: 2,
          },
        ],
      };
    if (text.includes('as hidden')) return { rows: [{ hidden: options.hidden === true }] };
    if (text.includes('ocmgr_db_statements_report')) return { rows: [statement] };
    return { rows: [] };
  });
  // The real driver's generic row contract; responses above are deliberately typed by query.
  return {
    query,
    access: dbStatementsAccess({
      query: query as Parameters<typeof dbStatementsAccess>[0]['query'],
    }),
  };
}
describe('database statements', () => {
  it('validates bounds and defaults once, preserving bigint query IDs and timing nulls', async () => {
    expect(DbStatementsInput.parse({})).toEqual({ top: 20, sort: 'total' });
    for (const input of [
      { top: 0 },
      { top: 101 },
      { top: 1.1 },
      { sort: 'total;drop' },
      { minCalls: -1 },
    ])
      expect(DbStatementsInput.safeParse(input).success).toBe(false);
    const { access, query } = fixture();
    const result = DbStatementsOutput.parse(
      await access.get(DbStatementsInput.parse({ minCalls: 5, top: 10 })),
    );
    expect(result).toMatchObject({
      database: 'only_me',
      trackIoTiming: false,
      statsSince: '2026-11-30T00:00:00.000Z',
      dealloc: 2,
      statements: [statement],
    });
    expect(query).toHaveBeenLastCalledWith(expect.any(String), [5, 10]);
  });
  it.each([
    ['total', 'total_exec_time'],
    ['mean', 'mean_exec_time'],
    ['calls', 'calls'],
  ] as const)(
    'ranks by %s with current-database isolation and bounded original text',
    (sort, column) => {
      const sql = statementsSql('a"b', sort);
      expect(sql).toContain(`order by s.${column} desc`);
      expect(sql).toContain('"a""b".pg_stat_statements');
      expect(sql).toContain('join pg_database d on d.oid = s.dbid');
      expect(sql).toContain('d.datname = current_database()');
      expect(sql).toContain("position('ocmgr_db_statements_report' in s.query) = 0");
      expect(sql).toContain('left(s.query, 2000)');
      expect(sql).toContain('length(s.query) > 2000');
      expect(sql).toContain('shared_blk_read_time');
      expect(sql).toContain('shared_blk_write_time');
      expect(sql).toContain("current_setting('track_io_timing') = 'on'");
      expect(sql).not.toContain('regexp_replace');
    },
  );
  it.each([
    [{ installed: false }, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'],
    [{ error: '55000' }, 'shared_preload_libraries'],
    [{ error: '42501' }, 'GRANT pg_read_all_stats TO "ocmgr" WITH INHERIT TRUE;'],
    [{ readable: false }, 'GRANT pg_read_all_stats TO "ocmgr" WITH INHERIT TRUE;'],
    [{ hidden: true }, 'GRANT pg_read_all_stats TO "ocmgr" WITH INHERIT TRUE;'],
  ])('fails explicitly for unavailable or incomplete statistics: %j', async (options, hint) => {
    await expect(fixture(options).access.get(DbStatementsInput.parse({}))).rejects.toMatchObject({
      code: 'CONFIG',
      hint: expect.stringContaining(hint),
    });
  });
  it('never exposes arbitrary driver errors as configuration hints', async () => {
    await expect(
      fixture({ error: '08006' }).access.get(DbStatementsInput.parse({})),
    ).rejects.toMatchObject({ code: '08006' });
  });
  it.each([
    'pg_stat_statements_reset(oid,oid,bigint)',
    'pg_stat_statements_reset(oid,oid,bigint,boolean)',
  ])('reports the actual installed EXECUTE signature %s', async (signature) => {
    await expect(fixture({ allowed: false, signature }).access.reset()).rejects.toMatchObject({
      code: 'CONFIG',
      hint: `As the function owner/superuser: GRANT EXECUTE ON FUNCTION ${signature} TO "ocmgr";`,
    });
  });
  it('maps reset privilege races and never resets another database', async () => {
    await expect(fixture({ error: '42501' }).access.reset()).rejects.toMatchObject({
      code: 'CONFIG',
      hint: expect.stringContaining('GRANT EXECUTE'),
    });
    const { access, query } = fixture();
    expect(await access.reset()).toMatchObject({
      database: 'only_me',
      message: expect.stringContaining('no community data'),
    });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'pg_stat_statements_reset(0::oid, (select oid from pg_database where datname = current_database()), 0::bigint)',
      ),
    );
  });
  it.each(['masked', 'pseudonymous'] as const)(
    'refuses SQL literals before reading the instance pool in %s mode',
    async (mode) => {
      const tool = TOOLS_BY_NAME.get('get_db_statements');
      if (!tool) throw new Error('missing report tool');
      const get = vi.fn(async () => ({
        database: 'only_me',
        trackIoTiming: false,
        statsSince: null,
        dealloc: 0,
        statements: [{ ...statement, query: "select 'private.canary@example.test' as email" }],
      }));
      const ctx = {
        workspaceId: 'test',
        adminEnabled: true,
        instanceOperator: true,
        writeEnabled: true,
        agentChannel: true,
        actor: { type: 'operator', id: 'test' },
        run: async () => mode,
        dbStatements: { get },
      } as unknown as ToolContext;
      const args = tool.input.parse({});
      const plain = await invokeTool(tool, { ...ctx, agentChannel: false }, args);
      expect(JSON.stringify(plain)).toContain('private.canary@example.test');
      get.mockClear();
      await expect(invokeTool(tool, ctx, args)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(get).not.toHaveBeenCalled();
    },
  );
  it('requires confirmation, audits intent and completion, and uses no destructive annotation', async () => {
    const tool = TOOLS_BY_NAME.get('reset_db_statements');
    if (!tool) throw new Error('missing reset tool');
    const calls: string[] = [];
    const ctx = {
      adminEnabled: true,
      instanceOperator: true,
      actor: { type: 'operator', id: 'test' },
      workspaceId: 'test',
      dbStatements: {
        reset: async () => {
          calls.push('reset');
          return {
            database: 'only_me',
            message:
              'Cleared query statistics for this database only; no community data was changed.',
          };
        },
      },
      run: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          insert: () => ({
            values: async (v: { action: string }) => {
              calls.push(v.action);
            },
          }),
        }),
    } as unknown as ToolContext;
    await expect(tool.handler(ctx, {})).rejects.toThrow();
    expect(calls).toEqual([]);
    await tool.handler(ctx, { confirm: true });
    expect(calls).toEqual(['db.statements.reset_requested', 'reset', 'db.statements.reset']);
    expect(tool.annotations).toMatchObject({
      destructiveHint: false,
      readOnlyHint: false,
      idempotentHint: false,
    });
  });
  it.each([
    ['get_db_statements', {}],
    ['reset_db_statements', { confirm: true }],
  ] as const)(
    'refuses served workspace admins before %s reaches the shared pool',
    async (name, input) => {
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) throw new Error(`missing ${name}`);
      const get = vi.fn();
      const reset = vi.fn();
      const run = vi.fn();
      await expect(
        tool.handler(
          {
            adminEnabled: true,
            dbStatements: { get, reset },
            run,
          } as unknown as ToolContext,
          input,
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(get).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    },
  );
  it.each(['get_db_statements', 'reset_db_statements'])(
    '%s follows ops scope and stays out of compact/act lists',
    async (name) => {
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) throw new Error('missing tool');
      await expect(tool.handler({ adminEnabled: false } as ToolContext, {})).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(listedInMode(tool, 'compact')).toBe(false);
      expect(listedInMode(tool, 'act')).toBe(false);
      expect(listedInMode(tool, 'full')).toBe(true);
    },
  );
});

it.each(['get_db_statements', 'reset_db_statements'])(
  'refuses %s when the operator capability is absent',
  async (name) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(name);
    await expect(
      tool.handler(
        { adminEnabled: true, instanceOperator: true } as ToolContext,
        { confirm: true },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG' });
  },
);
