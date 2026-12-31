#!/usr/bin/env node

import { createWriteStream, writeSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { configureEgress, egressFetch, parseEgressHosts } from '@ocmgr/egress';
import { installRegistry } from '@ocmgr/telemetry';
import {
  PIECE_MAX_BYTES,
  PIECE_METRICS_FD,
  PIECE_METRICS_MAX_BYTES,
  PIECE_RESULT_FD,
  PieceInvocation,
  type PieceOutcome,
  safeVendorCodes,
} from './index.js';

// The frame goes down a descriptor of its own, so nothing a piece or one of its
// dependencies prints can land inside it. `autoClose` flushes before exit.
const channel = createWriteStream('', { fd: PIECE_RESULT_FD });
let replied = false;
channel.on('error', () => {
  /* No frame is reportable: the host reads a closed pipe as `failed`. */
  if (replied) process.exit(1);
});
const reply = (value: PieceOutcome) => {
  if (replied) return;
  // Serialise before setting `replied`: a BigInt or cycle must produce a
  // failed frame rather than leave the host waiting for a result.
  let frame: string;
  try {
    frame = JSON.stringify(value);
  } catch {
    value = { ok: false, error: 'failed' };
    frame = JSON.stringify(value);
  }
  replied = true;
  // Exit once the frame is flushed rather than waiting for the event loop to
  // drain. The host settles on the child's `close`, and a piece whose client
  // library leaves a timer or a socket behind would otherwise keep this
  // process alive until the host killed it and reported a `timeout` — with a
  // perfectly good result already written.
  const ok = value.ok;
  channel.end(frame, () => process.exit(ok ? 0 : 1));
};
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const callable = (v: unknown): v is (...args: unknown[]) => unknown => typeof v === 'function';
function flag(name: string) {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}
if (flag('--metrics') === 'on') {
  let written = 0;
  installRegistry({
    observe: () => () => {},
    record(name, seconds, attributes) {
      if (name !== 'datum.egress.duration') return;
      const frame = `${JSON.stringify({ seconds, outcome: attributes.outcome })}\n`;
      written += Buffer.byteLength(frame);
      if (written > PIECE_METRICS_MAX_BYTES) return;
      try {
        // Synchronous tiny frames survive the explicit exit after the result.
        writeSync(PIECE_METRICS_FD, frame);
      } catch {
        // Metrics cannot change the result of a piece invocation.
      }
    },
  });
}
// Some pinned HttpError implementations discard response headers. Capture only
// Retry-After at the HTTP boundary; never retain a body, URL or credential.
let retryAfter: string | null = null;
const policy = flag('--egress') === 'deny' ? 'deny' : 'allow';
// The parent's load-test host map, when it has one (see the host's
// `childLaunch`); without the flag the runner configures nothing new.
const hostsSpec = flag('--egress-hosts');
if (hostsSpec !== undefined) configureEgress(policy, { hosts: parseEgressHosts(hostsSpec) });
const nativeFetch = egressFetch(policy, undefined, {
  kind: 'piece',
  redirect: 'error',
});
// TODO(owner): provision a network boundary for pieces using raw sockets; fetch guards cannot sandbox hostile code.
globalThis.fetch = async (...args) => {
  const response = await nativeFetch(...args);
  if (response.status === 429) retryAfter = response.headers.get('retry-after');
  return response;
};
async function main() {
  for (const key of Object.keys(process.env))
    if (!['PATH', 'NODE_OPTIONS', 'HOME'].includes(key)) delete process.env[key];
  // The pinned custom_api_call bundles try to disable TLS verification before
  // fetch. Block that env-var assignment in the reviewed bundles, not arbitrary
  // TLS bypasses: https.Agent({rejectUnauthorized:false}), tls.connect, replacing
  // process.env or a get-trap Proxy are outside this guard. ADR 0028 promises
  // process isolation, not a TLS security boundary against hostile piece code.
  process.env = new Proxy(process.env, {
    set(target, key, value) {
      if (key === 'NODE_TLS_REJECT_UNAUTHORIZED') return true;
      return Reflect.set(target, key, value);
    },
    defineProperty(target, key, descriptor) {
      if (key === 'NODE_TLS_REJECT_UNAUTHORIZED') return true;
      return Reflect.defineProperty(target, key, descriptor);
    },
  });
  const root = flag('--pieces-dir'),
    spec = flag('--piece');
  const match = spec && /^(@activepieces\/piece-[a-z0-9-]+)@(\d+\.\d+\.\d+)$/.exec(spec);
  if (!root || !match) throw new Error('invalid');
  const name = match[1] as string,
    version = match[2] as string;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const b = Buffer.from(chunk);
    bytes += b.length;
    if (bytes > PIECE_MAX_BYTES) throw new Error('too_large');
    chunks.push(b);
  }
  const invocation = PieceInvocation.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  // Nothing a library logs is forwarded as data or allowed to disclose auth.
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const)
    console[method] = () => {
      process.stderr.write('[piece] log suppressed\n');
    };
  // A dependency writing past `console` — a progress bar, a deprecation notice —
  // is a log too; it must not reach the protocol frame.
  process.stdout.write = ((
    _chunk: unknown,
    encoding?: unknown,
    callback?: (error?: Error | null) => void,
  ) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') done(null);
    return true;
  }) as typeof process.stdout.write;
  const dir = join(resolve(root), `${basename(name)}@${version}`, 'node_modules', name);
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
    name?: string;
    version?: string;
    main?: string;
  };
  if (manifest.name !== name || manifest.version !== version) throw new Error('invalid');
  const require = createRequire(import.meta.url);
  const exports = record(require(join(dir, manifest.main ?? 'index.js')));
  const piece = Object.values(exports).find(
    (v) => callable(record(v).getAction) && callable(record(v).getTrigger),
  );
  if (!piece) throw new Error('invalid');
  const p = record(piece),
    actions = callable(p.actions) ? record(p.actions.call(piece)) : record(p._actions),
    triggers = callable(p.triggers) ? record(p.triggers.call(piece)) : record(p._triggers);
  const authList = Array.isArray(p.auth) ? p.auth : [p.auth];
  const auth = record(
    authList.find((a) => !invocation.authType || record(a).type === invocation.authType),
  );
  const store: Record<string, unknown> = Object.assign(Object.create(null), invocation.store);
  const scoped = (key: unknown, scope: unknown) => {
    if (
      typeof key !== 'string' ||
      key.length > 512 ||
      ['__proto__', 'constructor', 'prototype'].includes(key)
    )
      throw new Error('invalid');
    const selected = typeof scope === 'object' && scope !== null ? record(scope).scope : scope;
    if (selected !== undefined && !['FLOW', 'PROJECT'].includes(String(selected)))
      throw new Error('invalid');
    return selected === 'PROJECT' ? `PROJECT:${key}` : key;
  };
  // JSON carries bytes, never a host path. The File prop the pinned S3 action
  // consumes requires a Buffer (toStreamingBody constructs a stream from it).
  const file = record(invocation.propsValue.file);
  if (typeof file.ocmgr_base64 === 'string') {
    invocation.propsValue.file = {
      data: Buffer.from(file.ocmgr_base64, 'base64'),
      extension: 'gz',
    };
  }
  // Activepieces hands a SECRET_TEXT piece `{type, secret_text}` in an action or
  // trigger and the bare string to its `validate` (Calendly 0.6.0 reads both).
  // The host sends the bare string; the shape is the framework's, made here.
  const handedAuth =
    invocation.authType === 'SECRET_TEXT' && typeof invocation.auth === 'string'
      ? { type: 'SECRET_TEXT', secret_text: invocation.auth }
      : invocation.auth;
  const ctx = {
    auth: handedAuth,
    propsValue: invocation.propsValue,
    store: {
      get: async (key: unknown, scope?: unknown) => store[scoped(key, scope)] ?? null,
      put: async (key: unknown, value: unknown, scope?: unknown) => {
        store[scoped(key, scope)] = value;
      },
      delete: async (key: unknown, scope?: unknown) => {
        delete store[scoped(key, scope)];
      },
    },
    webhookUrl: invocation.webhookUrl ?? '',
    payload: invocation.payload ?? {},
    maxItemsToPoll: 1000,
    executionType: 'EXECUTE',
    project: { id: 'ocmgr' },
    flows: { current: { id: 'ocmgr' } },
    run: {
      id: 'ocmgr',
      stop: () => {
        throw new Error('failed');
      },
    },
    files: {
      write: async (input: { fileName: string; data: unknown }) => {
        const path = join(process.env.HOME ?? '/tmp', basename(input.fileName));
        if (!Buffer.isBuffer(input.data)) throw new Error('invalid');
        await writeFile(path, input.data);
        return path;
      },
    },
    server: { apiUrl: '', publicUrl: '' },
  };
  let result: unknown;
  if (invocation.kind === 'describe') {
    const meta = (v: unknown) => {
      const x = record(v);
      return {
        name: x.name,
        type: x.type,
        props: Object.keys(record(x.props)),
        classification: x.classification,
      };
    };
    result = {
      auth: authList.map((a) => {
        const x = record(a);
        return {
          type: x.type,
          authUrl: x.authUrl,
          tokenUrl: x.tokenUrl,
          scope: x.scope,
          props: Object.keys(record(x.props)),
        };
      }),
      actions: Object.values(actions).map(meta),
      triggers: Object.values(triggers).map(meta),
    };
  } else if (invocation.kind === 'verify') {
    if (!callable(auth.validate)) result = { valid: null };
    else
      result = await auth.validate({
        auth:
          invocation.authType === 'CUSTOM_AUTH' ? record(invocation.auth).props : invocation.auth,
      });
  } else {
    const item = record(
      invocation.kind === 'action'
        ? actions[invocation.name ?? '']
        : triggers[invocation.name ?? ''],
    );
    const method =
      invocation.kind === 'trigger-enable'
        ? 'onEnable'
        : invocation.kind === 'trigger-disable'
          ? 'onDisable'
          : 'run';
    if (!callable(item[method])) throw new Error('invalid');
    result = await item[method](ctx);
  }
  reply({ ok: true, result: result ?? null, store });
}
/** What Node and undici call a vendor that did not answer. */
const UNREACHABLE =
  /^(?:ECONN(?:REFUSED|RESET|ABORTED)|EAI_AGAIN|ENOTFOUND|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/;
main().catch((error) => {
  const e = record(error),
    response = record(e.response);
  const status = Number(e.statusCode ?? e.status ?? response.status ?? response.statusCode);
  if (status === 429) {
    const raw =
      record(response.headers)['retry-after'] ?? record(e.headers)['retry-after'] ?? retryAfter;
    const numeric = Number(raw);
    const wait = Number.isFinite(numeric) ? numeric : (Date.parse(String(raw)) - Date.now()) / 1000;
    reply({
      ok: false,
      error: 'rate_limit',
      retryAfterSeconds: Number.isFinite(wait) && wait > 0 ? Math.min(86400, Math.ceil(wait)) : 60,
    });
  } else if (Number.isInteger(status) && status >= 400 && status <= 599) {
    reply({
      ok: false,
      error: 'http',
      httpStatus: status,
      vendorCodes: safeVendorCodes(e.responseBody ?? response.body ?? response.data),
    });
  } else {
    // A log line, which the host discards unread unless it asked for the
    // tail at image-build time: the one place "sandbox" needs a reason.
    process.stderr.write(
      `${String(e.code ?? 'error')}${e.permission ? ` permission=${String(e.permission)}` : ''}${e.resource ? ` resource=${String(e.resource)}` : ''}: ${String(e.message ?? '').slice(0, 512)}\n`,
    );
    reply({
      ok: false,
      error:
        e.code === 'ERR_ACCESS_DENIED'
          ? 'sandbox'
          : e.message === 'too_large'
            ? 'too_large'
            : 'failed',
      ...(e.message !== 'too_large' && UNREACHABLE.test(String(e.code ?? record(e.cause).code))
        ? { unreachable: true }
        : {}),
    });
  }
});
