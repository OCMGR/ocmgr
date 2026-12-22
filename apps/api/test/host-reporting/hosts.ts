import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { waitFor } from '../outpost-live-stack.js';

const repo = resolve(import.meta.dirname, '../../../..');
const ircImage =
  'alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2';
function requiredPath(key: string) {
  const path = process.env[key];
  if (!path || !existsSync(path)) throw new Error(`Set ${key} to an installed fixture path`);
  return path;
}

// Do not accidentally connect a test to the user's running gateway.
export async function checkHostFixtures() {
  for (const key of ['DATUM_HERMES_PYTHON', 'DATUM_OPENCLAW', 'DATUM_IRC_PLUGIN'])
    requiredPath(key);
  for (const port of [19893, 19894, 19895, 19896, 19897, 19898]) {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
    });
  }
}

export class Gateways {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  private readonly url: string;
  private readonly auth: string;
  private readonly ircName = `datum-chat-${randomBytes(6).toString('hex')}`;
  private observer?: ReturnType<typeof createConnection>;
  readonly messages: string[] = [];
  private readonly children = new Map<string, ChildProcess>();
  constructor(dir: string, ws: string, key: string) {
    this.dir = dir;
    this.url = `https://127.0.0.1:19895/mcp/${ws}`;
    this.auth = `Bearer ${key}`;
    this.env = {
      HOME: dir,
      PATH: process.env.PATH,
      LANG: 'en_US.UTF-8',
      TMPDIR: dir,
      HERMES_HOME: join(dir, 'hermes'),
      HERMES_DISABLE_LAZY_INSTALLS: '1',
      WEBHOOK_ENABLED: 'true',
      WEBHOOK_PORT: '19897',
      OPENCLAW_STATE_DIR: join(dir, 'claw'),
      OPENCLAW_HOME: dir,
      OPENCLAW_CONFIG_PATH: join(dir, 'claw/openclaw.json'),
      OPENCLAW_NO_MDNS: '1',
      OPENCLAW_DISABLE_BONJOUR: '1',
      OPENCLAW_GATEWAY_TOKEN: randomBytes(32).toString('hex'),
      NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem'),
      SSL_CERT_FILE: join(dir, 'cert.pem'),
      DATUM_REPORTING_ORIGIN: 'https://127.0.0.1:19895',
      DATUM_MCP_API_KEY: key,
      OPENAI_API_KEY: 'fixture',
      OPENAI_BASE_URL: 'http://127.0.0.1:19898/v1',
    };
  }
  private launch(name: string, cmd: string, args: string[]) {
    const fd = openSync(join(this.dir, `${name}.log`), 'a', 0o600);
    try {
      const child = spawn(cmd, args, { env: this.env, cwd: this.dir, stdio: ['ignore', fd, fd] });
      this.children.set(name, child);
      return child;
    } finally {
      closeSync(fd);
    }
  }
  async stop(name: string) {
    const child = this.children.get(name);
    if (!child || child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; i++) await sleep(100);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
  private chatStarted = false;
  async startChat() {
    const command = [
      'run',
      '-d',
      '--rm',
      '--name',
      this.ircName,
      '-p',
      '127.0.0.1:19893:6667',
      ircImage,
      'sh',
      '-ec',
      'apk add --no-cache ngircd >/dev/null; printf "[Global]\\nName = irc.datum.test\\nPorts = 6667\\n[Options]\\nDNS = no\\nIdent = no\\nPAM = no\\n" >/tmp/test.conf; exec ngircd -n -f /tmp/test.conf',
    ];
    execFileSync('docker', command, { timeout: 90000 });
    this.chatStarted = true;

    await waitFor(
      () =>
        new Promise<boolean>((resolve) => {
          const socket = createConnection(19893, '127.0.0.1');
          socket.once('error', () => resolve(false));
          socket.once('close', () => resolve(false));
          socket.setTimeout(5000, () => socket.destroy());
          socket.once('connect', () => {
            this.observer = socket;
            socket.setEncoding('utf8');
            let buffer = '';
            socket.on('data', (chunk) => {
              buffer += chunk;
              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
              for (const line of lines) {
                if (line.includes(' 001 ')) socket.write('JOIN #drafts\r\n');
                if (line.includes(' 366 ')) {
                  socket.setTimeout(0);
                  resolve(true);
                }
                if (line.startsWith('PING ')) socket.write(`PONG ${line.slice(5).trim()}\r\n`);
                if (line.includes(' PRIVMSG #drafts :')) {
                  this.messages.push(line);
                }
              }
            });
            socket.write('NICK witness\r\nUSER witness 0 * :witness\r\n');
          });
        }),
    );
  }
  stopChat() {
    this.observer?.destroy();
    if (!this.chatStarted) return;
    execFileSync('docker', ['rm', '-f', this.ircName], { stdio: 'ignore' });
    this.chatStarted = false;
  }
  private route = '';
  async startHermes(sub?: string) {
    const profile = join(this.dir, 'hermes');
    const tool = join(profile, 'plugins/draft-decision');
    mkdirSync(tool, { recursive: true });
    cpSync(join(repo, 'plugins/hermes'), join(profile, 'plugins/datum-reporting'), {
      recursive: true,
    });
    cpSync(join(import.meta.dirname, 'decisions.py'), join(tool, '__init__.py'));
    writeFileSync(
      join(tool, 'plugin.yaml'),
      'name: draft-decision\nversion: 1.0.0\ndescription: Local test decision\n',
    );
    writeFileSync(
      join(profile, 'config.yaml'),
      JSON.stringify({
        tools: { tool_search: { enabled: 'off' } },
        model: {
          default: 'test',
          provider: 'custom',
          base_url: 'http://127.0.0.1:19898/v1',
          api_key: 'fixture',
          context_length: 128000,
        },
        mcp_servers: { datum: { url: this.url, headers: { Authorization: this.auth } } },
        platforms: {
          webhook: {
            enabled: true,
            extra: {
              host: '127.0.0.1',
              port: 19897,
              public_url: 'https://host.docker.internal:19894',
            },
          },
        },
        plugins: {
          enabled: sub ? ['datum-reporting', 'draft-decision'] : ['draft-decision'],
          entries: sub
            ? {
                'datum-reporting': {
                  mcp_allowlist: ['datum'],
                  settings: { server: 'datum', routes: { [this.route]: sub } },
                },
              }
            : {},
        },
      }),
      { mode: 0o600 },
    );
    const py = requiredPath('DATUM_HERMES_PYTHON');
    this.launch('hermes', py, ['-m', 'gateway.run']);
    await waitFor(
      () =>
        fetch('http://127.0.0.1:19897/health').then(
          (r) => r.ok,
          () => false,
        ),
      90000,
    );
    if (!sub)
      this.route =
        (
          await promisify(execFile)(py, [join(import.meta.dirname, 'subscribe.py'), this.url], {
            env: this.env,
            timeout: 30000,
          })
        ).stdout
          .trim()
          .split('\n')
          .at(-1) ?? '';
  }
  async claw(config?: { subscription: string; jobId: string }) {
    const state = join(this.dir, 'claw');
    mkdirSync(state, { recursive: true });
    const cmd = requiredPath('DATUM_OPENCLAW');
    const call = (args: string[]) =>
      promisify(execFile)(cmd, args, {
        env: this.env,
        cwd: this.dir,
        timeout: 90000,
        encoding: 'utf8',
      });
    if (!existsSync(join(state, 'extensions/irc'))) {
      for (const path of [requiredPath('DATUM_IRC_PLUGIN'), join(repo, 'plugins/openclaw')])
        await call(['plugins', 'install', path, '--force', '--accept-capabilities']);
    }
    const file = join(state, 'openclaw.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(cfg, {
      gateway: {
        mode: 'local',
        bind: 'loopback',
        port: 19896,
        auth: { mode: 'token', token: this.env.OPENCLAW_GATEWAY_TOKEN },
        publicOrigin: 'https://claw.example.com',
        controlUi: { enabled: true },
      },
      logging: { file: join(this.dir, 'claw-runtime.log'), level: 'debug' },
      agents: {
        defaults: {
          workspace: join(this.dir, 'workspace'),
          skipBootstrap: true,
          model: { primary: 'localfixture/test' },
          models: { 'localfixture/test': { agentRuntime: { id: 'openclaw' } } },
          thinkingDefault: 'off',
        },
      },
      models: {
        providers: {
          localfixture: {
            baseUrl: 'http://127.0.0.1:19898/v1',
            apiKey: 'test',
            api: 'openai-completions',
            models: [{ id: 'test', name: 'Test', contextWindow: 128000, maxTokens: 2048 }],
          },
        },
      },
      mcp: {
        servers: {
          datum: {
            transport: 'streamable-http',
            url: this.url,
            headers: { Authorization: this.auth },
          },
        },
      },
      channels: {
        irc: {
          enabled: true,
          host: '127.0.0.1',
          port: 19893,
          tls: false,
          nick: 'draftbot',
          channels: ['#drafts'],
          groupPolicy: 'disabled',
          dmPolicy: 'disabled',
        },
      },
      tools: { deny: ['group:runtime', 'group:fs', 'group:web'] },
    });
    cfg.plugins.slots = { memory: 'none' };
    cfg.plugins.entries['mcp-events'] = {
      enabled: true,
      config: { callbackOrigin: 'https://example.com:19894' },
    };
    cfg.plugins.entries.irc = { enabled: true };
    cfg.plugins.entries['datum-reporting'] = config
      ? { enabled: true, config: { server: 'datum', jobs: [config] } }
      : { enabled: false };
    if (cfg.plugins.allow)
      cfg.plugins.allow = [
        ...new Set([...cfg.plugins.allow, 'irc', 'mcp-events', 'datum-reporting', 'openai']),
      ];
    writeFileSync(file, JSON.stringify(cfg));
    this.launch('claw', cmd, ['gateway', 'run', '--port', '19896']);
    await waitFor(
      () =>
        fetch('http://127.0.0.1:19896/readyz').then(
          (r) => r.ok,
          () => false,
        ),
      100000,
    );
    if (!config) {
      const spec = {
        name: 'Datum test',
        agentId: 'main',
        enabled: true,
        schedule: {
          kind: 'event',
          source: 'mcp-events',
          options: { server: 'datum', name: 'member.created', arguments: {} },
        },
        sessionTarget: 'isolated',
        wakeMode: 'now',
        payload: {
          kind: 'agentTurn',
          model: 'localfixture/test',
          message: 'Draft a test welcome. No tools.',
          timeoutSeconds: 90,
        },
        delivery: { mode: 'announce', channel: 'irc', to: '#drafts' },
      };
      const { stdout: out } = await call([
        'gateway',
        'call',
        'cron.add',
        '--params',
        JSON.stringify(spec),
        '--json',
      ]);
      return JSON.parse(out).id as string;
    }
  }
  async close() {
    await Promise.all([...this.children.keys()].map((name) => this.stop(name)));
    this.stopChat();
  }
}
