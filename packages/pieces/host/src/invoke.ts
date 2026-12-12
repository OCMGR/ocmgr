import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { egressHosts, egressPolicy, formatEgressHosts } from '@ocmgr/egress';
import {
  type PieceInvocation as Invocation,
  PIECE_MAX_BYTES,
  PIECE_METRICS_FD,
  PIECE_METRICS_MAX_BYTES,
  PIECE_RESULT_FD,
  PieceEgressMetric,
  PieceInvocation,
  PieceOutcome,
} from '@ocmgr/pieces-runner';
import { metricsEnabled, recordEgress } from '@ocmgr/telemetry';
import { pieceCapacity } from './capacity.js';
import { rawPieceSupportsPrivateEgressDeny } from './egress.js';
export interface InvokeOptions {
  egress?: 'allow' | 'deny';
  /** Lazy lookup keeps cold installed-tree inspection inside the admission bound. */
  piecesDir: string | (() => Promise<string>);
  name: string;
  version: string;
  invocation: Invocation;
  timeoutMs?: number;
  /**
   * Refuse this call: out of the queue at once, and no child started afterwards.
   * Unless `killSignal` says otherwise it kills a running child too. Capacity stays
   * held until the child has closed.
   */
  signal?: AbortSignal;
  /** Kill a running child, when that should come later than refusing admission. */
  killSignal?: AbortSignal;
  /** How long this call may wait for the slot; see capacity.ts for who gets what. */
  admissionWaitMs?: number;
  memoryMb?: number;
  runnerPath?: string;
  maxBytes?: number;
  /**
   * Attach the child's stderr tail to a failed outcome. Only the image's
   * install-time check sets it: a runtime invocation never carries a piece's
   * log text out of the sandbox.
   */
  captureStderr?: boolean;
}
const require = createRequire(import.meta.url);
/**
 * The host's own outcome, and deliberately not in `PieceOutcome`, which is also
 * what a child's frame is parsed against: a piece that could claim to have been
 * cancelled could defer its own delivery for ever without spending an attempt.
 */
export type PieceCancelled = { ok: false; error: 'cancelled'; dispatched?: true; detail?: never };
const CANCELLED: PieceCancelled = { ok: false, error: 'cancelled' };
/**
 * Every invocation is a new restricted process; stdout and stderr are never
 * forwarded. The outcome frame arrives on `PIECE_RESULT_FD`, a pipe of its own,
 * so a dependency printing to fd 1 is a discarded log rather than a corrupted
 * frame that would turn every call from that piece into an unexplained `failed`.
 */
export async function invokePiece(options: InvokeOptions): Promise<PieceOutcome | PieceCancelled> {
  if (
    !/^@activepieces\/piece-[a-z0-9-]+$/.test(options.name) ||
    !/^\d+\.\d+\.\d+$/.test(options.version)
  )
    return { ok: false, error: 'invalid' };
  if (
    (options.egress ?? egressPolicy()) === 'deny' &&
    options.invocation.kind !== 'describe' &&
    !rawPieceSupportsPrivateEgressDeny(options.name, options.version)
  )
    return { ok: false, error: 'sandbox' };
  const release = await pieceCapacity.acquire(options.signal, options.admissionWaitMs);
  if (!release) return options.signal?.aborted ? CANCELLED : { ok: false, error: 'capacity' };
  try {
    return await invokeAdmitted(options);
  } finally {
    release();
  }
}

async function invokeAdmitted(options: InvokeOptions): Promise<PieceOutcome | PieceCancelled> {
  if (options.signal?.aborted) return CANCELLED;
  const input = JSON.stringify(PieceInvocation.parse(options.invocation));
  if (Buffer.byteLength(input) > PIECE_MAX_BYTES) return { ok: false, error: 'too_large' };
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'ocmgr-piece-')));
  try {
    const runner =
      options.runnerPath ?? fileURLToPath(new URL('../../runner/dist/bin.js', import.meta.url));
    const piecesDir =
      typeof options.piecesDir === 'string' ? options.piecesDir : await options.piecesDir();
    const piece = await realpath(
      join(resolve(piecesDir), `${options.name.slice('@activepieces/'.length)}@${options.version}`),
    );
    const zod = dirname(await realpath(require.resolve('zod')));
    const undici = dirname(await realpath(require.resolve('undici')));
    // Egress records through the dependency-free telemetry facade. Both leaf
    // packages must be readable inside the child's filesystem sandbox.
    const egressEntry = await realpath(require.resolve('@ocmgr/egress'));
    const egress = resolve(dirname(egressEntry), '..');
    const telemetry = resolve(
      dirname(await realpath(createRequire(egressEntry).resolve('@ocmgr/telemetry'))),
      '..',
    );
    const memory = Math.max(32, Math.min(512, options.memoryMb ?? 128));
    const metrics = metricsEnabled();
    const { args, env } = childLaunch({
      piece,
      runner,
      zod,
      undici,
      egress,
      telemetry,
      temp,
      memory,
      metrics,
      policy: options.egress ?? egressPolicy(),
      name: options.name,
      version: options.version,
    });
    if (options.signal?.aborted) return CANCELLED;
    const kill = options.killSignal ?? options.signal;
    return await new Promise<PieceOutcome | PieceCancelled>((resolveResult) => {
      let settled = false,
        killed: PieceOutcome | PieceCancelled | undefined,
        total = 0;
      const chunks: Buffer[] = [];
      const child = spawn(process.execPath, args, {
        cwd: temp,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', metrics ? 'pipe' : 'ignore'],
      });
      const frame = child.stdio[PIECE_RESULT_FD] as Readable | null | undefined;
      const metricFrame = child.stdio[PIECE_METRICS_FD] as Readable | null | undefined;
      const metricChunks: Buffer[] = [];
      let metricBytes = 0;
      metricFrame?.on('error', () => {});
      metricFrame?.on('data', (chunk: Buffer) => {
        metricBytes += chunk.length;
        if (metricBytes <= PIECE_METRICS_MAX_BYTES) metricChunks.push(chunk);
      });
      const finish = (result: PieceOutcome | PieceCancelled) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        kill?.removeEventListener('abort', abort);
        resolveResult(result);
      };
      const timer = setTimeout(
        () => {
          killed = { ok: false, error: 'timeout' };
          child.kill('SIGKILL');
        },
        options.timeoutMs ?? (options.invocation.kind === 'trigger-run' ? 10000 : 60000),
      );
      const abort = () => {
        killed ??= { ...CANCELLED, dispatched: true };
        child.kill('SIGKILL');
      };
      kill?.addEventListener('abort', abort, { once: true });
      if (kill?.aborted) abort();
      // Even spawn/pipe errors settle on close, so no next child overlaps it.
      child.on('error', () => {
        killed = { ok: false, error: 'unavailable' };
      });
      frame?.on('error', () => {});
      frame?.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > (options.maxBytes ?? PIECE_MAX_BYTES)) {
          killed = { ok: false, error: 'too_large' };
          child.kill('SIGKILL');
        } else chunks.push(chunk);
      });
      // Whatever the piece prints is a log, and logs are discarded unread —
      // except the last few KiB of stderr, kept only to explain a failure:
      // the image build's pre-install check has no other way to say why a
      // pinned piece would not load in the sandbox.
      child.stdout?.resume();
      const STDERR_TAIL = 4096;
      let stderrTail = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (text: string) => {
        if (options.captureStderr === true) stderrTail = (stderrTail + text).slice(-STDERR_TAIL);
      });
      const withDetail = (outcome: PieceOutcome | PieceCancelled) => {
        if (outcome.ok || outcome.error === 'cancelled') return outcome;
        // Only the host's explicit opt-in may add diagnostics, never a child frame.
        const { detail: _detail, ...safe } = outcome;
        return options.captureStderr === true && stderrTail.trim() !== ''
          ? { ...safe, detail: stderrTail.trim() }
          : safe;
      };
      child.on('close', () => {
        if (settled) return;
        // Child close follows pipe close. Admit only the closed numeric protocol,
        // including on failed/killed invocations; never trust child label keys.
        for (const line of Buffer.concat(metricChunks).toString('utf8').split('\n')) {
          try {
            const metric = PieceEgressMetric.safeParse(JSON.parse(line));
            if (metric.success) recordEgress({ kind: 'piece', ...metric.data });
          } catch {
            // A partial or malformed metrics frame does not invalidate a result.
          }
        }
        if (killed) {
          finish(withDetail(killed));
          return;
        }
        try {
          const parsed = PieceOutcome.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          finish(withDetail(parsed.success ? parsed.data : { ok: false, error: 'failed' }));
        } catch {
          finish(withDetail({ ok: false, error: 'failed' }));
        }
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export interface ChildLaunchInput {
  piece: string;
  runner: string;
  zod: string;
  undici: string;
  egress: string;
  telemetry: string;
  temp: string;
  memory: number;
  metrics: boolean;
  policy: 'allow' | 'deny';
  name: string;
  version: string;
}

/**
 * The child's Node arguments and its whole environment.
 *
 * With the operator's egress host map in force (`OCMGR_EGRESS_HOSTS`, load-test
 * cells only) the runner is handed the map, so a piece's fetch reaches the same
 * mock the parent's connectors do, and `NODE_EXTRA_CA_CERTS`, which Node reads
 * only at startup, so the child trusts the cell's throwaway CA: the map
 * changes where a connection goes, never what certificate it accepts. The CA
 * path is made absolute because the child runs in its temporary directory.
 * Node loads it at startup without granting the piece filesystem access.
 */
export function childLaunch(
  input: ChildLaunchInput,
  hosts: Readonly<Record<string, readonly string[]>> = egressHosts(),
  parentEnv: NodeJS.ProcessEnv = process.env,
): { args: string[]; env: Record<string, string> } {
  const mapped = Object.keys(hosts).length > 0;
  const ca =
    mapped && parentEnv.NODE_EXTRA_CA_CERTS ? resolve(parentEnv.NODE_EXTRA_CA_CERTS) : undefined;
  const args = [
    '--experimental-permission',
    '--disallow-code-generation-from-strings',
    `--allow-fs-read=${input.piece}`,
    `--allow-fs-read=${resolve(dirname(input.runner), '..')}`,
    `--allow-fs-read=${input.zod}`,
    `--allow-fs-read=${input.undici}`,
    `--allow-fs-read=${input.egress}`,
    `--allow-fs-read=${input.telemetry}`,
    `--allow-fs-read=${input.temp}`,
    `--allow-fs-write=${input.temp}`,
    input.runner,
    '--egress',
    input.policy,
    ...(mapped ? ['--egress-hosts', formatEgressHosts(hosts)] : []),
    '--metrics',
    input.metrics ? 'on' : 'off',
    '--pieces-dir',
    dirname(input.piece),
    '--piece',
    `${input.name}@${input.version}`,
  ];
  const env: Record<string, string> = {
    PATH: parentEnv.PATH ?? '/usr/bin:/bin',
    NODE_OPTIONS: `--max-old-space-size=${input.memory}`,
    HOME: input.temp,
  };
  if (ca !== undefined) env.NODE_EXTRA_CA_CERTS = ca;
  return { args, env };
}
