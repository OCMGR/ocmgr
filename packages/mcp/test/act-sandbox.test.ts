import { createHmac, randomUUID } from 'node:crypto';
import * as engine from '@ocmgr/engine';
import { actCallKey, findReferences, parseGatewayPolicy, RequestRefusedError } from '@ocmgr/engine';
import { describe, expect, it, vi } from 'vitest';
import { ActInput } from '../src/act/protocol.js';
import { ActExecution, type ActServices, executeAct } from '../src/act/runtime.js';
import { ExploreRateLimitError, ToolAccessError, type ToolContext } from '../src/context.js';
import { runExploration } from '../src/explore/continuation.js';
import { SandboxStop } from '../src/explore/protocol.js';
import { runSandbox } from '../src/explore/runner.js';
import { act, actServices } from '../src/tools/act.js';

const member = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ref = (n: number, field = 'email') => `{{datum:${member(n)}.${field}}}`;
function fixture(policy: Record<string, unknown> = {}) {
  const journal = new Map<string, unknown>();
  const servers = ['one', 'two'].map((slug, i) => ({
    id: member(1000 + i),
    slug,
    policy: parseGatewayPolicy({ fields: ['email', 'name'], tools: ['send'], ...policy }),
  }));
  const forwarded = vi.fn(async (_args: unknown) => ({ next: true }));
  const services: ActServices = {
    authorize: vi.fn(async () => {}),
    read: vi.fn(async () => ({ members: [{ memberRef: `{{datum:${member(1)}}}` }] })),
    server: async (name) => {
      const server = servers.find((s) => s.slug === name || s.id === name);
      if (!server) throw new Error('Missing fixture server');
      return server;
    },
    servers: async () => servers,
    preview: vi.fn(async (_server, _tool, args) => ({
      references: findReferences(args, _server.policy.embed).map((r) => ({
        ...(r.position ? { path: r.path, position: r.position } : {}),
        memberRef: `{{datum:${r.memberId}}}`,
        memberLabel: 'Member 0000',
        field: r.field,
        allowed: true,
        available: true,
        reason: null,
      })),
      would_call: true,
      reason: null,
    })),
    list: vi.fn(async () => [
      {
        name: 'send',
        description: 'Send a gift',
        inputSchema: { type: 'object', properties: { email: { type: 'string' } } },
      },
    ]),
    call: async (server, tool, args, key, ordinal, gate, onResolved) => {
      await gate(server);
      const callKey = actCallKey(key, ordinal, server.id, tool, args);
      if (journal.has(callKey)) return journal.get(callKey);
      onResolved(findReferences(args).flatMap((ref) => (ref.memberId ? [ref.memberId] : [])));
      const result = await forwarded(args);
      journal.set(callKey, result);
      return result;
    },
  };
  const run = (code: string, input: { dry_run?: boolean; plan_hash?: string } = {}) =>
    executeAct({ code, ...input }, services, { workspaceId: randomUUID() }, randomUUID());
  return { services, run, forwarded, journal };
}
describe('act parent bridge', { timeout: 20000 }, () => {
  it('stops before forwarding if the preview catches the shared message limit', async () => {
    const f = fixture();
    const result = await f.run(`
      await ocmgr.gateway('one', 'send', {});
      try { for (let i = 1; i <= 100; i++) ocmgr.checkpoint({i}); } catch {}
      return 'finished';
    `);
    expect(result).toMatchObject({
      partial: true,
      reason: 'LIMIT',
      error: { code: 'LIMIT', message: 'Act message limit exceeded' },
      value: null,
    });
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it('does not forward after an oversized preview falls back to a checkpoint', async () => {
    const f = fixture();
    const code = `
      await ocmgr.gateway('one', 'send', {});
      ocmgr.checkpoint({sent: 2});
      return 'x'.repeat(70000);
    `;
    const saved = { sent: 1 };
    const checkpoint = vi.fn();
    const result = await executeAct(
      { code },
      f.services,
      { workspaceId: randomUUID(), resume: saved, onCheckpoint: checkpoint },
      randomUUID(),
    );
    expect(f.forwarded).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(result).toMatchObject({ partial: true, reason: 'RESULT_TOO_LARGE', value: saved });
    expect(result.stats.bytesOut).toBe(
      Buffer.byteLength(JSON.stringify({ value: saved, logs: [] })),
    );
    const dry = await f.run(code, { dry_run: true });
    expect(dry).toMatchObject({ partial: true, reason: 'RESULT_TOO_LARGE', value: { sent: 2 } });
  });
  it('keeps gateway capabilities out of explore and supplies all three only to act', async () => {
    expect(
      (
        await runSandbox(
          'return [typeof ocmgr.gateway,typeof ocmgr.gatewaySearch,typeof ocmgr.gatewayHelp]',
          async () => null,
        )
      ).value,
    ).toEqual(['undefined', 'undefined', 'undefined']);
    const f = fixture();
    const result = await f.run(
      `return [await ocmgr.gatewaySearch('gift'), await ocmgr.gatewayHelp('one','send'), await ocmgr.gateway('one','send',{email:'${ref(1)}'})]`,
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject([
      {
        tools: [
          { server: 'one', name: 'send' },
          { server: 'two', name: 'send' },
        ],
      },
      { inputSchema: { type: 'object' } },
      { ok: true },
    ]);
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it.each([50, 51])('reports whether gatewaySearch omitted any of %i matches', async (count) => {
    const f = fixture();
    f.services.list = async () =>
      Array.from({ length: count }, (_, i) => ({
        name: `gift_${i}`,
        inputSchema: { type: 'object' },
      }));
    const result = await f.run("return await ocmgr.gatewaySearch('gift',{server:'one'})");
    expect(result.value).toMatchObject({ truncated: count > 50, tools: expect.any(Array) });
    expect((result.value as { tools: unknown[] }).tools).toHaveLength(50);
  });
  it.each([20, 21])('reports partial discovery across %i configured gateways', async (count) => {
    const f = fixture();
    const template = await f.services.server('one');
    const servers = Array.from({ length: count }, (_, i) => ({
      ...template,
      id: member(i + 1),
      slug: `vendor-${i}`,
    }));
    f.services.servers = async (limit = 20) => servers.slice(0, limit);
    const result = await f.run("return await ocmgr.gatewaySearch('gift')", { dry_run: true });
    expect(result.value).toMatchObject({
      truncated: count > 20,
      tools: expect.arrayContaining([
        { server: 'vendor-19', name: 'send', description: 'Send a gift' },
      ]),
    });
    expect(f.services.list).toHaveBeenCalledTimes(20);
  });
  it('stops before contacting another gateway after filling the result', async () => {
    const f = fixture();
    vi.mocked(f.services.list).mockResolvedValueOnce(
      Array.from({ length: 50 }, (_, i) => ({
        name: `gift_${i}`,
        inputSchema: { type: 'object' },
      })),
    );
    const result = await f.run("return await ocmgr.gatewaySearch('gift')", { dry_run: true });
    expect(result.value).toMatchObject({ truncated: true });
    expect(f.services.list).toHaveBeenCalledTimes(1);
  });
  it('searches the other servers when one vendor cannot be reached', async () => {
    const f = fixture();
    const list = f.services.list;
    f.services.list = vi.fn<ActServices['list']>(async (server, check) => {
      if (server.slug === 'one') throw new Error('refused');
      return list(server, check);
    });
    expect((await f.run("return await ocmgr.gatewaySearch('gift')")).value).toMatchObject({
      tools: [{ server: 'two', name: 'send' }],
      truncated: false,
      unavailable: [{ server: 'one', code: expect.any(String), message: expect.any(String) }],
    });
    expect(vi.mocked(f.services.list).mock.calls.map(([server]) => server.slug)).toEqual([
      'one',
      'two',
      'two',
    ]);
    // Asking for that one server by name still says it failed.
    expect(
      (await f.run("return await ocmgr.gatewaySearch('gift',{server:'one'})")).value,
    ).toMatchObject({ ok: false, error: { message: expect.any(String) } });
  });
  it('bounds a silent vendor to ten seconds or the remaining run time', async () => {
    vi.useFakeTimers();
    try {
      const { services } = fixture();
      const list = vi.mocked(services.list);
      list.mockImplementationOnce(() => new Promise(() => {}));
      const start = Date.now();
      const execution = new ActExecution(services, true, randomUUID(), start + 12_000);
      const result = execution.dispatch({ id: 1, op: 'gatewaySearch', name: 'gift' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(list).toHaveBeenCalledTimes(2);
      expect(list.mock.calls.map((args) => args[2])).toEqual([start + 10_000, start + 12_000]);
      await expect(result).resolves.toMatchObject({
        tools: [{ server: 'two' }],
        unavailable: [{ server: 'one', code: 'UPSTREAM' }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['size', 'pages'])(
    'isolates catalogue %s limits only in all-server searches',
    async (limit) => {
      const f = fixture();
      const list = f.services.list;
      const vendor = actServices({
        gateway: { db: {} },
        run: async () => ({}),
      } as unknown as ToolContext);
      const huge = {
        name: 'huge',
        description: 'x'.repeat(256 * 1024),
        inputSchema: { type: 'object' as const },
      };
      const page = vi
        .spyOn(engine, 'gatewayListTools')
        .mockResolvedValue(
          limit === 'pages' ? { tools: [], nextCursor: 'more' } : { tools: [huge] },
        );
      try {
        f.services.list = (server, ...args) =>
          server.slug === 'one' ? vendor.list(server, ...args) : list(server, ...args);
        const result = await f.run("return await ocmgr.gatewaySearch('gift')");
        expect(result.value).toMatchObject({
          tools: [{ server: 'two', name: 'send' }],
          unavailable: [{ server: 'one', message: expect.stringContaining('discovery exceeds') }],
        });
        expect(page).toHaveBeenCalledTimes(limit === 'pages' ? 10 : 1);
        const deadlines = page.mock.calls.map((args) => args[4]);
        expect(deadlines[0]).toBeTypeOf('number');
        expect(new Set(deadlines).size).toBe(1);
        expect(
          (await f.run("return await ocmgr.gatewaySearch('gift',{server:'one'})")).value,
        ).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
        expect(page.mock.calls.at(-1)?.[4]).toBeUndefined();
      } finally {
        page.mockRestore();
      }
    },
  );
  it.each([
    [new ToolAccessError('FORBIDDEN', 'access revoked'), 'FORBIDDEN'],
    [new ExploreRateLimitError('rate limit'), 'RATE_LIMITED'],
  ] as const)('ends only the all-server search on %s', async (error, code) => {
    const f = fixture();
    const list = vi.mocked(f.services.list).mockRejectedValue(error);
    const result = await f.run("return [await ocmgr.gatewaySearch('gift'), 'continued']");
    expect(result.value).toEqual([
      { ok: false, error: { code, message: error.message } },
      'continued',
    ]);
    expect(list.mock.calls.map(([server]) => server.slug)).toEqual(['one', 'one']);
  });
  it('lists a server that refused discovery as unavailable and searches the others', async () => {
    const f = fixture();
    vi.mocked(f.services.list).mockRejectedValueOnce(
      new RequestRefusedError('FORBIDDEN', 'policy refused'),
    );
    const result = await f.run("return await ocmgr.gatewaySearch('gift')");
    expect(result.value).toMatchObject({
      tools: [{ server: 'two', name: 'send' }],
      unavailable: [{ server: 'one', code: 'FORBIDDEN', message: 'policy refused' }],
    });
  });
  it('stops the Act run on SandboxStop during all-server search', async () => {
    const f = fixture();
    vi.mocked(f.services.list).mockRejectedValueOnce(new SandboxStop('LIMIT', 'budget exhausted'));
    const result = await f.run("await ocmgr.gatewaySearch('gift'); return 'continued'");
    expect(result.error?.code).toBe('LIMIT');
    expect(f.services.list).toHaveBeenCalledOnce();
  });
  it('passes on what the vendor said when its tool reports an error', async () => {
    const f = fixture();
    f.services.call = async () => ({
      isError: true,
      content: [
        { type: 'text', text: 'No contact for ' },
        { type: 'text', text: 'x'.repeat(5000) },
      ],
    });
    const { error } = (await f.run("return await ocmgr.gateway('one','send',{})")).value as {
      error: { message: string };
    };
    expect(error.message).toMatch(/^Upstream tool reported an error: No contact for/);
    expect(error.message.length).toBeLessThan(1100);
  });
  it('returns upstream tool errors as data without treating them as success', async () => {
    const f = fixture();
    const original = f.services.call;
    f.services.call = async (...args) => {
      await original(...args);
      return { isError: true, content: [] };
    };
    expect((await f.run("return await ocmgr.gateway('one','send',{})")).value).toMatchObject({
      ok: false,
      error: { code: 'UPSTREAM' },
    });
  });

  it('returns a refused journal replay as CONFLICT data in the guest result and checkpoint', async () => {
    const f = fixture();
    f.services.call = async () => {
      throw new RequestRefusedError(
        'CONFLICT',
        'Journal result was erased; this call cannot be replayed.',
      );
    };
    const checkpoint = vi.fn();
    const result = await executeAct(
      {
        code: "const result = await ocmgr.gateway('one', 'send', {}); ocmgr.checkpoint(result); return {partial:true,result};",
      },
      f.services,
      { workspaceId: randomUUID(), onCheckpoint: checkpoint },
      randomUUID(),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ result: { ok: false, error: { code: 'CONFLICT' } } });
    expect(checkpoint).toHaveBeenLastCalledWith({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Journal result was erased; this call cannot be replayed.',
      },
    });
    expect(result.stats.membersResolved).toBe(0);
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it('has strict inputs and requires write scope even for dry runs', async () => {
    expect(ActInput.safeParse({ code: 'return 1', bogus: true }).success).toBe(false);
    expect(ActInput.safeParse({ code: 'return 1', plan_hash: 'bad' }).success).toBe(false);
    await expect(
      act.handler({ writeEnabled: false } as ToolContext, { code: 'return 1', dry_run: true }),
    ).rejects.toThrow('write');
  });
  it('returns a deterministic value-free dry plan and never forwards', async () => {
    const f = fixture();
    const a = await f.run(
      `return await ocmgr.gateway('one','send',{email:'${ref(1)}', pack:'hoodie'})`,
      { dry_run: true },
    );
    const b = await f.run(
      `return await ocmgr.gateway('one','send',{pack:'hat',email:'${ref(1)}'})`,
      { dry_run: true },
    );
    expect(a.value).toEqual({ ok: true, result: { dryRun: true } });
    expect(a.plan_hash).not.toBe(b.plan_hash);
    expect(a.plan).toEqual([
      {
        ordinal: 1,
        server: 'one',
        tool: 'send',
        references: [
          { memberRef: `{{datum:${member(1)}}}`, memberLabel: 'Member 0000', field: 'email' },
        ],
        wouldResolve: true,
      },
    ]);
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it('refuses a changed hash before forwarding anything', async () => {
    const f = fixture();
    expect(
      (await f.run("return await ocmgr.gateway('one','send',{})", { plan_hash: '0'.repeat(64) }))
        .error?.code,
    ).toBe('CONFLICT');
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it.each([
    `await ocmgr.gateway('two','send',{email:'${ref(1)}'})`,
    `await ocmgr.gateway('one','other',{email:'${ref(1)}'})`,
    `await ocmgr.gateway('one','send',{email:'${ref(2)}'})`,
    `await ocmgr.gateway('one','send',{email:'${ref(1, 'name')}'})`,
  ])('refuses runtime plan divergence at its ordinal: %s', async (changed) => {
    const f = fixture();
    const code = `const r = await ocmgr.gateway('one','send',{}); if(r.result.dryRun) await ocmgr.gateway('one','send',{email:'${ref(1)}'}); else ${changed}; return await ocmgr.gateway('one','send',{});`;
    const dry = await f.run(code, { dry_run: true });
    const result = await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' });
    expect(result).toMatchObject({
      partial: true,
      reason: 'CONFLICT',
      error: { message: expect.stringContaining('ordinal 2') },
    });
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('reports a confirmed plan that finished before its last call', async () => {
    const f = fixture();
    const code =
      "const r=await ocmgr.gateway('one','send',{}); if(r.result.dryRun) await ocmgr.gateway('two','send',{});";
    const dry = await f.run(code, { dry_run: true });
    const result = await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' });
    expect(result).toMatchObject({
      partial: true,
      error: { code: 'CONFLICT', message: expect.stringContaining('ordinal 2') },
    });
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('binds a reviewed refusal and returns it to the script on both passes', async () => {
    const f = fixture();
    const code = "return await ocmgr.gateway('one','send',{});";
    const original = f.services.preview;
    f.services.preview = async () => ({
      references: [],
      would_call: false,
      reason: 'Tool is disabled',
    });
    const dry = await f.run(code, { dry_run: true });
    expect(dry.value).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect((await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' })).value).toEqual(dry.value);
    f.services.preview = original;
    expect((await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' })).error?.code).toBe(
      'CONFLICT',
    );
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it('refuses extra real calls beyond the plan', async () => {
    const f = fixture();
    const code =
      "const r=await ocmgr.gateway('one','send',{}); if(!r.result.dryRun) await ocmgr.gateway('one','send',{});";
    const dry = await f.run(code, { dry_run: true });
    expect((await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' })).error?.message).toContain(
      'ordinal 2',
    );
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('requires a reviewed plan above the smallest server threshold before forwarding', async () => {
    const f = fixture({ require_plan_over: 1 });
    const code = `return await ocmgr.gateway('one','send',{emails:['${ref(1)}','${ref(2)}']});`;
    const denied = await f.run(code);
    expect(denied.error).toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('2 distinct members'),
    });
    expect(f.forwarded).not.toHaveBeenCalled();
    const dry = await f.run(code, { dry_run: true });
    expect((await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' })).error).toBeUndefined();
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('requires a reviewed plan for every run when the threshold is 0', async () => {
    const f = fixture({ require_plan_over: 0 });
    for (const code of [
      `return await ocmgr.gateway('one','send',{email:'${ref(1)}'});`,
      "return await ocmgr.gateway('one','send',{});",
    ]) {
      const denied = await f.run(code);
      expect(denied.error).toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('every run'),
      });
      const dry = await f.run(code, { dry_run: true });
      expect((await f.run(code, { plan_hash: dry.plan_hash ?? 'missing' })).error).toBeUndefined();
    }
    expect(f.forwarded).toHaveBeenCalledTimes(2);
    // A run that touches no gateway server is not reviewed.
    expect((await f.run('return 1;')).error).toBeUndefined();
  });
  it('refuses an unplanned runtime threshold crossing', async () => {
    const f = fixture({ require_plan_over: 1 });
    const result = await f.run(
      `const r=await ocmgr.gateway('one','send',{email:'${ref(1)}'}); if(!r.result.dryRun) await ocmgr.gateway('two','send',{email:'${ref(2)}'});`,
    );
    expect(result.error?.code).toBe('FORBIDDEN');
    expect(result.error?.message).toContain('ordinal 2');
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('stops on call and distinct-member budgets', async () => {
    const f = fixture({ require_plan_over: 1000 });
    expect(
      (
        await f.run("for(let i=0;i<26;i++) await ocmgr.gateway('one','send',{});", {
          dry_run: true,
        })
      ).error?.code,
    ).toBe('LIMIT');
    const refs = Array.from({ length: 101 }, (_, i) => ref(i + 1));
    expect(
      (
        await f.run(`return await ocmgr.gateway('one','send',{emails:${JSON.stringify(refs)}});`, {
          dry_run: true,
        })
      ).error?.message,
    ).toContain('distinct-member budget 100');
    expect(f.forwarded).not.toHaveBeenCalled();
  });
  it('bounds policy raises and counts members resolved before a vendor failure', async () => {
    expect(parseGatewayPolicy({})).toMatchObject({ act_only: false, require_plan_over: 10 });
    expect(() => parseGatewayPolicy({ act_max_calls: 101 })).toThrow();
    expect(() => parseGatewayPolicy({ act_max_members: 1001 })).toThrow();
    const f = fixture({ require_plan_over: 1, act_max_calls: 40, act_max_members: 150 });
    const original = f.services.call;
    f.services.call = async (...args) => {
      await original(...args);
      throw new Error('private@example.com');
    };
    const execution = new ActExecution(f.services, false, randomUUID(), Date.now() + 10000);
    expect(
      await execution.dispatch({
        id: 1,
        op: 'gateway',
        server: 'one',
        name: 'send',
        args: { email: ref(1) },
      }),
    ).toMatchObject({ ok: false, error: { code: 'UPSTREAM' } });
    expect(execution.resolvedMembers.size).toBe(1);
    await expect(
      execution.dispatch({
        id: 2,
        op: 'gateway',
        server: 'two',
        name: 'send',
        args: { email: ref(2) },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.forwarded).toHaveBeenCalledTimes(1);
  });
  it('admits at most one act sandbox per workspace and two per process', async () => {
    const firstWorkspace = randomUUID();
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatch = async () => {
      entered?.();
      await blocked;
      return {};
    };
    const first = runSandbox("return await ocmgr.gateway('one','send',{})", dispatch, {
      bindings: 'act',
      workspaceId: firstWorkspace,
    });
    await ready;
    expect(
      (await runSandbox('return 1', dispatch, { bindings: 'act', workspaceId: firstWorkspace }))
        .error?.code,
    ).toBe('BUSY');
    let enteredSecond: (() => void) | undefined;
    const secondReady = new Promise<void>((resolve) => {
      enteredSecond = resolve;
    });
    const second = runSandbox(
      "return await ocmgr.gateway('one','send',{})",
      async () => {
        enteredSecond?.();
        await blocked;
        return {};
      },
      { bindings: 'act', workspaceId: randomUUID() },
    );
    await secondReady;
    try {
      expect(
        (await runSandbox('return 1', dispatch, { bindings: 'act', workspaceId: randomUUID() }))
          .error?.code,
      ).toBe('BUSY');
    } finally {
      release?.();
      await Promise.all([first, second]);
    }
  });
  it('uses act deadlines and stops the sandbox at the wall clock', async () => {
    const f = fixture();
    const result = await executeAct(
      { code: 'while(true) {}' },
      f.services,
      { workspaceId: randomUUID(), timeoutMs: 500 },
      randomUUID(),
    );
    expect(result.error?.code).toBe('TIMEOUT');
    expect(f.forwarded).not.toHaveBeenCalled();
    const e = new ActExecution(f.services, false, randomUUID(), Date.now() - 1);
    await expect(
      e.dispatch({ id: 1, op: 'gateway', server: 'one', name: 'send', args: {} }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
  it('binds run keys into signed continuations and replays identical ordinals once', async () => {
    const f = fixture();
    const code =
      "const r=await ocmgr.gateway('one','send',{}); ocmgr.checkpoint(r); return {partial:true};";
    const sign = async (value: string) =>
      createHmac('sha256', 'act-test').update(value).digest('hex');
    const options = {
      workspaceId: randomUUID(),
      principal: 'one',
      privacy: 'pseudonymous' as const,
      sign,
      bindings: 'act' as const,
      execute: (opts: Parameters<typeof executeAct>[2], key: string) =>
        executeAct({ code }, f.services, opts, key),
    };
    const a = await runExploration(code, f.services.read, options);
    const b = await runExploration(code, f.services.read, {
      ...options,
      continuation: a.continuation,
    });
    expect(a.continuation).toBeTruthy();
    expect(b.error).toBeUndefined();
    expect(f.forwarded).toHaveBeenCalledTimes(1);
    expect(f.journal.size).toBe(1);
    const { bindings: _bindings, ...readOptions } = options;
    await expect(
      runExploration(code, f.services.read, {
        ...readOptions,
        continuation: a.continuation,
      }),
    ).rejects.toThrow('binding set');
  });
});

it('reports embedded occurrences and positions in an act dry plan', async () => {
  const f = fixture({ embed: true });
  const text = `Hi ${ref(1, 'name')} and ${ref(2, 'name')}`;
  const result = await executeAct(
    {
      code: `return await ocmgr.gateway('one','send',${JSON.stringify({ text })});`,
      dry_run: true,
    },
    f.services,
    {},
    randomUUID(),
  );
  expect(result.error).toBeUndefined();
  expect(result.plan?.[0]?.references).toMatchObject([
    { path: '$/text', position: { start: 3, end: 3 + ref(1, 'name').length } },
    { path: '$/text', position: { start: 8 + ref(1, 'name').length } },
  ]);
  expect(f.forwarded).not.toHaveBeenCalled();
});
