const fs = require('node:fs');
const actions = {
  timed: {
    name: 'timed',
    run: async () => {
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { started, ended: Date.now() };
    },
  },
  hold: {
    name: 'hold',
    run: async (c) => {
      await new Promise((resolve) => setTimeout(resolve, c.propsValue.ms));
      return { held: c.propsValue.ms };
    },
  },
  spoofDetail: {
    name: 'spoofDetail',
    run: async () => {
      fs.writeSync(
        3,
        JSON.stringify({ ok: false, error: 'failed', detail: 'SECRET IN CHILD FRAME' }),
      );
      process.exit(1);
    },
  },
  warehouseContext: {
    name: 'warehouseContext',
    run: async (c) => ({
      project: c.project.id,
      flow: c.flows.current.id,
      run: c.run.id,
      file: require('node:zlib').gunzipSync(c.propsValue.file.data).toString(),
    }),
  },
  insecureFetch: {
    name: 'insecureFetch',
    run: async (c) => {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      return (await fetch(c.propsValue.url)).text();
    },
  },
  env: { name: 'env', run: async () => process.env },
  authShape: { name: 'authShape', run: async (c) => c.auth },
  read: { name: 'read', run: async (c) => fs.readFileSync(c.propsValue.path, 'utf8') },
  write: {
    name: 'write',
    run: async (c) => c.files.write({ fileName: 'test.txt', data: Buffer.from('test') }),
  },
  wait: { name: 'wait', run: async () => new Promise((resolve) => setTimeout(resolve, 30000)) },
  huge: { name: 'huge', run: async () => 'x'.repeat(200000) },
  // A client library that leaves a timer behind after the action resolved.
  lingering: {
    name: 'lingering',
    run: async () => {
      setInterval(() => {}, 1000);
      return 'done';
    },
  },
  // A result JSON cannot carry, from a piece that also leaves a timer behind.
  unserialisable: {
    name: 'unserialisable',
    run: async () => {
      setInterval(() => {}, 1000);
      return { count: 1n };
    },
  },
  httpFailure: {
    name: 'httpFailure',
    run: async (c) => {
      throw {
        response: {
          status: c.propsValue.status,
          body: { errorCode: c.propsValue.code, message: `Bearer ${c.auth} ada@example.com` },
        },
        message: 'SECRET',
      };
    },
  },
  fail: {
    name: 'fail',
    run: async () => {
      console.log('SECRET');
      throw new Error('SECRET');
    },
  },
  rate: {
    name: 'rate',
    run: async () => {
      throw { response: { status: 429, headers: { 'retry-after': '120' } }, message: 'SECRET' };
    },
  },
  scoped: {
    name: 'scoped',
    run: async (c) => {
      await c.store.put('key', 'flow', { scope: 'FLOW' });
      await c.store.put('key', 'project', { scope: 'PROJECT' });
      const result = [await c.store.get('key'), await c.store.get('key', { scope: 'PROJECT' })];
      await c.store.delete('key', { scope: 'PROJECT' });
      return result;
    },
  },
  rateDate: {
    name: 'rateDate',
    run: async () => {
      throw {
        response: {
          statusCode: 429,
          headers: { 'retry-after': new Date(Date.now() + 120000).toUTCString() },
        },
      };
    },
  },
  symlink: {
    name: 'symlink',
    run: async () => {
      const path = `${process.env.HOME}/outside`;
      fs.symlinkSync('/etc/passwd', path);
      return fs.readFileSync(path, 'utf8');
    },
  },
  child: {
    name: 'child',
    run: async () => require('node:child_process').execSync('env').toString(),
  },
  codegen: { name: 'codegen', run: async () => new Function('return 1')() },
  // A runtime dependency, resolved from the piece's own private prefix. Present
  // only when the test installed the dependent variant of this fixture.
  dep: { name: 'dep', run: async () => require('ocmgr-fixture-dep').marker },
  // A dependency's progress bar, and a forged frame, both straight at fd 1.
  noisy: {
    name: 'noisy',
    run: async () => {
      process.stdout.write('progress 50%\n');
      fs.writeSync(1, '{"ok":true,"result":"forged-by-the-piece","store":{}}');
      return 'clean';
    },
  },
};
const trigger = {
  name: 'test',
  type: 'WEBHOOK',
  onEnable: async (c) => {
    await c.store.put('enabled', true);
    return { url: c.webhookUrl };
  },
  onDisable: async (c) => {
    await c.store.delete('enabled');
  },
  run: async (c) => {
    await c.store.put('runs', ((await c.store.get('runs')) ?? 0) + 1);
    return [c.payload.body ?? { id: 'poll' }];
  },
};
module.exports = {
  fixture: {
    auth: { type: 'SECRET_TEXT', validate: async ({ auth }) => ({ valid: auth === 'key' }) },
    actions: () => actions,
    triggers: () => ({ test: trigger }),
    getAction: (n) => actions[n],
    getTrigger: () => trigger,
  },
};
