import { isDeepStrictEqual } from 'node:util';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { type Actor, EPHEMERAL_REFERENCE_RE, MEMBER_REFERENCE_RE } from '@ocmgr/core';
import { lockWorkspace as lockGraph, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { BoundedMcpError, withBoundedMcpClient } from '@ocmgr/enrichment-mcp';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { actCallKey, readActJournal, writeActJournal } from './act-journal.js';
import { readCredentials } from './credentials.js';
import { RequestRefusedError } from './errors.js';
import { gatewayServerRow } from './gateway.js';
import { gatewayUpstreamToken } from './gateway-auth.js';
import {
  boundedCatalogue,
  protectedForwardArguments,
  validateProtectedCall,
} from './gateway-catalogue.js';
import { ephemeralRow, storeEphemeralReferences } from './gateway-ephemeral.js';
import { observeGateway } from './gateway-observation.js';
import {
  callGatewayPiece,
  checkPieceReferenceProps,
  gatewayPieceAction,
  gatewayPieceConnection,
  gatewayPieceFailureText,
  gatewayPieceMapping,
  prepareGatewayPiece,
} from './gateway-piece.js';
import { gatewayEmailMembers, redactGatewayResult } from './gateway-redact.js';
import {
  checkPolicy,
  checkResolvedBytes,
  findReferences,
  type GatewayReference,
  MAX_GATEWAY_RESOLVED_BYTES,
  parseGatewayPolicy,
  referenceReplacementKey,
  resolvedStringBytes,
  resolveReferences,
} from './gateway-resolve.js';

type ServerRow = typeof schema.gatewayServers.$inferSelect;
export async function gatewayServerBySlug(
  tx: TenantTx,
  slug: string,
  registration?: { id: string; generation: number },
) {
  const [row] = await tx
    .select()
    .from(schema.gatewayServers)
    .where(
      and(
        eq(schema.gatewayServers.slug, slug),
        registration && eq(schema.gatewayServers.id, registration.id),
        registration && eq(schema.gatewayServers.tokenVersion, registration.generation),
        isNull(schema.gatewayServers.deletedAt),
      ),
    );
  if (!row) throw new RequestRefusedError('NOT_FOUND', 'Gateway server not found.');
  return row;
}
export function requireGatewayConnected(row: ServerRow): void {
  if (row.status !== 'connected')
    throw new RequestRefusedError(
      'CONFLICT',
      `Gateway server status is ${row.status}. Run ocmgr gateway connect ${row.id} or reconnect in Settings.`,
    );
}
function sameServer(before: ServerRow, after: ServerRow): void {
  if (
    before.kind !== after.kind ||
    before.connectionId !== after.connectionId ||
    before.mapping !== after.mapping ||
    before.url !== after.url ||
    before.authMode !== after.authMode ||
    before.tokenVersion !== after.tokenVersion ||
    before.slug !== after.slug ||
    before.policyRevision !== after.policyRevision ||
    JSON.stringify(before.policy) !== JSON.stringify(after.policy)
  )
    throw new RequestRefusedError('CONFLICT', 'Gateway configuration changed; retry the call.');
  requireGatewayConnected(after);
}
export async function gatewayListTools(
  db: TenantDb,
  workspace: string,
  row: ServerRow,
  cursor?: string,
  deadline?: number,
) {
  requireGatewayConnected(row);
  if (row.kind === 'piece') {
    await db.tenant(workspace, async (tx) => {
      sameServer(row, await gatewayServerRow(tx, row.id));
      await gatewayPieceConnection(tx, row.connectionId as string, row.mapping as string);
    });
    if (cursor !== undefined)
      throw new RequestRefusedError('USAGE', 'Piece tools have no next page.');
    return {
      nextCursor: undefined,
      tools: gatewayPieceMapping(row.mapping as string).actions.map((a) => ({
        name: a.tool,
        description: `${a.description}\nArguments accept {{datum:…}} references.`,
        inputSchema: a.inputSchema,
      })),
    };
  }
  const token = await gatewayUpstreamToken(db, workspace, row.id, undefined, row);
  const timeoutMs = deadline === undefined ? 30_000 : Math.min(30_000, deadline - Date.now());
  if (timeoutMs <= 0) throw new BoundedMcpError('network');
  return withBoundedMcpClient(
    { url: row.url, auth: row.authMode },
    token,
    { clientName: 'datum-gateway', timeoutMs },
    async (client, signal) => {
      await db.tenant(workspace, async (tx) => sameServer(row, await gatewayServerRow(tx, row.id)));
      const result = await client.listTools(cursor === undefined ? {} : { cursor }, {
        signal,
        timeout: timeoutMs,
      });
      return {
        ...result,
        tools: result.tools.map((tool) => ({
          ...tool,
          description: `${tool.description ?? ''}\nArguments accept {{datum:…}} references.`.trim(),
        })),
      };
    },
  );
}
/** Measure the serialized expansion without allocating repeated resolved strings. */
export function checkGatewayArgumentBytes(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
): number {
  // Validate nesting and the per-call occurrence limit before walking replacements.
  findReferences(value, true);
  let resolvedBytes = 0;
  const measure = (item: unknown, path: string): number => {
    const whole = replacements.get(path);
    if (whole !== undefined) {
      const bytes = resolvedStringBytes(whole);
      resolvedBytes += bytes;
      checkResolvedBytes(resolvedBytes);
      return bytes + 2;
    }
    if (typeof item === 'string') {
      let bytes = Buffer.byteLength(JSON.stringify(item));
      for (const ref of findReferences(item, true)) {
        const replacement = replacements.get(referenceReplacementKey({ ...ref, path }));
        if (replacement === undefined || !ref.position) continue;
        const size = resolvedStringBytes(replacement);
        resolvedBytes += size;
        checkResolvedBytes(resolvedBytes);
        bytes += size - resolvedStringBytes(item.slice(ref.position.start, ref.position.end));
      }
      return bytes;
    }
    if (Array.isArray(item))
      return (
        2 +
        Math.max(0, item.length - 1) +
        item.reduce((sum, child, i) => sum + measure(child, `${path}/${i}`), 0)
      );
    if (item && typeof item === 'object') {
      const entries = Object.entries(item);
      return (
        2 +
        Math.max(0, entries.length - 1) +
        entries.reduce(
          (sum, [key, child]) =>
            sum +
            Buffer.byteLength(JSON.stringify(key)) +
            1 +
            measure(child, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`),
          0,
        )
      );
    }
    return Buffer.byteLength(JSON.stringify(item) ?? 'null');
  };
  const bytes = measure(value, '$');
  checkResolvedBytes(bytes);
  return bytes;
}

export function replaceGatewayArguments(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
): unknown {
  checkGatewayArgumentBytes(value, replacements);
  return rewriteGatewayArguments(value, replacements);
}

/** Rewrite validated whole-value or embedded occurrences; JSON Pointer paths are generated by findReferences. */
function rewriteGatewayArguments(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
  path = '$',
): unknown {
  if (replacements.has(path)) return replacements.get(path);
  if (typeof value === 'string') {
    const parts: string[] = [];
    let offset = 0;
    for (const ref of findReferences(value, true)) {
      const replacement = replacements.get(referenceReplacementKey({ ...ref, path }));
      if (replacement === undefined || !ref.position) continue;
      parts.push(value.slice(offset, ref.position.start), replacement);
      offset = ref.position.end;
    }
    parts.push(value.slice(offset));
    return parts.join('');
  }
  if (Array.isArray(value))
    return value.map((item, i) => rewriteGatewayArguments(item, replacements, `${path}/${i}`));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        rewriteGatewayArguments(
          item,
          replacements,
          `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
        ),
      ]),
    );
  return value;
}
async function typedReferences(tx: TenantTx, server: string, refs: readonly GatewayReference[]) {
  const typed: GatewayReference[] = [];
  const kinds = new Map<string, 'email' | 'phone'>();
  for (const ref of refs) {
    if (!ref.token) {
      typed.push(ref);
      continue;
    }
    const kind = kinds.get(ref.token) ?? (await ephemeralRow(tx, server, ref.token)).kind;
    kinds.set(ref.token, kind);
    typed.push({ ...ref, field: kind });
  }
  return typed;
}
async function erasureEpoch(tx: TenantTx): Promise<string> {
  const [row] = (
    await tx.execute<{ epoch: string }>(
      sql`select count(*)::text as epoch from audit_events where action='member.redacted'`,
    )
  ).rows;
  return row?.epoch ?? '0';
}
async function withGatewayGuard<T>(
  db: TenantDb,
  workspace: string,
  run: (guard: TenantTx) => Promise<T>,
): Promise<T> {
  if (!db.gatewayGuard) return db.tenant(workspace, run);
  const result = await db.gatewayGuard(workspace, run);
  if (result === null)
    throw new RequestRefusedError(
      'CONFLICT',
      'Gateway database capacity unavailable; retry the call.',
    );
  return result;
}
export async function gatewayCallTool(
  db: TenantDb,
  workspace: string,
  server: ServerRow,
  tool: string,
  args: Record<string, unknown>,
  actor: Actor,
  act?: {
    runKey: string;
    ordinal: number;
    beforeResolve?: (server: ServerRow) => Promise<void>;
    onResolved?: (members: string[]) => void;
  },
  runId?: string,
) {
  return observeGateway(
    db,
    workspace,
    actor,
    runId,
    server.id,
    tool,
    act ? actCallKey(act.runKey, act.ordinal, server.id, tool, args) : undefined,
    async (onForward) => {
      if (Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024)
        throw new RequestRefusedError('USAGE', 'Gateway arguments exceed 1 MiB.');
      const refs = findReferences(args, parseGatewayPolicy(server.policy).embed);
      const byteBudget =
        MAX_GATEWAY_RESOLVED_BYTES -
        checkGatewayArgumentBytes(
          args,
          new Map(refs.map((ref) => [referenceReplacementKey(ref), ''])),
        );
      if (!act && parseGatewayPolicy(server.policy).act_only)
        throw new RequestRefusedError(
          'FORBIDDEN',
          'Gateway policy act_only requires this tool to be called through act.',
        );
      checkPolicy(parseGatewayPolicy(server.policy), tool, refs);
      const pieceAction =
        server.kind === 'piece' ? gatewayPieceAction(server, tool, args) : undefined;
      if (pieceAction)
        checkPieceReferenceProps(
          pieceAction,
          refs.filter((r) => !r.token),
        );
      const callKey = act ? actCallKey(act.runKey, act.ordinal, server.id, tool, args) : undefined;
      const replayCurrent = async (tx: TenantTx, key: string) => {
        // Only a completed call needs replay authorization. A cache miss takes the
        // graph lock later, after sizing the arguments it will actually forward.
        const {
          rows: [journal],
        } = await tx.execute<{ present: boolean }>(
          sql`select exists(select 1 from ${schema.actJournal} where call_key = ${key}) as present`,
        );
        if (!journal?.present) return undefined;
        await lockGraph(tx, 'exclusive', 'gateway.call.replay');
        const current = await gatewayServerRow(tx, server.id, 'share');
        sameServer(server, current);
        const typed = await typedReferences(tx, server.id, refs);
        checkPolicy(parseGatewayPolicy(current.policy), tool, typed);
        if (pieceAction) checkPieceReferenceProps(pieceAction, typed);
        await act?.beforeResolve?.(current);
        return readActJournal(tx, key, current.tokenVersion);
      };
      if (callKey) {
        const replay = await withGatewayGuard(db, workspace, (tx) => replayCurrent(tx, callKey));
        if (replay) return CallToolResultSchema.parse(replay.result);
      }
      // Refresh credentials before taking the server SHARE lock: refresh writes that row.
      const preparedPiece =
        server.kind === 'piece' ? await prepareGatewayPiece(db, workspace, server) : undefined;
      const token =
        server.kind === 'piece'
          ? undefined
          : await gatewayUpstreamToken(db, workspace, server.id, undefined, server);
      return withGatewayGuard(db, workspace, async (guard) => {
        const locked = await gatewayServerRow(guard, server.id);
        sameServer(server, locked);
        await act?.beforeResolve?.(locked);
        checkPolicy(parseGatewayPolicy(locked.policy), tool, refs);
        if (callKey) {
          // Cross-process replay fence; the key contains no resolved values.
          await guard.execute(sql`select pg_advisory_xact_lock(20261119, hashtext(${callKey}))`);
          // Recheck after the wait. Release the graph/server locks before the
          // independent audit transaction, retaining the earlier journal fence.
          await guard.execute(sql`savepoint gateway_replay`);
          const replay = await replayCurrent(guard, callKey);
          if (replay) return CallToolResultSchema.parse(replay.result);
          await guard.execute(sql`rollback to savepoint gateway_replay`);
          await guard.execute(sql`release savepoint gateway_replay`);
        }
        checkPolicy(parseGatewayPolicy(server.policy), tool, refs);
        const resolved = await db.tenant(workspace, async (tx) => {
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await lockVault(tx, 'shared');
          const result = await resolveReferences(
            tx,
            refs,
            server.id,
            parseGatewayPolicy(server.policy),
            tool,
            byteBudget,
          );
          const current = await gatewayServerRow(tx, server.id, 'share');
          sameServer(server, current);
          checkPolicy(parseGatewayPolicy(current.policy), tool, refs);
          if (pieceAction) {
            const typed = refs.map((ref) =>
              ref.token
                ? {
                    ...ref,
                    field:
                      result.ephemeral.find((entry) => entry.token === ref.token)?.kind ??
                      ref.field,
                  }
                : ref,
            );
            checkPieceReferenceProps(pieceAction, typed);
          }
          checkGatewayArgumentBytes(args, result.replacements);
          if (refs.length) {
            const fields = new Map<string, Set<string>>();
            for (const item of result.injected) {
              if (!item.memberId) continue;
              const set = fields.get(item.memberId) ?? new Set<string>();
              set.add(item.field);
              fields.set(item.memberId, set);
            }
            await tx.insert(schema.auditEvents).values({
              actorType: actor.type,
              actorId: actor.id ?? null,
              action: 'member.fields_resolved',
              subjects: {
                serverId: server.id,
                memberIds: [...fields.keys()],
                requestedMemberIds: result.members
                  .filter((m) => m.requested !== m.resolved)
                  .map((m) => m.requested),
              },
              after: {
                members: [...fields].map(([memberId, values]) => ({
                  memberId,
                  fields: [...values].sort(),
                })),
                references: result.members,
                ephemeral: result.ephemeral,
                serverId: server.id,
                serverSlug: server.slug,
                tool,
                surface: act ? 'act' : 'mcp_gateway',
              },
            });
          }
          return { ...result, erasureEpoch: await erasureEpoch(tx) };
        });
        act?.onResolved?.([
          ...new Set(resolved.injected.flatMap((item) => (item.memberId ? [item.memberId] : []))),
        ]);
        // Keep the journal advisory fence through redaction, but take configuration
        // row locks only around forwarding. Rollback this read-only savepoint after
        // I/O to release them before taking the vault lock: credential rotation takes
        // vault then rows, so rows then vault would deadlock across two transactions.
        await guard.execute(sql`savepoint gateway_forward`);
        // Connection edits fence their gateways in connection-then-server order.
        if (preparedPiece) {
          const [connection] = await guard
            .select()
            .from(schema.connections)
            .where(eq(schema.connections.id, preparedPiece.loaded.connection.id))
            .for('share');
          const previous = preparedPiece.loaded.connection;
          if (
            connection?.status !== 'active' ||
            !isDeepStrictEqual(connection.config, previous.config) ||
            !isDeepStrictEqual(await readCredentials(guard, connection.id), preparedPiece.snapshot)
          )
            throw new RequestRefusedError('CONFLICT', 'Piece connection changed; retry the call.');
        }
        sameServer(server, await gatewayServerRow(guard, server.id, 'share'));
        await act?.beforeResolve?.(locked);
        // The audit is committed before protocol setup or resolved call bytes leave.
        const policy = parseGatewayPolicy(server.policy);
        if (pieceAction && policy.version === 2)
          validateProtectedCall(
            policy,
            server.tokenVersion,
            tool,
            pieceAction.inputSchema,
            replaceGatewayArguments(args, resolved.replacements),
          );
        if (pieceAction && preparedPiece) onForward();
        const response =
          pieceAction && preparedPiece
            ? await callGatewayPiece(
                server,
                pieceAction,
                replaceGatewayArguments(args, resolved.replacements) as Record<string, unknown>,
                preparedPiece,
              )
            : await withBoundedMcpClient(
                { url: server.url, auth: server.authMode },
                token ?? '',
                { clientName: 'datum-gateway' },
                async (client, signal) => {
                  sameServer(server, await gatewayServerRow(guard, server.id));
                  let forwarded = args;
                  if (policy.version === 2) {
                    const live = await boundedCatalogue((cursor) =>
                      client.listTools(cursor ? { cursor } : {}, { signal, timeout: 30000 }),
                    );
                    const definition = live.get(tool);
                    if (!definition)
                      throw new RequestRefusedError('FORBIDDEN', 'Action no longer available.');
                    forwarded = protectedForwardArguments(
                      policy,
                      server.tokenVersion,
                      tool,
                      definition.inputSchema,
                      args,
                      (value) => replaceGatewayArguments(value, resolved.replacements),
                      callKey,
                    );
                  } else if (callKey) {
                    // Live vendor schema, never part of Datum tools/list. Bound pagination.
                    let cursor: string | undefined;
                    for (let page = 0; page < 10; page++) {
                      const listed = await client.listTools(cursor ? { cursor } : {}, {
                        signal,
                        timeout: 30000,
                      });
                      const definition = listed.tools.find((item) => item.name === tool);
                      if (definition) {
                        const properties = definition.inputSchema.properties ?? {};
                        const key = ['idempotency_key', 'idempotencyKey'].find((key) => {
                          const property = properties[key];
                          return (
                            property &&
                            typeof property === 'object' &&
                            'type' in property &&
                            property.type === 'string'
                          );
                        });
                        if (key && !Object.hasOwn(args, key))
                          forwarded = { ...args, [key]: callKey };
                        break;
                      }
                      cursor = listed.nextCursor;
                      if (!cursor) break;
                    }
                  }
                  await act?.beforeResolve?.(locked);
                  onForward();
                  return client.callTool(
                    {
                      name: tool,
                      arguments: replaceGatewayArguments(
                        forwarded,
                        resolved.replacements,
                      ) as Record<string, unknown>,
                    },
                    undefined,
                    { signal, timeout: 30000 },
                  );
                },
              );
        await guard.execute(sql`rollback to savepoint gateway_forward`);
        await guard.execute(sql`release savepoint gateway_forward`);
        const members = new Set([
          ...refs.flatMap((r) => (r.memberId ? [r.memberId] : [])),
          ...resolved.injected.flatMap((r) => (r.memberId ? [r.memberId] : [])),
        ]);
        const redacted = await db.tenant(workspace, async (tx) => {
          // Erasure takes vault then graph. Refuse a response crossing any erasure in this workspace:
          // source observations may already be gone, so an unknown echo cannot be classified safely.
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await lockVault(tx, 'shared');
          await lockGraph(tx, 'exclusive', 'gateway.call.redact');
          if ((await erasureEpoch(tx)) !== resolved.erasureEpoch)
            throw new RequestRefusedError(
              'CONFLICT',
              'Member erasure occurred during the gateway call; response withheld.',
            );
          return redactGatewayResult(
            response,
            resolved.injected,
            async (keys) => {
              const found = await gatewayEmailMembers(tx, keys);
              for (const id of found.values()) if (id) members.add(id);
              return found;
            },
            (values) => storeEphemeralReferences(tx, server, values),
          );
        });
        const serialized = JSON.stringify(redacted);
        if (Buffer.byteLength(serialized) > 1024 * 1024)
          throw new RequestRefusedError('CONFLICT', 'Redacted gateway response exceeds 1 MiB.');
        if (callKey && act) {
          // Vendors can return an existing reference as text or a property name.
          // Record those subjects as well as values actually resolved for the call.
          const tokens = new Set(resolved.ephemeral.map(({ token }) => token));
          for (const [reference] of serialized.matchAll(/\{\{datum:[^{}]{1,240}\}\}/gi)) {
            const token = EPHEMERAL_REFERENCE_RE.exec(reference)?.[1];
            if (token) tokens.add(token);
            const member = MEMBER_REFERENCE_RE.exec(reference)?.[1];
            if (member) members.add(member.toLowerCase());
          }
          const retained = await db.tenant(workspace, async (tx) => {
            await lockGraph(tx, 'exclusive', 'gateway.call.journal');
            const erased = (await erasureEpoch(tx)) !== resolved.erasureEpoch;
            return writeActJournal(tx, {
              runKey: act.runKey,
              ordinal: act.ordinal,
              callKey,
              serverId: server.id,
              serverGeneration: server.tokenVersion,
              tool,
              memberIds: [...members],
              ephemeralTokens: [...tokens],
              result: erased ? null : redacted,
            });
          });
          if (!retained)
            throw new RequestRefusedError('CONFLICT', 'Member was erased during the call.');
        }
        return redacted;
      });
    },
  );
}
/** Only locally constructed diagnostics cross this boundary; provider bodies/messages never do. */
export function gatewayErrorText(error: unknown): string {
  if (error instanceof RequestRefusedError) return `${error.code}: ${error.message}`;
  if (error instanceof BoundedMcpError)
    return `UPSTREAM: ${error.reason}${error.status ? ` (HTTP ${error.status})` : ''}.`;
  if (error instanceof Error && error.name === 'MemberErasedError')
    return 'CONFLICT: Member was erased; the reference cannot be resolved.';
  if (
    error instanceof Error &&
    ['MemberNotFoundError', 'UnrecoverableMemberReferenceError'].includes(error.name)
  )
    return 'CONFLICT: Member reference is unavailable.';
  if (error instanceof Error && error.name === 'OAuthClientError')
    return 'AUTH: Gateway authorization failed; run ocmgr gateway connect or reconnect in Settings.';
  const piece = gatewayPieceFailureText(error);
  if (piece) return piece;
  return 'UPSTREAM: Gateway request failed; no upstream error body is exposed.';
}
