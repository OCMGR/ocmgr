import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerServe, registerWorker } from '../src/commands/serve.js';

const mocks = vi.hoisted(() => ({
  serverClose: vi.fn(),
  sweeperStop: vi.fn(),
  relabelClose: vi.fn(),
  workerStop: vi.fn(),
  authClose: vi.fn(),
  handlesClose: vi.fn(),
  handlesOpen: vi.fn(),
  authOpen: vi.fn(),
  billingOpen: vi.fn(),
  workerBuild: vi.fn(),
  relabelOpen: vi.fn(),
  serverStart: vi.fn(),
  sweeperStart: vi.fn(),
  workerStart: vi.fn(),
  appCreate: vi.fn(),
  inventorySync: vi.fn(),
  credentialEnvCheck: vi.fn(),
  credentialEnvClose: vi.fn(),
  failure: new Error('startup failed'),
  credentialEnv: { DISCOURSE_API_KEY: 'checked-key' },
}));
vi.mock('@ocmgr/engine', () => ({
  cellAppProblem: () => undefined,
  configureEgress: vi.fn(),
  defaultExportDir: () => '/tmp/exports',
  startExportSweeper: mocks.sweeperStart,
}));
vi.mock('@ocmgr/events', () => ({ redactDeliveryFields: (fields: unknown) => fields }));
vi.mock('@ocmgr/jobs', () => ({ queueSnapshot: vi.fn() }));
vi.mock('@ocmgr/api', () => ({
  noindexFromEnv: () => true,
  parseTrustProxy: () => ({ kind: 'none' }),
  describeTrustPolicy: () => 'none',
  TrustProxyError: class extends Error {},
  TRUST_PROXY_ENV: 'OCMGR_TRUST_PROXY',
  startServer: mocks.serverStart,
  createApp: mocks.appCreate,
}));
vi.mock('../src/context.js', () => ({
  databaseUrl: () => 'postgres://localhost/test',
  openHandles: mocks.handlesOpen,
}));
vi.mock('../src/doctor/env.js', () => ({
  ExportTtlHours: { parse: () => 24 },
  DrainSeconds: { parse: (value: string | undefined) => Number(value ?? 12) },
  resolveEgressConfig: () => ({ policy: 'deny', admit: {}, hosts: {} }),
}));
vi.mock('../src/billing.js', () => ({ openBilling: mocks.billingOpen }));
vi.mock('../src/events.js', () => ({ eventsClientFromEnv: () => null }));
vi.mock('../src/pieces.js', () => ({ syncPieceInventory: mocks.inventorySync }));
vi.mock('../src/errors.js', () => ({
  CliError: class extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('../src/system/auth.js', () => ({ openServerAuth: mocks.authOpen }));
vi.mock('../src/system/workspace.js', () => ({
  openCheckedServedCredentialEnv: mocks.credentialEnvCheck,
  servedWorkspaceCreator: () => vi.fn(),
}));
vi.mock('../src/worker.js', () => ({
  buildWorker: mocks.workerBuild,
  createRelabelRouter: mocks.relabelOpen,
}));
vi.mock('../src/commands/shared.js', () => ({
  withOutput:
    (action: (out: unknown, opts: unknown) => Promise<void>) =>
    async (...args: unknown[]) =>
      action({ note: vi.fn(), result: vi.fn() }, (args.at(-1) as Command).optsWithGlobals()),
}));
const closers = [
  'sweeperStop',
  'serverClose',
  'relabelClose',
  'workerStop',
  'authClose',
  'handlesClose',
] as const;
beforeEach(() => {
  vi.stubEnv('OCMGR_PUBLIC_URL', undefined);
  vi.stubEnv('OCMGR_DRAIN_SECONDS', '0');
  vi.resetAllMocks();
  mocks.handlesOpen.mockReturnValue({ db: {}, pool: {}, close: mocks.handlesClose });
  mocks.authOpen.mockReturnValue({ auth: { methods: {}, mailer: {} }, close: mocks.authClose });
  mocks.billingOpen.mockResolvedValue(null);
  mocks.credentialEnvCheck.mockResolvedValue({
    credentialEnv: mocks.credentialEnv,
    close: mocks.credentialEnvClose,
  });
  mocks.workerBuild.mockReturnValue({
    worker: { start: mocks.workerStart, stop: mocks.workerStop },
  });
  mocks.relabelOpen.mockReturnValue({ close: mocks.relabelClose });
  mocks.serverStart.mockResolvedValue({ url: 'http://localhost:3000', close: mocks.serverClose });
  mocks.sweeperStart.mockReturnValue(mocks.sweeperStop);
});
afterEach(() => vi.unstubAllEnvs());
async function run(dry = false, args: string[] = [], prefix: string[] = []) {
  const program = new Command().option('--dry-run').option('--json');
  registerServe(program);
  await program.parseAsync(
    [...prefix, 'serve', '--embedded-worker', '--no-web', ...(dry ? ['--dry-run'] : []), ...args],
    { from: 'user' },
  );
}
it.each([{ prefix: [] }, { prefix: ['--json'] }])(
  'uses the public URL environment default with prefix $prefix',
  async ({ prefix }) => {
    vi.stubEnv('OCMGR_PUBLIC_URL', 'https://community.example');
    mocks.authOpen.mockReturnValue(null);
    mocks.workerStart.mockRejectedValue(mocks.failure);
    await expect(run(false, [], prefix)).rejects.toBe(mocks.failure);
    for (const startup of [mocks.serverStart, mocks.workerBuild, mocks.relabelOpen])
      expect(startup).toHaveBeenCalledWith(
        expect.objectContaining({ publicUrl: 'https://community.example' }),
      );
  },
);
it('applies the configured indexing policy during both startup and dry run', async () => {
  await run(true);
  expect(mocks.appCreate).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  expect(mocks.serverStart).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
});
it('uses an explicit public URL before the environment default', async () => {
  vi.stubEnv('OCMGR_PUBLIC_URL', 'https://environment.example');
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run(false, ['--public-url=https://explicit.example'], ['--json'])).rejects.toBe(
    mocks.failure,
  );
  expect(mocks.serverStart).toHaveBeenCalledWith(
    expect.objectContaining({ publicUrl: 'https://explicit.example' }),
  );
});
it('preserves the server default when the public URL environment is empty', async () => {
  vi.stubEnv('OCMGR_PUBLIC_URL', '');
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  expect(mocks.serverStart.mock.calls[0]?.[0]).not.toHaveProperty('publicUrl');
});
it('uses the public URL environment default when validating startup', async () => {
  vi.stubEnv('OCMGR_PUBLIC_URL', 'https://community.example');
  mocks.authOpen.mockReturnValue(null);
  await run(true, [], ['--json']);
  expect(mocks.appCreate).toHaveBeenCalledWith(
    expect.objectContaining({ publicUrl: 'https://community.example' }),
  );
});
it.each([
  ['--rate-limit', false],
  ['--rate-limit', true],
  ['--rate-interval', false],
  ['--rate-interval', true],
] as const)('rejects %s zero before startup with dry-run=%s', async (flag, dry) => {
  // An incorrect startup must fail promptly rather than wait for a signal.
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run(dry, [flag, '0'])).rejects.toMatchObject({
    code: 'USAGE',
    message: expect.stringContaining(flag),
  });
  expect(mocks.handlesOpen).not.toHaveBeenCalled();
  expect(mocks.authOpen).not.toHaveBeenCalled();
  expect(mocks.serverStart).not.toHaveBeenCalled();
});
it.each(
  ['65536', '100000', '-1', '1.5', 'not-a-port'].flatMap((port) =>
    [false, true].map((dry) => ({ port, dry })),
  ),
)('rejects invalid port $port before startup with dry-run=$dry', async ({ port, dry }) => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run(dry, ['--port', port])).rejects.toMatchObject({
    code: 'USAGE',
    message: expect.stringContaining('--port'),
  });
  expect(mocks.handlesOpen.mock.calls.length).toBe(0);
  expect(mocks.authOpen).not.toHaveBeenCalled();
  expect(mocks.serverStart).not.toHaveBeenCalled();
});
it.each([false, true])(
  'refuses a public address it cannot use before startup with dry-run=%s',
  async (dry) => {
    await expect(run(dry, ['--public-url', 'community'])).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('OCMGR_PUBLIC_URL is not a URL'),
    });
    expect(mocks.handlesOpen).not.toHaveBeenCalled();
  },
);
it('blames --host, not the database, for a name that is not an address', async () => {
  mocks.serverStart.mockRejectedValue(
    Object.assign(new Error('getaddrinfo ENOTFOUND 999.1.1.1'), {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
      hostname: '999.1.1.1',
    }),
  );
  await expect(run(false, ['--host', '999.1.1.1'])).rejects.toMatchObject({
    code: 'USAGE',
    message: expect.stringContaining('--host "999.1.1.1"'),
  });
});
it('accepts the highest valid port', async () => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run(false, ['--port', '65535'])).rejects.toBe(mocks.failure);
  expect(mocks.serverStart).toHaveBeenCalledWith(expect.objectContaining({ port: 65535 }));
});
it('accepts positive rate settings and an ephemeral port', async () => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(
    run(false, ['--rate-limit', '1', '--rate-interval', '2', '--port', '0']),
  ).rejects.toBe(mocks.failure);
  expect(mocks.serverStart).toHaveBeenCalledWith(
    expect.objectContaining({ port: 0, rateLimit: { limit: 1, intervalSeconds: 2 } }),
  );
});
it('accepts positive rate settings in dry-run mode', async () => {
  await run(true, ['--rate-limit', '1', '--rate-interval', '2', '--port', '0']);
  expect(mocks.appCreate).toHaveBeenCalledWith(
    expect.objectContaining({ rateLimit: { limit: 1, intervalSeconds: 2 } }),
  );
  expect(mocks.serverStart).not.toHaveBeenCalled();
});
it.each([
  ['authOpen', ['handlesClose']],
  ['billingOpen', ['authClose', 'handlesClose']],
  ['workerBuild', ['authClose', 'handlesClose']],
  ['relabelOpen', ['workerStop', 'authClose', 'handlesClose']],
  ['serverStart', ['relabelClose', 'workerStop', 'authClose', 'handlesClose']],
  ['sweeperStart', ['serverClose', 'relabelClose', 'workerStop', 'authClose', 'handlesClose']],
  ['workerStart', [...closers]],
] as const)('unwinds acquired resources when %s fails', async (stage, expected) => {
  mocks[stage].mockImplementation(() => {
    throw mocks.failure;
  });
  await expect(run()).rejects.toBe(mocks.failure);
  for (const name of closers)
    expect(mocks[name]).toHaveBeenCalledTimes(
      (expected as readonly string[]).includes(name) ? 1 : 0,
    );
  const order = expected.map((name) => mocks[name].mock.invocationCallOrder[0]);
  expect(order).toEqual([...order].sort((a, b) => (a ?? 0) - (b ?? 0)));
});
it('preserves the startup error and continues through synchronous and asynchronous close failures', async () => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  mocks.sweeperStop.mockImplementation(() => {
    throw new Error('sweeper close');
  });
  mocks.serverClose.mockRejectedValue(new Error('listener close'));
  mocks.authClose.mockRejectedValue(new Error('auth close'));
  await expect(run()).rejects.toBe(mocks.failure);
  for (const name of closers) expect(mocks[name]).toHaveBeenCalledOnce();
});
it.each(['appCreate', 'billingOpen'] as const)('unwinds dry-run %s failures', async (stage) => {
  mocks[stage].mockImplementation(() => {
    throw mocks.failure;
  });
  await expect(run(true)).rejects.toBe(mocks.failure);
  expect(mocks.authClose).toHaveBeenCalledOnce();
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
  expect(mocks.serverStart).not.toHaveBeenCalled();
});
it('closes a successful dry run even when auth close fails', async () => {
  mocks.authClose.mockRejectedValue(mocks.failure);
  await expect(run(true)).rejects.toBe(mocks.failure);
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
});
it('passes hosted billing into the embedded worker catalogue', async () => {
  const billing = { config: {}, client: {}, usageClient: {}, writer: {} };
  mocks.billingOpen.mockResolvedValue(billing);
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  expect(mocks.workerBuild).toHaveBeenCalledWith(expect.objectContaining({ billing }));
});
it('passes one checked credential environment to every served runtime', async () => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  expect(mocks.credentialEnvCheck).toHaveBeenCalledWith({}, {}, process.env);
  expect(mocks.workerBuild).toHaveBeenCalledWith(
    expect.objectContaining({ credentialEnv: mocks.credentialEnv }),
  );
  expect(mocks.serverStart).toHaveBeenCalledWith(
    expect.objectContaining({ credentialEnv: mocks.credentialEnv }),
  );
  expect(mocks.credentialEnvClose).toHaveBeenCalledOnce();
});
it('stops served startup when the credential environment check fails', async () => {
  mocks.credentialEnvCheck.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  expect(mocks.authOpen).not.toHaveBeenCalled();
  expect(mocks.workerBuild).not.toHaveBeenCalled();
  expect(mocks.serverStart).not.toHaveBeenCalled();
  expect(mocks.credentialEnvClose).not.toHaveBeenCalled();
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
});

async function runWorker(dry = false) {
  const program = new Command().option('--dry-run');
  registerWorker(program);
  await program.parseAsync(['worker', ...(dry ? ['--dry-run'] : [])], { from: 'user' });
}
it.each(['billingOpen', 'workerBuild', 'inventorySync', 'workerStart'] as const)(
  'releases the standalone worker pool when %s fails',
  async (stage) => {
    mocks[stage].mockImplementation(() => {
      throw mocks.failure;
    });
    await expect(runWorker()).rejects.toBe(mocks.failure);
    expect(mocks.handlesClose).toHaveBeenCalledOnce();
    expect(mocks.workerStop).toHaveBeenCalledTimes(
      stage === 'billingOpen' || stage === 'workerBuild' ? 0 : 1,
    );
  },
);
it('stops standalone worker startup when the credential environment check fails', async () => {
  mocks.credentialEnvCheck.mockRejectedValue(mocks.failure);
  await expect(runWorker()).rejects.toBe(mocks.failure);
  expect(mocks.billingOpen).not.toHaveBeenCalled();
  expect(mocks.workerBuild).not.toHaveBeenCalled();
  expect(mocks.credentialEnvClose).not.toHaveBeenCalled();
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
});
it('preserves a worker startup failure when stopping also fails', async () => {
  mocks.workerStart.mockRejectedValue(mocks.failure);
  mocks.workerStop.mockRejectedValue(new Error('stop failed'));
  await expect(runWorker()).rejects.toBe(mocks.failure);
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
});
it('releases the standalone pool and signal listeners when shutdown fails', async () => {
  const interrupt = process.listenerCount('SIGINT');
  const terminate = process.listenerCount('SIGTERM');
  mocks.workerStop.mockRejectedValue(mocks.failure);
  const running = runWorker();
  const outcome = expect(running).rejects.toBe(mocks.failure);
  await vi.waitFor(() => expect(process.listenerCount('SIGTERM')).toBe(terminate + 1));
  process.emit('SIGTERM');
  await outcome;
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
  expect(process.listenerCount('SIGINT')).toBe(interrupt);
  expect(process.listenerCount('SIGTERM')).toBe(terminate);
});
it('releases the standalone dry run resources without starting a worker', async () => {
  await runWorker(true);
  expect(mocks.workerStart).not.toHaveBeenCalled();
  expect(mocks.workerStop).toHaveBeenCalledOnce();
  expect(mocks.handlesClose).toHaveBeenCalledOnce();
});
it('signals running handlers on SIGTERM, before draining HTTP and well before stopping the worker', async () => {
  const order: string[] = [];
  const beginStop = vi.fn(() => {
    expect(mocks.serverStart.mock.calls[0]?.[0].isDraining()).toBe(true);
    order.push('beginStop');
  });
  let drained: () => void = () => {};
  mocks.workerBuild.mockReturnValue({
    worker: { start: mocks.workerStart, beginStop, stop: mocks.workerStop },
  });
  mocks.serverClose.mockImplementation(() => {
    order.push('serverClose');
    return new Promise<void>((resolve) => {
      drained = resolve;
    });
  });
  mocks.workerStop.mockImplementation(async () => order.push('workerStop'));
  const before = process.listenerCount('SIGTERM');
  const serving = run();
  await vi.waitFor(() => expect(process.listenerCount('SIGTERM')).toBe(before + 1));
  expect(beginStop).not.toHaveBeenCalled();
  expect(mocks.serverStart.mock.calls[0]?.[0].isDraining()).toBe(false);
  process.emit('SIGTERM');
  // A slow request holds the drain open, and running piece calls have already heard.
  await vi.waitFor(() => expect(mocks.serverClose).toHaveBeenCalled());
  expect(order).toEqual(['beginStop', 'serverClose']);
  drained();
  await serving;
  expect(order).toEqual(['beginStop', 'serverClose', 'workerStop']);
  expect(process.listenerCount('SIGTERM')).toBe(before);
});

it.each(['1', '0'])('withholds statement statistics from serve for hosted=%s', async (hosted) => {
  vi.stubEnv('OCMGR_HOSTED', hosted);
  mocks.workerStart.mockRejectedValue(mocks.failure);
  await expect(run()).rejects.toBe(mocks.failure);
  const options = mocks.serverStart.mock.calls[0]?.[0];
  expect(options).toBeDefined();
  expect(options.dbStatements).toBeUndefined();
});
