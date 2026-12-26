import { type ChildProcess, spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { exploreLimits } from './config.js';
import { readFrames, writeFrame } from './framing.js';
import { childEnvironment, childExecArgv } from './isolation.js';
import { project } from './projection.js';
import {
  ActRequest,
  checkpointValue,
  ExploreInput,
  ExploreOutput,
  type ExploreRequest,
  type ExploreResult,
  emptyStats,
  failure,
  EXPLORE_LIMITS as L,
  Request,
  SandboxStop,
} from './protocol.js';

/** Why a sandbox call was refused before any tool ran. */
function requestRefusal(error: unknown, mode: 'explore' | 'act'): string {
  const issue = error instanceof ZodError ? error.issues[0] : undefined;
  const [field, index] = issue?.path ?? [];
  if (field === 'server') return 'server must be a string of 1 to 256 characters';
  if (field === 'pick')
    return typeof index !== 'number'
      ? 'pick must be an array of at most 100 field paths, such as {pick:["members.memberId"]}'
      : `pick[${index}] must be a field path of 1 to 256 characters`;
  if (field === 'op' && issue?.code === 'invalid_value')
    return `op must be one of ${issue.values.join(', ')}`;
  if (field === 'name')
    return mode === 'act'
      ? 'Expected a string name (at most 256 characters)'
      : 'Expected call/help/search with a string name (at most 256 characters)';
  return 'Invalid sandbox request';
}

const admissions = {
  explore: { active: 0, workspaces: new Map<string, number>() },
  act: { active: 0, workspaces: new Map<string, number>() },
};
export type SandboxOptions = Parameters<typeof runSandbox>[2];
/** Internal options only; no caller can choose a child, deadline or limits. */
export async function runSandbox(
  code: string,
  dispatch: (request: ExploreRequest) => Promise<unknown>,
  options: {
    bindings?: 'explore' | 'act';
    drained?: () => void;
    timeoutMs?: number;
    resultBytes?: number;
    resume?: unknown;
    cutoff?: string;
    onCheckpoint?: (value: unknown) => void;
    workspaceId?: string;
    onChild?: (child: ChildProcess) => void;
  } = {},
): Promise<ExploreResult> {
  const started = Date.now();
  ExploreInput.parse({ code });
  const mode = options.bindings ?? 'explore';
  const admission = admissions[mode];
  const { workspaces } = admission;
  const limits =
    mode === 'act' ? { ...exploreLimits(), processes: 2, workspaceProcesses: 1 } : exploreLimits();
  const workspace = options.workspaceId ?? 'local';
  const workspaceActive = workspaces.get(workspace) ?? 0;
  if (admission.active >= limits.processes || workspaceActive >= limits.workspaceProcesses)
    return failure('BUSY', 'Explore is busy; retry shortly');
  admission.active++;
  workspaces.set(workspace, workspaceActive + 1);
  const tasks = new Set<Promise<void>>();
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const source = import.meta.url.endsWith('.ts');
    const timeout = Math.max(
      1,
      Math.min(
        options.timeoutMs ?? (mode === 'act' ? 60_000 : L.wallMs),
        mode === 'act' ? 60_000 : L.wallMs,
      ),
    );
    const deadline = Date.now() + timeout;
    const entry = new URL(source ? './child.ts' : './child.js', import.meta.url);
    const worker = spawn(process.execPath, [...childExecArgv(entry), fileURLToPath(entry)], {
      env: childEnvironment(),
      cwd: dirname(fileURLToPath(entry)),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child = worker;
    // Best effort: a platform/container may refuse to lower the priority.
    try {
      if (child.pid) setPriority(child.pid, 10);
    } catch {
      /* Admission still bounds CPU work. */
    }
    exited = new Promise((resolve) => worker.once('close', () => resolve()));
    options.onChild?.(worker);
    return await new Promise<ExploreResult>((resolve) => {
      let done = false;
      let calls = 0;
      let bytesIn = 0;
      let peakCheckpointBytes =
        options.resume == null ? 0 : Buffer.byteLength(JSON.stringify(options.resume));
      let inFlight = 0;
      let messages = 0;
      let checkpoint: { value: unknown } | undefined =
        options.resume == null ? undefined : { value: options.resume };
      let checkpointWritten = false;
      const finish = (result: ExploreResult) => {
        if (done) return;
        if (
          result.error?.code === 'SANDBOX' &&
          Date.now() >= deadline - Math.min(100, timeout / 10)
        ) {
          result = {
            ...result,
            error: { code: 'TIMEOUT', message: 'Explore exceeded its execution deadline' },
          };
        }
        done = true;
        worker.kill('SIGKILL');
        const partial =
          checkpoint && (result.error || result.truncated)
            ? {
                ...result,
                value: checkpoint.value,
                truncated: false,
                partial: true as const,
                reason: result.error?.code ?? 'RESULT_TOO_LARGE',
              }
            : result;
        if (
          partial.value &&
          typeof partial.value === 'object' &&
          'partial' in partial.value &&
          partial.value.partial === true
        ) {
          partial.partial = true;
          // A successful cooperative return replaces restored state unless this
          // invocation explicitly checkpointed. Interrupted runs keep the saved state.
          if (!checkpointWritten && !result.error && !result.truncated) {
            const json = JSON.stringify(partial.value);
            options.onCheckpoint?.(checkpointValue(json));
            peakCheckpointBytes = Math.max(peakCheckpointBytes, Buffer.byteLength(json));
          }
        }
        resolve({
          ...partial,
          stats: {
            calls,
            ms: Date.now() - started,
            bytesIn,
            bytesOut: Buffer.byteLength(
              JSON.stringify({ value: partial.value, logs: partial.logs }),
            ),
            peakCheckpointBytes,
          },
        });
      };
      const reply = (id: number, data: unknown) => {
        if (done) return;
        let json = JSON.stringify(data);
        if (Buffer.byteLength(json) > L.callResultBytes)
          json = JSON.stringify({
            error: {
              code: 'RESULT_TOO_LARGE',
              message: 'Call result exceeds 256KB; narrow fields or page size',
            },
          });
        const size = Buffer.byteLength(json);
        if (bytesIn + size > Math.min(options.resultBytes ?? L.resultBytes, L.resultBytes)) {
          finish(
            failure(
              'RESULT_TOO_LARGE',
              'Explore exceeded its cumulative result byte budget; resume from the latest checkpoint',
            ),
          );
          return;
        }
        bytesIn += size;
        writeFrame(worker.stdin, { id, json, bytesIn });
      };
      timer = setTimeout(
        () =>
          finish(
            failure(
              'TIMEOUT',
              mode === 'act'
                ? 'Act exceeded its 60s wall-clock limit'
                : 'Explore exceeded its 10s wall-clock limit',
            ),
          ),
        timeout,
      );
      worker.once('error', () => finish(failure('SANDBOX', 'Sandbox could not start')));
      worker.once('exit', () => finish(failure('SANDBOX', 'Sandbox exited unexpectedly')));
      worker.stdin.on('error', () => finish(failure('SANDBOX', 'Sandbox IPC failed')));
      readFrames(
        worker.stdout,
        L.childMessageBytes,
        (message: unknown) => {
          if (done || !message || typeof message !== 'object') return;
          const m = message as Record<string, unknown>;
          if (m.type === 'checkpoint') {
            try {
              if (typeof m.json !== 'string' || ++messages > L.messages)
                throw new Error('Invalid checkpoint');
              checkpoint = { value: checkpointValue(m.json) };
              checkpointWritten = true;
              peakCheckpointBytes = Math.max(peakCheckpointBytes, Buffer.byteLength(m.json));
              options.onCheckpoint?.(checkpoint.value);
            } catch {
              finish(failure('LIMIT', 'Invalid or oversized checkpoint'));
            }
            return;
          }
          if (m.type === 'done') {
            try {
              const result = ExploreOutput.safeParse({
                ...(m.result as object),
                stats: emptyStats(),
              });
              finish(
                result.success &&
                  Buffer.byteLength(JSON.stringify(result.data)) <=
                    L.returnBytes + L.logBytes + 1024
                  ? result.data
                  : failure('SANDBOX', 'Invalid sandbox result'),
              );
            } catch {
              finish(failure('SANDBOX', 'Invalid sandbox result'));
            }
            return;
          }
          if (
            m.type !== 'request' ||
            typeof m.json !== 'string' ||
            Buffer.byteLength(m.json) > L.inputBytes ||
            ++messages > L.messages
          ) {
            finish(failure('LIMIT', 'Explore IPC limit exceeded'));
            return;
          }
          let request: ExploreRequest;
          try {
            request = (mode === 'act' ? ActRequest : Request).parse({
              ...JSON.parse(m.json),
              id: m.id,
            });
          } catch (error) {
            if (
              typeof m.id !== 'number' ||
              !Number.isInteger(m.id) ||
              m.id < 1 ||
              m.id > L.messages
            ) {
              finish(failure('SANDBOX', 'Invalid sandbox request'));
              return;
            }
            reply(m.id, {
              error: {
                code: 'USAGE',
                message: requestRefusal(error, mode),
              },
            });
            return;
          }
          if (request.op === 'call' && calls >= L.calls) {
            finish(failure('LIMIT', 'Explore permits at most 50 call attempts'));
            return;
          }
          if (request.op === 'call') calls++;
          if (inFlight >= limits.inFlight) {
            reply(request.id, {
              error: {
                code: 'LIMIT',
                message: `Explore permits 50 calls and ${limits.inFlight} in flight; await calls before starting more`,
              },
            });
            return;
          }
          inFlight++;
          const task = (async () => {
            try {
              const data = await dispatch(request);
              // Serialize first: projection sees only the tool's public JSON value.
              const failed =
                data !== null && typeof data === 'object' && Object.hasOwn(data, 'error');
              const value =
                failed || request.pick === undefined || request.op !== 'call'
                  ? data
                  : project(JSON.parse(JSON.stringify(data)), request.pick);
              reply(request.id, value);
            } catch (error) {
              if (error instanceof SandboxStop) {
                finish({
                  ...failure(error.code, error.message),
                  partial: true,
                  reason: error.code,
                });
                return;
              }
              reply(request.id, {
                error: { code: 'INTERNAL', message: 'The request could not be completed' },
              });
            } finally {
              inFlight--;
            }
          })();
          tasks.add(task);
          void task.finally(() => tasks.delete(task));
        },
        () => finish(failure('LIMIT', 'Explore IPC message size limit exceeded')),
      );
      writeFrame(worker.stdin, {
        code,
        bindings: mode,
        deadline: deadline - Math.min(100, timeout / 10),
        resultBytes: Math.min(options.resultBytes ?? L.resultBytes, L.resultBytes),
        resume: options.resume ?? null,
        cutoff: options.cutoff ?? new Date(started).toISOString(),
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    child?.kill('SIGKILL');
    await exited;
    // A killed guest cannot cancel an existing handler. Keep its admission slot
    // until reads drain, so repeated timeouts cannot accumulate unbounded work.
    void Promise.allSettled([...tasks]).then(() => {
      admission.active--;
      const remaining = (workspaces.get(workspace) ?? 1) - 1;
      if (remaining === 0) workspaces.delete(workspace);
      else workspaces.set(workspace, remaining);
      options.drained?.();
    });
  }
}
