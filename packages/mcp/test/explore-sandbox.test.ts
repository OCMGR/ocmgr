import { type ChildProcess, execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runExploration } from '../src/explore/continuation.js';
import { readFrames } from '../src/explore/framing.js';
import { childEnvironment, childExecArgv } from '../src/explore/isolation.js';
import { boundedValue, EXPLORE_LIMITS as L } from '../src/explore/protocol.js';
import { runSandbox } from '../src/explore/runner.js';

afterEach(() => vi.unstubAllEnvs());
const run = (code: string, timeoutMs = 2500) =>
  runSandbox(code, async () => ({ ok: true }), { timeoutMs });
// Vitest's default 5s is shorter than the sandbox's own 10s wall deadline: on a
// slow runner it could abandon the memory test before the sandbox answers. An
// orphaned child would hold admission and make later tests read BUSY.
describe('explore sandbox security', { timeout: L.wallMs * 2 }, () => {
  it.each([
    'return typeof globalThis.process',
    'return Function("return typeof process")()',
    'return typeof require',
    'return typeof process',
    'return typeof fetch',
    'return typeof setTimeout',
    'return typeof Buffer',
    'return ocmgr.budget.constructor("return typeof process")()',
    'return ocmgr.checkpoint.constructor("return typeof process")()',
    'return ocmgr.call.constructor("return typeof process")()',
    'return (async()=>{}).constructor("return typeof require")().then(x=>x)',
  ])('does not expose host capabilities: %s', async (code) => {
    expect(await run(code)).toMatchObject({ value: 'undefined', truncated: false });
  });
  it('refuses imports', async () => {
    expect((await run('return await import("node:fs")')).error?.code).toBe('SANDBOX');
  });
  it('contains prototype pollution in the guest and copies JSON across IPC', async () => {
    const result = await runSandbox(
      'Object.prototype.polluted = true; return await ocmgr.call("test", JSON.parse(\'{"__proto__":{"polluted":true}}\'))',
      async (r) => {
        expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
        expect(Object.getPrototypeOf(r.args)).toBe(Object.prototype);
        return { safe: true };
      },
    );
    expect(result.value).toEqual({ safe: true });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
  it('interrupts an infinite loop', async () => {
    expect((await run('while (true) {}', 1500)).error?.code).toBe('TIMEOUT');
  });
  it.each([
    'const a=[]; while(true) a.push(new Array(100000).fill(1))',
    'const a=[]; while(true) a.push(new ArrayBuffer(32*1024*1024))',
  ])('enforces Wasm memory and keeps child RSS below 200MiB: %s', async (code) => {
    let peakKiB = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const samples: Promise<void>[] = [];
    try {
      const result = await runSandbox(code, async () => null, {
        onChild: (child) => {
          timer = setInterval(() => {
            samples.push(
              promisify(execFile)('ps', ['-o', 'rss=', '-p', String(child.pid)])
                .then(({ stdout }) => {
                  peakKiB = Math.max(peakKiB, Number(stdout.trim()) || 0);
                })
                .catch(() => {}),
            );
          }, 10);
        },
      });
      expect(result.error?.message).toContain('memory limit');
    } finally {
      clearInterval(timer);
      await Promise.all(samples);
    }
    expect(peakKiB).toBeGreaterThan(0);
    expect(peakKiB).toBeLessThan(200 * 1024);
  });
  it('says what a script threw, and where', async () => {
    const message = async (code: string) => (await run(code)).error;
    expect(await message('const a = 1;\nreturn a + missing;')).toEqual({
      code: 'SANDBOX',
      message: "JavaScript failed: ReferenceError: 'missing' is not defined (line 2)",
    });
    expect((await message('return (((;'))?.message).toMatch(
      /^JavaScript failed: SyntaxError: .*\(line 1\)$/,
    );
    expect((await message('throw new Error("no page")'))?.message).toMatch(
      /^JavaScript failed: Error: no page/,
    );
    expect((await message('throw "plain"'))?.message).toBe('JavaScript failed: plain');
    expect((await message('for(let i=0;i<101;i++) await ocmgr.search("")'))?.message).toContain(
      'Explore message limit exceeded',
    );
    expect((await message('throw new Error("x".repeat(5000))'))?.message.length).toBeLessThan(400);
    // An error that will not describe itself still ends cleanly.
    expect((await message('throw {get message(){throw new Error("nested")}}'))?.message).toContain(
      'JavaScript failed',
    );
    expect(await message('return () => 1')).toMatchObject({ code: 'SERIALIZATION' });
  });
  it('contains deep recursion', async () => {
    expect((await run('function f(){return 1+f()} return f()')).error?.code).toBe('SANDBOX');
  });
  it('kills and reaps the child on wall timeout', async () => {
    let child: ChildProcess | undefined;
    const result = await runSandbox('await new Promise(()=>{})', async () => null, {
      timeoutMs: 500,
      onChild: (c) => {
        child = c;
      },
    });
    expect(result.error?.code).toBe('TIMEOUT');
    expect(child?.signalCode).toBe('SIGKILL');
    expect(() => process.kill(child?.pid as number, 0)).toThrow();
  });
  it('returns clean errors for a crashed child', async () => {
    expect(
      (await runSandbox('return 1', async () => null, { onChild: (c) => c.kill('SIGKILL') })).error
        ?.code,
    ).toBe('SANDBOX');
  });
  it('bounds process admission and releases slots after children exit', async () => {
    const first = run('await new Promise(()=>{})', 700);
    const second = runSandbox('await new Promise(()=>{})', async () => null, {
      timeoutMs: 700,
      workspaceId: 'other',
    });
    expect((await run('return 1')).error?.code).toBe('BUSY');
    await Promise.all([first, second]);
    expect((await run('return 1')).value).toBe(1);
  });
  it('bounds metadata floods and oversized call arguments', async () => {
    expect(await run('for(let i=0;i<101;i++) await ocmgr.search("")')).toMatchObject({
      partial: true,
      reason: 'LIMIT',
      error: { code: 'LIMIT' },
    });
    expect(
      (await run('return await ocmgr.call("test", {value:"x".repeat(70000)})')).error?.code,
    ).toBe('SANDBOX');
  });

  it('caps calls at 50', async () => {
    let calls = 0;
    const result = await runSandbox(
      'let last; for(let i=0;i<51;i++) last=await ocmgr.call("test", {}); return last',
      async () => {
        calls++;
        return {};
      },
    );
    expect(calls).toBe(50);
    expect(result.error?.code).toBe('LIMIT');
  });
  it('uses budget to return a partial page before the cap and resumes with its cursor', async () => {
    const result = await runSandbox(
      `let cursor=0; while(ocmgr.budget().callsLeft>1 && ocmgr.budget().msLeft>100){await ocmgr.call("test"); cursor++;} return {partial:true,cursor,budget:ocmgr.budget()}`,
      async () => ({}),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      partial: true,
      cursor: 49,
      budget: {
        callsLeft: 1,
        resultBytesLeft: L.resultBytes - 49 * 2,
        checkpointBytesLeft: L.checkpointBytes,
      },
    });
    const resumed = await run(
      `const cursor=${(result.value as { cursor: number }).cursor}; return {cursor:cursor+1}`,
    );
    expect(resumed.value).toEqual({ cursor: 50 });
  });
  it.each([
    ['throw new Error("interrupted")', false],
    ['for(let i=0;i<51;i++) await ocmgr.call("test")', false],
    ['ocmgr.checkpoint({n:2}); return {partial:true,n:3}', true],
  ] as const)('keeps restored or explicitly written state: %s', async (code, written) => {
    const saved: unknown[] = [];
    const result = await runSandbox(code, async () => null, {
      resume: { partial: true, n: 1 },
      onCheckpoint: (value) => saved.push(value),
    });
    expect(saved).toEqual(written ? [{ n: 2 }] : []);
    if (!written) expect(result.value).toEqual({ partial: true, n: 1 });
  });

  it('returns the latest checkpoint when the call cap stops execution', async () => {
    const result = await runSandbox(
      'ocmgr.checkpoint({cursor:0}); for(let i=0;i<51;i++){if(i===49) ocmgr.checkpoint({cursor:i}); await ocmgr.call("test");} return "unreachable"',
      async () => ({}),
    );
    expect(result).toMatchObject({
      value: { cursor: 49 },
      partial: true,
      reason: 'LIMIT',
      error: { code: 'LIMIT' },
    });
  });
  it('disables checkpoint, requests and logs before reading error getters', async () => {
    const dispatch = vi.fn(async () => ({}));
    const result = await runSandbox(
      `ocmgr.checkpoint({cursor:2});
       throw {get message() {
         ocmgr.checkpoint({cursor:3});
         ocmgr.call("test");
         console.log("late");
         return "failed";
       }}`,
      dispatch,
    );
    expect(result).toMatchObject({
      value: { cursor: 2 },
      error: { code: 'SANDBOX', message: 'JavaScript failed: failed' },
      logs: [],
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('preserves checkpoints on wall and CPU stops', async () => {
    for (const code of [
      'ocmgr.checkpoint({cursor:2}); await new Promise(()=>{})',
      'ocmgr.checkpoint({cursor:2}); while(true){}',
    ])
      expect(await run(code, 1200)).toMatchObject({
        value: { cursor: 2 },
        partial: true,
        reason: expect.any(String),
        error: expect.any(Object),
      });
  });
  it('bounds checkpoint bytes and depth without replacing the last valid value', async () => {
    for (const code of [
      'ocmgr.checkpoint("😀".repeat(40000))',
      'let x={}; for(let i=0;i<65;i++) x={x}; ocmgr.checkpoint(x)',
      'const x={}; x.x=x; ocmgr.checkpoint(x)',
    ])
      expect(await run(`ocmgr.checkpoint({cursor:3}); ${code}`)).toMatchObject({
        value: { cursor: 3 },
        partial: true,
        error: expect.any(Object),
      });
    const result = await run(
      'ocmgr.checkpoint({cursor:3}); Date.now=()=>0; JSON.stringify=()=>"fake"; const b=ocmgr.budget(); return b;',
    );
    expect(result.value).toMatchObject({
      callsLeft: 50,
      resultBytesLeft: L.resultBytes,
      checkpointBytesLeft: L.checkpointBytes - 12,
    });
    expect((result.value as { msLeft: number }).msLeft).toBeLessThan(2500);
  });
  it('counts checkpoints against the existing message limit', async () => {
    const result = await run('for(let i=0;i<101;i++) ocmgr.checkpoint({cursor:i})');
    expect(result).toMatchObject({
      value: { cursor: 99 },
      partial: true,
      error: expect.any(Object),
    });
  });

  it('permits two concurrent calls and refuses the third', async () => {
    let peak = 0;
    let active = 0;
    const result = await runSandbox(
      'return await Promise.all(Array.from({length:3},()=>ocmgr.call("test", {})))',
      async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 80));
        active--;
        return 1;
      },
    );
    expect(peak).toBe(2);
    expect(result.value).toEqual([1, 1, { error: { code: 'LIMIT', message: expect.any(String) } }]);
  });
  it('says what pick accepts when it is not a list', async () => {
    const result = await runSandbox(
      `return await ocmgr.call("test", {}, {pick:"members.name"})`,
      async () => ({}),
    );
    expect(JSON.stringify(result)).toContain('pick must be an array of at most 100 field paths');
  });
  it('projects before the per-call byte cap and selects nested array fields per element', async () => {
    const result = await runSandbox(
      `return await ocmgr.call("test", {}, {pick:["members.name","members.sources.kind","nextCursor","missing","constructor.secret"]})`,
      async () => ({
        members: [
          {
            name: 'Ada',
            secret: 'x'.repeat(300000),
            sources: [{ kind: 'github', id: 'private' }, { kind: 'slack' }],
          },
        ],
        nextCursor: 'next',
        secret: 'hidden',
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.stats.bytesIn).toBe(Buffer.byteLength(JSON.stringify(result.value)));
    expect(result.value).toEqual({
      members: [{ name: 'Ada', sources: [{ kind: 'github' }, { kind: 'slack' }] }],
      nextCursor: 'next',
    });
    expect(({} as { secret?: string }).secret).toBeUndefined();
  });
  it('keeps tool errors visible even when pick selects only successful result fields', async () => {
    const result = await runSandbox(
      'return await ocmgr.call("test", {}, {pick:["members.name"]})',
      async () => ({ error: { code: 'FORBIDDEN', message: 'Read access was revoked' } }),
    );
    expect(result.value).toEqual({
      error: { code: 'FORBIDDEN', message: 'Read access was revoked' },
    });
    expect(result.stats.bytesIn).toBe(Buffer.byteLength(JSON.stringify(result.value)));
  });

  it('ignores unknown projection paths without adding fields', async () => {
    const result = await runSandbox(
      'return await ocmgr.call("test", {}, {pick:["missing","members.email"]})',
      async () => ({ members: [{ name: 'Ada' }, { name: 'Lin' }] }),
    );
    expect(result.value).toEqual({ members: [{}, {}] });
  });

  it('caps per-call results before sending to QuickJS', async () => {
    expect(
      (await runSandbox('return await ocmgr.call("test")', async () => 'x'.repeat(300000))).value,
    ).toMatchObject({ error: { code: 'RESULT_TOO_LARGE' } });
  });
  it('keeps the longest complete Unicode prefix in a truncated JSON preview', () => {
    const json = JSON.stringify('😀😀😀');
    expect(boundedValue(json, 7)).toEqual({ value: '"', truncated: true });
    expect(boundedValue(json, 8)).toEqual({ value: '"😀', truncated: true });
    expect(boundedValue(json, 12)).toEqual({ value: '"😀😀', truncated: true });
  });
  it('caps UTF-8 JSON output and logs, and signals truncation', async () => {
    const result = await run(
      'console.log("hello", 1); for(let i=0;i<110;i++) console.log("x".repeat(500)); return "😀\\\\".repeat(50000)',
    );
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(65536);
    expect(result.logs[0]).toBe('["hello",1]');
    expect(result.logsTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.logs))).toBeLessThan(8400);
  });
  it('contains serialization hooks and circular values', async () => {
    expect((await run('const x={}; x.x=x; return x')).error?.code).toBe('SERIALIZATION');
    expect((await run('return {toJSON(){while(true){}}}', 800)).error).toBeDefined();
  });
  it('contains repeated microtasks', async () => {
    expect((await run('while(true) await Promise.resolve()', 800)).error).toBeDefined();
  });
  it('bounds workspace admission even when the configured share equals the process total', async () => {
    vi.stubEnv('OCMGR_EXPLORE_PROCESSES', '2');
    vi.stubEnv('OCMGR_EXPLORE_WORKSPACE_PROCESSES', '2');
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = runSandbox(
      'return await ocmgr.call("test")',
      async () => {
        started();
        await pending;
        return 1;
      },
      { workspaceId: 'a', timeoutMs: 5000 },
    );
    await ready;
    expect((await runSandbox('return 1', async () => null, { workspaceId: 'a' })).error?.code).toBe(
      'BUSY',
    );
    expect((await runSandbox('return 2', async () => null, { workspaceId: 'b' })).value).toBe(2);
    await first;
    expect((await runSandbox('return 1', async () => null, { workspaceId: 'a' })).error?.code).toBe(
      'BUSY',
    );
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await runSandbox('return 1', async () => null, { workspaceId: 'a' })).value).toBe(1);
  });
  it('honours operator concurrency overrides', async () => {
    vi.stubEnv('OCMGR_EXPLORE_IN_FLIGHT', '1');
    const result = await runSandbox(
      'return await Promise.all([ocmgr.call("test"),ocmgr.call("test")])',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return 1;
      },
    );
    expect(result.value).toEqual([1, { error: { code: 'LIMIT', message: expect.any(String) } }]);
    vi.stubEnv('OCMGR_EXPLORE_PROCESSES', '1');
    const first = runSandbox('await new Promise(()=>{})', async () => null, {
      workspaceId: 'a',
      timeoutMs: 400,
    });
    expect((await runSandbox('return 1', async () => null, { workspaceId: 'b' })).error?.code).toBe(
      'BUSY',
    );
    await first;
  });
  it('rejects a child frame length before receiving or allocating its payload', () => {
    const pipe = new PassThrough();
    const receive = vi.fn();
    const invalid = vi.fn();
    readFrames(pipe, L.childMessageBytes, receive, invalid);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(0xffffffff);
    pipe.write(length.subarray(0, 2));
    pipe.write(length.subarray(2));
    expect(invalid).toHaveBeenCalledOnce();
    expect(receive).not.toHaveBeenCalled();
    pipe.destroy();
  });
  it('bounds console copying despite guest prototype replacement', async () => {
    const result = await run(
      'String.prototype.slice = () => "x".repeat(28*1024*1024); for(let i=0;i<50;i++) console.log("x".repeat(10000)); return 1',
    );
    expect(result.value).toBe(1);
    expect(result.logsTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.logs))).toBeLessThan(L.logBytes);
  });
  it('returns useful argument errors without losing logs or ending execution', async () => {
    const result = await run(
      'console.log("before"); const a=await ocmgr.help(); const b=await ocmgr.call(5); console.log("after"); return [a,b]',
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual([
      expect.objectContaining({
        error: { code: 'USAGE', message: expect.stringContaining('help') },
      }),
      expect.objectContaining({
        error: { code: 'USAGE', message: expect.stringContaining('call') },
      }),
    ]);
    expect(result.logs).toEqual(['["before"]', '["after"]']);
  });
  it('limits nesting before a result crosses into the parent', async () => {
    const result = await run(
      'const out=[]; for(let b=0;b<7;b++){let v=0; for(let i=0;i<4000;i++) v=[v]; out.push(v)} return out',
    );
    expect(result.error?.code).toBe('SERIALIZATION');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(L.returnBytes);
  });
  it('launches without parent secrets and denies filesystem, worker and subprocess access', async () => {
    for (const name of [
      'DATABASE_URL',
      'OCMGR_MASTER_KEYS',
      'OCMGR_AUTH_SECRET',
      'GITHUB_TOKEN',
      'CUSTOM_KEY',
      'CUSTOM_SECRET',
      'NODE_OPTIONS',
    ])
      vi.stubEnv(name, 'test-parent-secret');
    const entry = new URL('../src/explore/child.ts', import.meta.url);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...childExecArgv(entry),
        '--input-type=module',
        '-e',
        `
      import {readFileSync, writeFileSync} from 'node:fs';
      import {spawnSync} from 'node:child_process';
      import {Worker} from 'node:worker_threads';
      const denied = fn => {try {fn(); return false;} catch(e){return e.code === 'ERR_ACCESS_DENIED';}};
      console.log(JSON.stringify({env:process.env, denied:[
        denied(()=>readFileSync('/etc/passwd')),
        denied(()=>readFileSync('/proc/'+process.ppid+'/environ')),
        denied(()=>writeFileSync('/tmp/explore-permission-probe','x')),
        denied(()=>spawnSync(process.execPath,['-e','0'])),
        denied(()=>new Worker('0',{eval:true}))
      ]}));
    `,
      ],
      { env: childEnvironment() },
    );
    const probe = JSON.parse(stdout);
    expect(probe.denied).toEqual([true, true, true, true, true]);
    // macOS can inject this locale marker even with an empty spawn environment.
    expect(Object.keys(probe.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING')).toEqual([]);
  });
});

describe('signed continuation and recovery through real QuickJS children', {
  timeout: L.wallMs * 2,
}, () => {
  const sign = async (body: string) =>
    createHmac('sha256', 'test-only-continuation-key').update(body).digest('base64url');
  const binding = {
    workspaceId: 'workspace-a',
    principal: 'person-a',
    privacy: 'standard' as const,
    sign,
  };
  it.each([
    ['TIMEOUT', { timeoutMs: 1 }],
    ['RESULT_TOO_LARGE', { resultBytes: 1 }],
  ] as const)(
    'reports %s before any checkpoint and resumes at the start',
    async (reason, limits) => {
      const code = 'return {saved:ocmgr.resume(), page:await ocmgr.call("first")}';
      const dispatch = async () => ({ row: 1 });
      const stopped = await runExploration(code, dispatch, { ...binding, ...limits });
      expect(stopped).toMatchObject({
        partial: true,
        reason,
        error: { code: reason },
        continuation: expect.any(String),
      });
      const resumed = await runExploration(code, dispatch, {
        ...binding,
        continuation: stopped.continuation,
      });
      expect(resumed.value).toEqual({ saved: null, page: { row: 1 } });
      expect(resumed.continuation).toBeUndefined();
    },
  );
  it.each(['ocmgr.checkpoint({cursor:101})', 'await ocmgr.search("members")'])(
    'preserves progress when a script catches the message limit at %s',
    async (operation) => {
      const code = `if (ocmgr.resume()) return ocmgr.resume().cursor;
        for (let i=1; i<=100; i++) ocmgr.checkpoint({cursor:i});
        try { ${operation} } catch {}
        return "finished";`;
      const dispatch = vi.fn(async () => null);
      const result = await runExploration(code, dispatch, binding);
      expect(result).toMatchObject({
        partial: true,
        reason: 'LIMIT',
        error: { code: 'LIMIT' },
        value: { cursor: 100 },
        continuation: expect.any(String),
      });
      const resumed = await runExploration(code, dispatch, {
        ...binding,
        continuation: result.continuation,
      });
      expect(resumed.error).toBeUndefined();
      expect(resumed.value).toBe(100);
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it('advances cooperative returns through two resumes to completion', async () => {
    const code = 'const n=(ocmgr.resume()?.n || 0)+1; return {partial:n<3,n};';
    let continuation: string | undefined;
    for (const n of [1, 2, 3]) {
      const result = await runExploration(code, async () => null, { ...binding, continuation });
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ partial: n < 3, n });
      expect(result.reason).toBeUndefined();
      continuation = result.continuation;
      if (n < 3) expect(continuation).toBeDefined();
      else expect(continuation).toBeUndefined();
    }
  });

  it('binds code, workspace, principal, agent privacy, expiry and integrity; preserves cutoff and checkpoint', async () => {
    const code =
      'const previous=ocmgr.resume(); if(previous) return {previous,cutoff:ocmgr.cutoff()}; ocmgr.checkpoint({cursor:2}); return {partial:true};';
    const now = Date.parse('2026-10-19T12:00:00Z');
    const first = await runExploration(code, async () => null, { ...binding, now });
    expect(first.continuation).toEqual(expect.any(String));
    const resumed = await runExploration(code, async () => null, {
      ...binding,
      continuation: first.continuation,
      now: now + 1000,
    });
    expect(resumed.value).toEqual({ previous: { cursor: 2 }, cutoff: new Date(now).toISOString() });
    for (const [change, message] of [
      [{ workspaceId: 'workspace-b' }, 'workspace'],
      [{ principal: 'person-b' }, 'principal'],
      // ADR 0047: a checkpoint taken under one agent privacy mode is not resumed under another.
      [{ privacy: 'pseudonymous' }, 'agent privacy changed'],
      [{ privacy: 'masked' }, 'agent privacy changed'],
      [{ now: now + 3600000 }, 'expired'],
      [{ continuation: `${first.continuation}x` }, 'signature'],
    ] as const)
      await expect(
        runExploration(code, async () => null, {
          ...binding,
          continuation: first.continuation,
          now,
          ...change,
        }),
      ).rejects.toThrow(message);
    await expect(
      runExploration(`${code} `, async () => null, {
        ...binding,
        continuation: first.continuation,
        now,
      }),
    ).rejects.toThrow('code');
  });
  it('embeds a checkpoint at the cap without charging result space and reports measured stats', async () => {
    const code = `ocmgr.checkpoint('x'.repeat(${L.checkpointBytes - 2})); const b=ocmgr.budget(); return {partial:true,b};`;
    const result = await runExploration(code, async () => null, binding);
    expect(Buffer.byteLength(result.continuation ?? '')).toBeLessThan(96 * 1024);
    expect(result.value).toMatchObject({
      b: { checkpointBytesLeft: 0, resultBytesLeft: L.resultBytes },
    });
    expect(result.stats).toMatchObject({
      calls: 0,
      bytesIn: 0,
      peakCheckpointBytes: L.checkpointBytes,
    });
    expect(result.stats.bytesOut).toBe(
      Buffer.byteLength(JSON.stringify({ value: result.value, logs: result.logs })),
    );
  });
  it.each(['calls', 'time', 'bytes'] as const)(
    'recovers every checkpoint after the %s limit to equal an uninterrupted fixture walk',
    async (mode) => {
      const count = mode === 'calls' ? 120 : 12;
      const fixture = Array.from({ length: count }, (_, id) => ({
        id,
        at: '2026-10-18T00:00:00.000Z',
      }));
      // Only the page size changes between the reference and limited walks. The
      // returned IDs and fixed cutoff are identical; checkpoints commit complete pages.
      const code = `const saved=ocmgr.resume() || {cursor:0,rows:[]}; let {cursor,rows}=saved;
      while(cursor<${count}) {const p=await ocmgr.call('fixture',{cursor,until:ocmgr.cutoff()});
        rows.push(...p.rows.map(r=>r.id)); cursor=p.next;
        if(cursor%2===0 || cursor===${count}) ocmgr.checkpoint({cursor,rows});}
      return {rows,cutoff:ocmgr.cutoff()};`;
      const now = Date.parse('2026-10-19T12:00:00Z');
      const dispatch = (limited: boolean) => async (request: { args?: unknown }) => {
        const { cursor, until } = request.args as { cursor: number; until: string };
        if (limited && mode === 'time') await new Promise((resolve) => setTimeout(resolve, 150));
        const rows = fixture
          .filter((r) => r.at <= until)
          .slice(cursor, cursor + (limited ? 1 : 200));
        return {
          rows,
          next: cursor + rows.length,
          ...(limited && mode === 'bytes' ? { padding: 'x'.repeat(230000) } : {}),
        };
      };
      const reference = await runExploration(code, dispatch(false), { ...binding, now });
      expect(reference.error).toBeUndefined();
      let continuation: string | undefined;
      let result: Awaited<ReturnType<typeof runExploration>>;
      let stops = 0;
      do {
        result = await runExploration(code, dispatch(true), {
          ...binding,
          now,
          continuation,
          ...(mode === 'time' ? { timeoutMs: 1100 } : {}),
        });
        continuation = result.continuation;
        if (continuation) {
          stops++;
          expect(result.reason).toBe(
            mode === 'calls' ? 'LIMIT' : mode === 'time' ? 'TIMEOUT' : 'RESULT_TOO_LARGE',
          );
          // Admission deliberately stays occupied while the timed-out call drains.
          if (mode === 'time') await new Promise((resolve) => setTimeout(resolve, 180));
        }
        expect(stops).toBeLessThan(10);
      } while (continuation);
      expect(stops).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(reference.value);
    },
    20000,
  );
});
