import {
  actHash,
  canonicalActJson,
  findReferences,
  type GatewayPolicy,
  gatewayErrorText,
} from '@ocmgr/engine';
import type { z } from 'zod';
import { ExploreRateLimitError, ToolAccessError } from '../context.js';
import {
  type ExploreRequest,
  type ExploreResult,
  failure,
  SandboxStop,
} from '../explore/protocol.js';
import { runSandbox, type SandboxOptions } from '../explore/runner.js';
import type { ActInput, ActOutput, ActPlanEntry } from './protocol.js';

const SEARCH_SERVER_LIMIT = 20;
const SEARCH_MATCH_LIMIT = 50;

export class CatalogueLimitError extends ToolAccessError {
  constructor(message: string) {
    super('FORBIDDEN', message);
  }
}

export interface ActServer {
  id: string;
  slug: string;
  policy: GatewayPolicy;
  revision?: number;
  generation?: number;
}
export interface ActServices {
  authorize(): Promise<void>;
  read(request: ExploreRequest): Promise<unknown>;
  server(name: string): Promise<ActServer>;
  servers(limit: number): Promise<ActServer[]>;
  preview(
    server: ActServer,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{
    references: {
      path?: string;
      position?: { start: number; end: number };
      token?: string;
      memberRef: string;
      memberLabel: string;
      field: string;
      allowed: boolean;
      available: boolean;
      reason: string | null;
    }[];
    would_call: boolean;
    reason: string | null;
  }>;
  list(
    server: ActServer,
    check?: () => void,
    deadline?: number,
  ): Promise<{ name: string; description?: string; inputSchema: unknown }[]>;
  call(
    server: ActServer,
    tool: string,
    args: Record<string, unknown>,
    runKey: string,
    ordinal: number,
    beforeResolve: (server: ActServer) => Promise<void>,
    onResolved: (members: string[]) => void,
  ): Promise<unknown>;
}
type CanonicalEntry = {
  binding: string;
  ordinal: number;
  server: string;
  tool: string;
  references: {
    member?: string;
    token?: string;
    field: string;
    path?: string;
    position?: { start: number; end: number };
  }[];
};
export function canonicalPlanEntry(
  ordinal: number,
  server: ActServer,
  tool: string,
  args: unknown,
): CanonicalEntry {
  const refs = findReferences(args, server.policy.embed).map((ref) => ({
    ...(ref.memberId ? { member: ref.memberId } : ref.token ? { token: ref.token } : {}),
    field: ref.field,
    path: ref.path,
    ...(ref.position ? { position: ref.position } : {}),
  }));
  return {
    ordinal,
    binding: actHash([2, server.revision, server.generation, server.policy, args]),
    server: server.id,
    tool,
    references: [...new Map(refs.map((ref) => [canonicalActJson(ref), ref])).values()].sort(
      (a, b) => canonicalActJson(a).localeCompare(canonicalActJson(b)),
    ),
  };
}
function gatewayError(error: unknown) {
  const text = gatewayErrorText(error);
  const split = text.indexOf(':');
  return { code: text.slice(0, split), message: text.slice(split + 1).trim() };
}
/** What the vendor said, from the already redacted result a direct call returns whole. */
function upstreamErrorMessage(result: object) {
  const blocks = 'content' in result && Array.isArray(result.content) ? result.content : [];
  const said = blocks
    .flatMap((block) =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
    )
    .join(' ')
    .trim();
  return said
    ? `Upstream tool reported an error: ${said.length > 1000 ? `${said.slice(0, 1000)}…` : said}`
    : 'Upstream tool reported an error.';
}
/** Gateway operations are serialised in guest request order. */
export class ActExecution {
  readonly plan: z.infer<typeof ActPlanEntry>[] = [];
  readonly canonical: CanonicalEntry[] = [];
  readonly members = new Set<string>();
  readonly refusals = new Map<number, { code: string; message: string }>();
  readonly resolvedMembers = new Set<string>();
  gatewayCalls = 0;
  private planBytes = 2;
  threshold = Infinity;
  maxCalls = 100;
  maxMembers = 1000;
  stopped = false;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(
    readonly services: ActServices,
    readonly dry: boolean,
    readonly runKey: string,
    readonly deadline: number,
    readonly expected?: CanonicalEntry[],
    readonly confirmed = false,
    readonly reviewedRefusals?: ReadonlyMap<number, { code: string; message: string }>,
    readonly unavailableServers = new Map<string, { code: string; message: string }>(),
  ) {}
  checkTime() {
    if (this.stopped || Date.now() >= this.deadline)
      throw new SandboxStop('TIMEOUT', 'Act exceeded its 60s wall-clock limit');
  }
  dispatch = async (request: ExploreRequest): Promise<unknown> => {
    this.checkTime();
    if (!request.op.startsWith('gateway')) return this.services.read(request);
    const pending = this.chain.then(() => this.gateway(request));
    this.chain = pending.catch(() => {});
    return pending;
  };
  // Bound the entire discovery, including token refresh and all catalogue pages.
  private async searchServer(server: ActServer) {
    const deadline = Math.min(this.deadline, Date.now() + 10_000);
    const timeout = new Error('Discovery timed out');
    const check = () => {
      this.checkTime();
      if (Date.now() >= deadline) throw timeout;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.services.list(server, check, deadline),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout), deadline - Date.now());
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.checkTime();
    }
  }
  private async gateway(request: ExploreRequest) {
    try {
      this.checkTime();
      await this.services.authorize();
      if (request.op === 'gatewaySearch') {
        // Read one extra registration to detect a partial search without contacting it.
        const servers = request.server
          ? [await this.services.server(request.server)]
          : await this.services.servers(SEARCH_SERVER_LIMIT + 1);
        const query = request.name.toLowerCase();
        const found: { server: string; name: string; description: string }[] = [];
        // One vendor that is down or disconnected must not hide the others' tools.
        const unavailable: { server: string; code: string; message: string }[] = [];
        const answer = (truncated: boolean) => ({
          tools: found,
          truncated,
          ...(unavailable.length ? { unavailable } : {}),
        });
        for (const server of servers.slice(0, SEARCH_SERVER_LIMIT)) {
          // Leave further servers unqueried once the result is full.
          if (found.length === SEARCH_MATCH_LIMIT) return answer(true);
          this.checkTime();
          const previous = !request.server && this.unavailableServers.get(server.id);
          if (previous) {
            unavailable.push({ server: server.slug, ...previous });
            continue;
          }
          let tools: Awaited<ReturnType<ActServices['list']>>;
          try {
            tools = request.server
              ? await this.services.list(server, () => this.checkTime())
              : await this.searchServer(server);
          } catch (error) {
            if (
              request.server ||
              error instanceof SandboxStop ||
              (error instanceof ToolAccessError && !(error instanceof CatalogueLimitError)) ||
              error instanceof ExploreRateLimitError
            )
              throw error;
            const failure =
              error instanceof CatalogueLimitError
                ? { code: 'UPSTREAM', message: error.message }
                : gatewayError(error);
            if (this.dry) this.unavailableServers.set(server.id, failure);
            unavailable.push({ server: server.slug, ...failure });
            continue;
          }
          for (const tool of tools) {
            if (!`${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(query)) continue;
            if (found.length === SEARCH_MATCH_LIMIT) return answer(true);
            found.push({
              server: server.slug,
              name: tool.name,
              description: (tool.description ?? '').split('\n')[0]?.slice(0, 240) ?? '',
            });
          }
        }
        return answer(servers.length > SEARCH_SERVER_LIMIT);
      }
      if (!request.server)
        return {
          ok: false,
          error: { code: 'USAGE', message: 'A gateway server slug or id is required.' },
        };
      const server = await this.services.server(request.server);
      if (request.op === 'gatewayHelp') {
        const tool = (await this.services.list(server, () => this.checkTime())).find(
          (tool) => tool.name === request.name,
        );
        if (!tool)
          return { ok: false, error: { code: 'NOT_FOUND', message: 'Upstream tool not found.' } };
        return { ...tool, description: tool.description?.slice(0, 4000) };
      }
      if (!request.args || typeof request.args !== 'object' || Array.isArray(request.args))
        return {
          ok: false,
          error: { code: 'USAGE', message: 'Gateway arguments must be a JSON object.' },
        };
      const args = request.args as Record<string, unknown>;
      const ordinal = ++this.gatewayCalls;
      const entry = canonicalPlanEntry(ordinal, server, request.name, args);
      const proposed = new Set([
        ...this.members,
        ...entry.references.flatMap((ref) => (ref.member ? [ref.member] : [])),
      ]);
      const gate = async (current: ActServer) => {
        this.checkTime();
        await this.services.authorize();
        if (
          canonicalPlanEntry(ordinal, current, request.name as string, args).binding !==
          entry.binding
        )
          throw new SandboxStop('CONFLICT', 'Gateway policy changed during this run.');
        this.maxCalls = Math.min(this.maxCalls, current.policy.act_max_calls ?? 25);
        this.maxMembers = Math.min(this.maxMembers, current.policy.act_max_members ?? 100);
        this.threshold = Math.min(this.threshold, current.policy.require_plan_over);
        if (ordinal > this.maxCalls)
          throw new SandboxStop(
            'LIMIT',
            `Act gateway call budget ${this.maxCalls} exceeded at ordinal ${ordinal}.`,
          );
        if (proposed.size > this.maxMembers)
          throw new SandboxStop(
            'LIMIT',
            `Act distinct-member budget ${this.maxMembers} exceeded at ordinal ${ordinal}.`,
          );
        if (
          !this.dry &&
          this.confirmed &&
          canonicalActJson(this.expected?.find((call) => call.ordinal === ordinal)) !==
            canonicalActJson(entry)
        )
          throw new SandboxStop(
            'CONFLICT',
            `Act plan diverged at ordinal ${ordinal}; no call at or after it was forwarded.`,
          );
        if (!this.dry && !this.confirmed && this.threshold === 0)
          throw new SandboxStop(
            'FORBIDDEN',
            `${EVERY_RUN_PLAN} at ordinal ${ordinal}; dry-run and pass plan_hash.`,
          );
        if (!this.dry && !this.confirmed && proposed.size > this.threshold)
          throw new SandboxStop(
            'FORBIDDEN',
            `Act would resolve ${proposed.size} distinct members, exceeding require_plan_over ${this.threshold} at ordinal ${ordinal}; dry-run and pass plan_hash.`,
          );
      };
      await gate(server);
      if (this.dry) {
        const preview = await this.services.preview(server, request.name, args);
        const refusal = preview.reason ?? preview.references.find((ref) => ref.reason)?.reason;
        const planned: z.infer<typeof ActPlanEntry> = {
          ordinal,
          server: server.slug,
          tool: request.name,
          references: preview.references.map(
            ({ memberRef, memberLabel, field, path, position, token }) => ({
              ...(path ? { path } : {}),
              ...(position ? { position } : {}),
              ...(token ? { token } : {}),
              memberRef,
              memberLabel,
              field,
            }),
          ),
          wouldResolve: preview.would_call && entry.references.length > 0,
          ...(refusal ? { refusal } : {}),
        };
        this.planBytes += Buffer.byteLength(JSON.stringify(planned)) + 1;
        if (this.planBytes > 64 * 1024)
          throw new SandboxStop(
            'LIMIT',
            'Act plan exceeds its 64KiB byte budget; narrow the script.',
          );
        this.plan.push(planned);
        this.canonical.push(entry);
        if (!preview.would_call) {
          const error = {
            code:
              preview.reason || preview.references.some((ref) => !ref.allowed)
                ? 'FORBIDDEN'
                : 'CONFLICT',
            message: refusal ?? 'Gateway preview refused the call.',
          };
          this.refusals.set(ordinal, error);
          return { ok: false, error };
        }
        for (const id of proposed) this.members.add(id);
        return { ok: true, result: { dryRun: true } };
      }
      this.canonical.push(entry);
      const refused = this.reviewedRefusals?.get(ordinal);
      if (refused) return { ok: false, error: refused };
      const result = await this.services.call(
        server,
        request.name,
        args,
        this.runKey,
        ordinal,
        gate,
        (ids) => {
          for (const id of ids) this.resolvedMembers.add(id);
          for (const id of proposed) this.members.add(id);
        },
      );
      for (const id of proposed) this.members.add(id);
      if (result && typeof result === 'object' && 'isError' in result && result.isError === true)
        return {
          ok: false,
          error: { code: 'UPSTREAM', message: upstreamErrorMessage(result) },
        };
      return { ok: true, result };
    } catch (error) {
      if (error instanceof SandboxStop) {
        this.stopped = true;
        throw error;
      }
      if (error instanceof ToolAccessError || error instanceof ExploreRateLimitError)
        return {
          ok: false,
          error: {
            code: error instanceof ToolAccessError ? error.code : 'RATE_LIMITED',
            message: error.message,
          },
        };
      return { ok: false, error: gatewayError(error) };
    }
  }
}
/** A touched server with require_plan_over 0 reviews every run, members or not. */
const EVERY_RUN_PLAN =
  'Act calls a server whose policy requires a reviewed plan for every run (require_plan_over 0)';

// Checkpoint recovery clears truncated but retains the stop reason. A
// cooperative partial return has no reason and can proceed to execution.
function previewStopped(result: ExploreResult) {
  return Boolean(result.error || result.truncated || result.reason);
}

/** One wall deadline covers the implicit preview and execution. No unbounded plan cache. */
export async function executeAct(
  input: z.infer<typeof ActInput>,
  services: ActServices,
  options: SandboxOptions,
  runKey: string,
  onDrain?: (pending: Promise<void>) => void,
): Promise<z.infer<typeof ActOutput>> {
  const started = Date.now();
  const deadline = started + Math.min(options?.timeoutMs ?? 60_000, 60_000);
  const dry = new ActExecution(services, true, runKey, deadline);
  const run = async (execution: ActExecution, checkpoint: boolean) => {
    let drained!: () => void;
    const drain = new Promise<void>((resolve) => {
      drained = resolve;
    });
    const result = await runSandbox(input.code, execution.dispatch, {
      ...options,
      bindings: 'act',
      timeoutMs: deadline - Date.now(),
      ...(checkpoint ? {} : { onCheckpoint: () => {} }),
      drained,
    });
    execution.stopped = true;
    if (result.error?.code !== 'BUSY') {
      onDrain?.(drain);
      // A successful preview must release its sandbox before the real pass.
      // Timed-out operations retain admission while draining, without delaying the reply.
      if (execution.dry && !input.dry_run && !previewStopped(result)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const completed = await Promise.race([
          drain.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!completed)
          return {
            ...failure('TIMEOUT', 'Act exceeded its 60s wall-clock limit'),
            partial: true as const,
            reason: 'TIMEOUT',
          };
      }
    }
    return result.error && ['LIMIT', 'TIMEOUT', 'RESULT_TOO_LARGE'].includes(result.error.code)
      ? { ...result, partial: true as const, reason: result.error.code }
      : result;
  };
  const preview = await run(dry, !!input.dry_run);
  const hash = actHash([dry.canonical, [...dry.refusals.keys()]]);
  const stats = (result: typeof preview, execution: ActExecution) => ({
    ...result.stats,
    ms: Date.now() - started,
    gatewayCalls: execution.gatewayCalls,
    membersResolved: execution.resolvedMembers.size,
  });
  if (input.dry_run)
    return { ...preview, plan: dry.plan, plan_hash: hash, stats: stats(preview, dry) };
  if (previewStopped(preview)) {
    const report = stats(preview, dry);
    if (!preview.partial) return { ...preview, stats: report };
    // Implicit preview checkpoints never reach the continuation. Report the
    // same progress that resuming the real run will restore.
    const value = options?.resume ?? null;
    report.bytesOut = Buffer.byteLength(JSON.stringify({ value, logs: preview.logs }));
    return { ...preview, value, stats: report };
  }
  if (input.plan_hash && input.plan_hash !== hash) {
    const result = failure(
      'CONFLICT',
      'Act plan_hash does not match the current dry plan; dry-run again.',
    );
    return { ...result, stats: stats(result, dry) };
  }
  if (!input.plan_hash && dry.threshold === 0) {
    const result = failure('FORBIDDEN', `${EVERY_RUN_PLAN}; dry-run and pass plan_hash.`);
    return { ...result, stats: stats(result, dry) };
  }
  if (!input.plan_hash && dry.members.size > dry.threshold) {
    const result = failure(
      'FORBIDDEN',
      `Act would resolve ${dry.members.size} distinct members, exceeding require_plan_over ${dry.threshold}; dry-run and pass plan_hash.`,
    );
    return { ...result, stats: stats(result, dry) };
  }
  const real = new ActExecution(
    services,
    false,
    runKey,
    deadline,
    dry.canonical,
    !!input.plan_hash,
    input.plan_hash ? dry.refusals : undefined,
    dry.unavailableServers,
  );
  const result = await run(real, true);
  if (
    input.plan_hash &&
    !result.error &&
    !result.partial &&
    real.canonical.length < dry.canonical.length
  ) {
    const missing = dry.canonical.find(
      (entry) => !real.canonical.some((call) => call.ordinal === entry.ordinal),
    );
    return {
      ...result,
      partial: true,
      reason: 'CONFLICT',
      error: {
        code: 'CONFLICT',
        message: `Act ended before reviewed call at ordinal ${missing?.ordinal}. Earlier forwarded calls may have completed.`,
      },
      plan_hash: hash,
      stats: stats(result, real),
    };
  }
  return { ...result, plan_hash: hash, stats: stats(result, real) };
}
