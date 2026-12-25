import { isDeepStrictEqual } from 'node:util';
import {
  lockWorkspace as lockGraph,
  readUsageLimit,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import {
  AMPLITUDE_CREDENTIAL_ERROR,
  analyticsNotice,
  assertPieceEgress,
  describeSinkPropertyProblems,
  invokeSinkAction,
  missingSinkScopes,
  runSinkLiveCheck,
  SEGMENT_NO_DELETION_TOKEN,
  type SinkAction,
  SinkLiveCheckOptions,
  type SinkMapping,
  type SinkSubjectKind,
  salesforceKeyFieldIsUsable,
  sinkPropertyProblems,
  supportsWarehouseMergeMarker,
  validateWarehouseSinkConfig,
} from '@ocmgr/pieces-host';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { updateConnection } from '../connections.js';
import { readCredentials, readCredentialsForUpdate } from '../credentials.js';
import {
  RequestRefusedError,
  SinkConnectionError,
  SinkNotVerifiedError,
  SinkTestCooldownError,
} from '../errors.js';
import { idempotentPost } from '../idempotency.js';

import { resolveMemberId } from '../member-resolution.js';

import { resolveSinkRef, sharedTableSubjects, sinkRow } from './configuration.js';
import { deliverSink, type SinkDeliveryOutcome } from './delivery.js';
import {
  invokeSinkWithRefresh,
  loadSink,
  pieceContext,
  recordSinkAudit,
  resolveOrganisationRef,
  type SinkRuntime,
} from './runtime.js';
import {
  connections,
  deterministicId,
  erasureRepairHoldSql,
  SINK_APP_CREDENTIALS_ERROR,
  SINK_SHARED_TABLE_ERROR,
  SINK_TEST_COOLDOWN_SECONDS,
  SINK_UNVERIFIED_ERROR,
  sinkDeliveries,
  sinks,
} from './shared.js';

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

export interface VerifySinkResult {
  ok: boolean;
  message: string;
  details: {
    mapping: string;
    piece: string;
    keyProperty: string;
    created?: boolean;
    hint?: string;
    /** No request was made, because the worker was busy: the same verify may simply run again. */
    retryable?: boolean;
    /**
     * What `verify` created and recorded on the connection because it named
     * none: a Google Sheets spreadsheet on a `drive.file` grant.
     */
    provisioned?: { configKey: string; id: string; url?: string };
    /** Scopes this sink needs that the connection's grant does not hold. */
    missingScopes?: string[];
    /** Properties a delivery writes that the far side lacks or types otherwise. */
    missingProperties?: string[];
  };
}

/**
 * Does the far side have the key property, and can we make it if not?
 *
 * This is the whole of what stands between a sink and a CRM with one contact per
 * event. The sequence is: ask; if it is there, done; if the mapping can create
 * it, create it and ask again; otherwise refuse with the mapping's own hint,
 * which names what a person has to click.
 *
 * A refusal is `ok: false` and **not** an exception: "this HubSpot account will
 * not let the app create properties" is a fact about somebody's account, and a
 * stack trace is the wrong way to say it.
 */
export async function verifySink(
  db: TenantDb,
  workspaceId: string,
  sinkId: string,
  runtime: SinkRuntime,
): Promise<VerifySinkResult> {
  const now = runtime.now ?? (() => new Date());
  const { loaded, subjects } = await db.tenant(workspaceId, async (tx) => {
    const loaded = await loadSink(tx, sinkId, runtime);
    return {
      loaded,
      subjects: await sharedTableSubjects(tx, loaded.connection.id, loaded.sink.subject),
    };
  });
  sinkId = loaded.sink.id;
  const provision = loaded.mapping.sink.provision;
  validateWarehouseSinkConfig(
    loaded.mapping.sink.piece,
    loaded.connection.config,
    loaded.connection.id,
    subjects,
    { provisionable: provision !== undefined },
  );
  // Even a mapping with no remote check must be runnable under this egress policy.
  assertPieceEgress(loaded.piece.piece);
  const details = {
    mapping: loaded.mapping.id,
    piece: loaded.mapping.sink.piece,
    keyProperty: loaded.mapping.sink.key_property,
  };
  const markMerges =
    supportsWarehouseMergeMarker(loaded.mapping) && loaded.sink.config.mark_merges === true;
  let check: SinkAction | undefined = loaded.mapping.sink.key_property_check;
  if (markMerges && loaded.mapping.id === 'snowflake') {
    const columns = Object.fromEntries(
      [...loaded.mapping.fields.map((f) => f.to), 'version', 'redacted', 'merged'].map((key) => [
        key,
        null,
      ]),
    );
    check = {
      ...loaded.mapping.sink.actions.upsert,
      body: { ocmgr_check: true, match_column: 'member_id', table_column_values: columns },
    };
  }
  let snapshot: Record<string, string> | undefined;
  const ctx =
    check === undefined
      ? undefined
      : await pieceContext(db, workspaceId, loaded, runtime, now, {
          onSnapshot: (stored) => {
            snapshot = stored;
          },
        });
  if (check === undefined)
    snapshot = await db.tenant(workspaceId, (tx) => readCredentials(tx, loaded.connection.id));
  const save = (patch: { verifiedAt: Date | null; lastError: string | null }) =>
    db.tenant(workspaceId, async (tx) => {
      // Vault and row held through the comparison and write: a replacement or a
      // refresh that moved the account cannot land between them.
      const currentCredentials = await readCredentialsForUpdate(tx, loaded.connection.id);
      const [current] = await tx
        .select()
        .from(connections)
        .where(eq(connections.id, loaded.connection.id));
      if (
        !current ||
        snapshot === undefined ||
        !isDeepStrictEqual(current.config, loaded.connection.config) ||
        !isDeepStrictEqual(currentCredentials, snapshot)
      )
        throw new SinkConnectionError(
          'The connection changed during verification. Retry sink verify.',
        );
      const saved = await tx
        .update(sinks)
        .set({ ...patch, updatedAt: now() })
        .where(
          and(
            eq(sinks.id, sinkId),
            supportsWarehouseMergeMarker(loaded.mapping)
              ? eq(sinks.config, loaded.sink.config)
              : undefined,
          ),
        )
        .returning({ id: sinks.id });
      if (!saved.length)
        throw new SinkConnectionError('The sink changed during verification. Retry sink verify.');
      // A manually recovered file completes an uncertain provisioning attempt
      // only after the grant has actually reached and verified that file.
      if (patch.verifiedAt !== null && provision !== undefined) {
        const id = current.config[provision.config_key];
        if (typeof id === 'string')
          await tx
            .update(schema.pieceStore)
            .set({ value: { state: 'complete', id } })
            .where(
              and(
                eq(schema.pieceStore.connectionId, current.id),
                eq(schema.pieceStore.key, `ocmgr:provision:${provision.config_key}`),
              ),
            );
      }
      // Writes parked while the sink was unverified go at the next sweep,
      // rather than whenever their doubled wait would have run out.
      if (patch.verifiedAt !== null) {
        await tx
          .update(sinkDeliveries)
          .set({ nextAttemptAt: null, lastError: null, updatedAt: now() })
          .where(
            and(
              eq(sinkDeliveries.sinkId, sinkId),
              eq(sinkDeliveries.status, 'pending'),
              inArray(sinkDeliveries.lastError, [
                SINK_UNVERIFIED_ERROR,
                AMPLITUDE_CREDENTIAL_ERROR,
                SINK_APP_CREDENTIALS_ERROR,
                // This verify passed the shared-table check for this sink.
                SINK_SHARED_TABLE_ERROR,
              ]),
            ),
          );
        // Verification makes cleanup due. Keep the reason until delivery so
        // it stays visible, closable and subject to the sweep's held limit.
        await tx
          .update(sinkDeliveries)
          .set({ nextAttemptAt: null })
          .where(
            and(
              eq(sinkDeliveries.sinkId, sinkId),
              eq(sinkDeliveries.status, 'pending'),
              inArray(sinkDeliveries.action, ['redact', 'dissolve']),
              isNotNull(sinkDeliveries.nextAttemptAt),
              or(
                erasureRepairHoldSql,
                loaded.mapping.id === 'segment' && ctx?.credentials.publicApiToken?.trim()
                  ? eq(sinkDeliveries.lastError, SEGMENT_NO_DELETION_TOKEN)
                  : undefined,
              ),
            ),
          );
      }
    });

  let created = false;
  let provisioned: { configKey: string; id: string; url?: string } | undefined;
  const audit = (ok: boolean, detail: Record<string, unknown>) =>
    recordSinkAudit(
      db,
      workspaceId,
      {
        action: 'sink.verified',
        actor: runtime.actor,
        subjects: {
          sinkId,
          mapping: loaded.mapping.id,
          connectionId: loaded.connection.id,
          piece: loaded.mapping.sink.piece,
          keyProperty: loaded.mapping.sink.key_property,
        },
        after: {
          ok,
          created,
          ...(provisioned === undefined
            ? {}
            : { provisioned: { configKey: provisioned.configKey, id: provisioned.id } }),
          ...detail,
        },
        now: now(),
      },
      runtime.log,
    );

  /*
   * The grant first: HubSpot's write and schema scopes are
   * optional, so a connection made for reading has none of them, and every
   * call below would be a 403 that says less than this does. Read off the grant
   * the token response recorded; a grant that recorded no scope is not guessed
   * at, and the far side's own answer stands.
   */
  const missingScopes = missingSinkScopes(loaded.mapping, snapshot);
  if (missingScopes !== undefined && missingScopes.length > 0) {
    const reason =
      `This connection's grant is missing ${missingScopes.join(', ')}, which this sink needs ` +
      'to write. Reconnect it and grant them: `ocmgr connection connect ' +
      `${loaded.connection.id} --for sinks\` prints the authorization link (in the web UI, Authorise for sinks ` +
      'on the sink form or the connection’s Settings tab); the OAuth app must offer them as ' +
      'optional scopes. Then run ' +
      '`ocmgr sink verify` again.';
    await save({ lastError: reason, verifiedAt: null });
    await audit(false, { reason, missingScopes });
    return { ok: false, message: reason, details: { ...details, hint: reason, missingScopes } };
  }

  if (check === undefined) {
    // A warehouse sink has no properties to create; the table is the operator's.
    // No audit row either: nothing reached the far side, and a trail of calls
    // that were never made is the noise that hides the ones that were.
    await save({ verifiedAt: now(), lastError: null });
    if (loaded.mapping.sink.piece === '@activepieces/piece-amazon-s3')
      return {
        ok: true,
        message:
          'S3 bucket name, region format and prefix checked. Write access is untested. Confirm a disposable record arrives in the bucket.',
        details,
      };
    return { ok: true, message: 'This mapping declares no key property to check.', details };
  }
  if (ctx === undefined) throw new SinkConnectionError('Missing verification context');
  // Nothing reached the far side, so nothing about the sink has been learned:
  // leave its verification and last error alone, and write no audit row.
  const busy = (reason: string): VerifySinkResult => ({
    ok: false,
    message: reason,
    details: { ...details, hint: 'Run sink verify again shortly.', retryable: true },
  });
  const invocation = {
    sink: loaded.mapping,
    piece: loaded.piece,
    tokens: {},
    verifyMergeMarker: markMerges,
    runtime,
  };
  /*
   * Claim provisioning under the connection lock, then COMMIT the marker before
   * the external request. A transaction held over HTTP would serialize callers
   * but lose the claim on a crash, letting the next verify create a second file.
   * Keep the returned id before updating config so a retry can resume that write.
   * An unknown remote outcome needs the operator to recover the file id in Drive;
   * it must never turn an automatic retry into another spreadsheet.
   */
  if (
    provision !== undefined &&
    (loaded.connection.config[provision.config_key] ?? null) === null
  ) {
    const key = `ocmgr:provision:${provision.config_key}`;
    const claim = await db.tenant(workspaceId, async (tx) => {
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockWorkspace(tx, 'shared');
      const [current] = await tx
        .select()
        .from(connections)
        .where(eq(connections.id, loaded.connection.id))
        .for('update');
      if (!current || !isDeepStrictEqual(await readCredentials(tx, current.id), snapshot))
        throw new SinkConnectionError(
          'The connection changed during verification. Retry sink verify.',
        );
      const id = current.config[provision.config_key];
      if (typeof id === 'string' && id) return { id, config: current.config };
      if (!isDeepStrictEqual(current.config, loaded.connection.config))
        throw new SinkConnectionError(
          'The connection changed during verification. Retry sink verify.',
        );
      const [record] = await tx
        .select()
        .from(schema.pieceStore)
        .where(and(eq(schema.pieceStore.connectionId, current.id), eq(schema.pieceStore.key, key)));
      const state = record?.value as { state?: string; id?: string } | undefined;
      if (state?.id && state.state !== 'complete') return { id: state.id };
      if (record && state?.state !== 'complete' && state?.state !== 'released')
        return { blocked: true };
      const value = { state: 'provisioning', startedAt: now().toISOString() };
      await tx
        .insert(schema.pieceStore)
        .values({ connectionId: current.id, key, value })
        .onConflictDoUpdate({
          target: [
            schema.pieceStore.workspaceId,
            schema.pieceStore.connectionId,
            schema.pieceStore.key,
          ],
          set: { value },
        });
      return { claimed: true };
    });
    if ('blocked' in claim) {
      const reason = `Spreadsheet provisioning is in progress or was interrupted. Wait for the other verify; if it was interrupted, find Datum community in the connecting account's Drive and resume with ocmgr connection update ${loaded.connection.id} --config '{"spreadsheet_id":"<existing-file-id>"}', then verify again. No second file will be created.`;
      return { ok: false, message: reason, details: { ...details, hint: reason } };
    }
    let id = 'id' in claim ? claim.id : undefined;
    let url: string | undefined;
    if ('claimed' in claim) {
      const made = await invokeSinkAction(ctx, { ...invocation, action: provision.action });
      // `paced` means no request left this process, so there is no file to look
      // for and the claim is worth nothing. `ocmgr_app` cannot delete a piece_store
      // row (migration 0065), so the marker is released in place.
      if (made.status === 'retry' && made.paced) {
        await db.tenant(workspaceId, async (tx) => {
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await lockWorkspace(tx, 'shared');
          await tx
            .update(schema.pieceStore)
            .set({ value: { state: 'released' } })
            .where(
              and(
                eq(schema.pieceStore.connectionId, loaded.connection.id),
                eq(schema.pieceStore.key, key),
              ),
            );
        });
        return busy(made.reason);
      }
      if (made.status !== 'ok' || made.farId === undefined) {
        const reason =
          'Spreadsheet provisioning did not return a usable id. The provisioning record is retained: inspect the connecting account’s Drive before retrying; set spreadsheet_id to the existing file to resume without creating another.';
        await save({ lastError: reason, verifiedAt: null });
        await audit(false, { reason });
        return { ok: false, message: reason, details: { ...details, hint: reason } };
      }
      id = made.farId;
      const body = (made.response as { body?: { url?: unknown } } | undefined)?.body;
      if (typeof body?.url === 'string') url = body.url;
      await db.tenant(workspaceId, async (tx) => {
        // Vault fence shared: only excludes erasure and rotation (ADR 0053).
        await lockWorkspace(tx, 'shared');
        await tx
          .update(schema.pieceStore)
          .set({ value: { state: 'created', id } })
          .where(
            and(
              eq(schema.pieceStore.connectionId, loaded.connection.id),
              eq(schema.pieceStore.key, key),
            ),
          );
      });
    }
    if (!id) throw new SinkConnectionError('Missing provisioned spreadsheet id.');
    const before = loaded.connection.config;
    const after =
      'config' in claim
        ? claim.config
        : await db.tenant(workspaceId, async (tx) => {
            // Vault fence shared: only excludes erasure and rotation (ADR 0053).
            await lockWorkspace(tx, 'shared');
            await lockGraph(tx, 'exclusive', 'sink.verify');
            const [current] = await tx
              .select({ config: connections.config })
              .from(connections)
              .where(eq(connections.id, loaded.connection.id))
              .for('update');
            if (
              !current ||
              !isDeepStrictEqual(current.config, before) ||
              !isDeepStrictEqual(await readCredentials(tx, loaded.connection.id), snapshot)
            )
              throw new SinkConnectionError(
                'The connection changed during verification. Retry sink verify.',
              );
            const updated = await updateConnection(tx, {
              connectionId: loaded.connection.id,
              config: { [provision.config_key]: id },
              connectorFor: runtime.connectorFor,
              now,
              ...(runtime.actor !== undefined ? { actor: runtime.actor } : {}),
            });
            await tx
              .update(schema.pieceStore)
              .set({ value: { state: 'complete', id } })
              .where(
                and(
                  eq(schema.pieceStore.connectionId, loaded.connection.id),
                  eq(schema.pieceStore.key, key),
                ),
              );
            return updated.config;
          });
    loaded.connection.config = after;
    ctx.config = { ...ctx.config, [provision.config_key]: id };
    provisioned = { configKey: provision.config_key, id, ...(url ? { url } : {}) };
  }
  let outcome = await invokeSinkWithRefresh(
    ctx,
    { ...invocation, action: check },
    (rejectedCredentials) =>
      pieceContext(db, workspaceId, loaded, runtime, now, {
        rejectedCredentials,
        onSnapshot: (stored) => {
          snapshot = stored;
        },
      }),
  );
  if (outcome.status === 'retry' && outcome.paced && !outcome.credentialRefused)
    return busy(outcome.reason);
  if (loaded.mapping.sink.kind === 'analytics') {
    const ok = outcome.status === 'ok';
    const message = ok
      ? (analyticsNotice(outcome) ??
        `${loaded.mapping.title} read-only credential check passed; no user created. See connector setup for what this proves.`)
      : `${loaded.mapping.title} credentials could not be verified. Check region and credentials in connector setup.`;
    await save({ verifiedAt: ok ? now() : null, lastError: ok ? null : message });
    await audit(ok, { message });
    return { ok, message, details: { ...details, ...(ok ? {} : { hint: message }) } };
  }
  if (outcome.status === 'skipped' && outcome.code === 404) {
    const create = loaded.mapping.sink.key_property_create;
    if (create !== undefined) {
      const made = await invokeSinkAction(ctx, { ...invocation, action: create });
      if (made.status === 'retry' && made.paced) return busy(made.reason);
      created = made.status === 'ok';
      if (created) outcome = await invokeSinkAction(ctx, { ...invocation, action: check });
      if (outcome.status === 'retry' && outcome.paced) return busy(outcome.reason);
    }
  }
  /*
   * After the creation, not before it.
   *
   * A mapping's `key_property_create` can create a unique property. Check the
   * final answer so verification judges the resulting schema, including any
   * property it just created, consistently with a later verify.
   */
  if (outcome.status === 'ok' && !keyFieldIsUsable(outcome.response, loaded.mapping)) {
    const reason = `The key field ${loaded.mapping.sink.key_property} must be a unique text property (and an External ID in Salesforce). Create or correct it, then verify again.`;
    await save({ lastError: reason, verifiedAt: null });
    await audit(false, { reason });
    return { ok: false, message: reason, details: { ...details, hint: reason } };
  }
  if (outcome.status !== 'ok') {
    const hint =
      loaded.mapping.sink.key_property_hint ??
      `Create a text property named ${loaded.mapping.sink.key_property} on the far side, then run verify again.`;
    const reason = outcome.reason;
    await save({ lastError: reason.slice(0, 2000), verifiedAt: null });
    await audit(false, { reason });
    return {
      ok: false,
      // A spreadsheet the grant cannot reach is not a missing key property, and
      // the transport's reason already names the repair.
      message:
        provision !== undefined && outcome.status === 'skipped' && outcome.code === 403
          ? reason
          : loaded.mapping.sink.key_property_create !== undefined
            ? `The key property ${loaded.mapping.sink.key_property} is not there and could not be created (${reason}).`
            : `The key property ${loaded.mapping.sink.key_property} could not be checked (${reason}).`,
      details: {
        ...details,
        hint:
          provision !== undefined && outcome.status === 'skipped' && outcome.code === 403
            ? reason
            : hint,
        ...(provisioned ? { provisioned } : {}),
      },
    };
  }
  /*
   * Then every property a delivery writes, not only the key: HubSpot refuses
   * an upsert naming a property it does not have. Where the mapping can create
   * properties and has not just done so, it tries once (an app that may create
   * them turns this into a repair), then reads again.
   */
  const propertiesCheck = loaded.mapping.sink.properties_check;
  if (propertiesCheck !== undefined) {
    const read = () => invokeSinkAction(ctx, { ...invocation, action: propertiesCheck.action });
    let listed = await read();
    if (listed.status === 'retry' && listed.paced) return busy(listed.reason);
    let problems =
      listed.status === 'ok' ? sinkPropertyProblems(loaded.mapping, listed.response) : undefined;
    const create = loaded.mapping.sink.key_property_create;
    if (problems !== undefined && problems.missing.length > 0 && !created && create !== undefined) {
      const made = await invokeSinkAction(ctx, { ...invocation, action: create });
      if (made.status === 'retry' && made.paced) return busy(made.reason);
      listed = await read();
      if (listed.status === 'retry' && listed.paced) return busy(listed.reason);
      problems =
        listed.status === 'ok' ? sinkPropertyProblems(loaded.mapping, listed.response) : undefined;
    }
    const hint = loaded.mapping.sink.key_property_hint;
    if (listed.status !== 'ok' || problems === undefined) {
      const reason = `Could not list the far side's properties (${listed.status === 'ok' ? 'no list came back' : listed.reason}).`;
      await save({ lastError: reason.slice(0, 2000), verifiedAt: null });
      await audit(false, { reason });
      return { ok: false, message: reason, details: { ...details, ...(hint ? { hint } : {}) } };
    }
    if (problems.missing.length > 0 || problems.mistyped.length > 0) {
      const reason = `${loaded.mapping.sink.key_property} is there, but properties this sink writes are ${describeSinkPropertyProblems(loaded.mapping, problems)}. Create or correct them, then run verify again.`;
      const missingProperties = [...problems.missing, ...problems.mistyped.map((p) => p.name)];
      await save({ lastError: reason.slice(0, 2000), verifiedAt: null });
      await audit(false, { reason, missingProperties });
      return {
        ok: false,
        message: reason,
        details: { ...details, ...(hint ? { hint } : {}), missingProperties },
      };
    }
  }
  await save({ verifiedAt: now(), lastError: null });
  await audit(true, {});
  const made =
    provisioned === undefined
      ? ''
      : ` Created ${provisioned.configKey} ${provisioned.id}${provisioned.url ? ` (${provisioned.url})` : ''} in the connecting Google account's Drive and recorded it on the connection; share it or move it there.`;
  return {
    ok: true,
    message:
      (loaded.mapping.sink.piece === '@activepieces/piece-snowflake'
        ? 'Snowflake target columns and read access verified without writing data. Run a live check against a scratch table to prove write access and NULL handling.'
        : loaded.mapping.sink.piece === '@activepieces/piece-postgres'
          ? `PostgreSQL table, mapped columns and unique key on ${details.keyProperty} verified without writing data.`
          : created
            ? `Created ${loaded.mapping.sink.key_property} and confirmed it. This sink can be enabled.`
            : `${loaded.mapping.sink.key_property} is there. This sink can be enabled.`) +
      made +
      legacyGrantNote(
        loaded.mapping,
        snapshot,
        loaded.piece.piece.setup?.auth?.kind === 'oauth2'
          ? loaded.piece.piece.setup.auth.scopes
          : [],
      ),
    details: {
      ...details,
      ...(created ? { created } : {}),
      ...(provisioned ? { provisioned } : {}),
    },
  };
}

/**
 * The sentence `verify` adds for a grant with a legacy broader scope: it keeps
 * working, but reconnecting would replace it with the narrower one that cannot
 * reach a container named by hand.
 */
export function legacyGrantNote(
  mapping: SinkMapping,
  stored: Record<string, string> | undefined,
  current: readonly string[],
): string {
  const legacy = mapping.sink.legacy_scopes ?? [];
  const granted = new Set((stored?.scope ?? '').split(/[\s,]+/).filter(Boolean));
  const held = legacy.filter((scope) => granted.has(scope));
  if (held.length === 0) return '';
  return (
    ` This connection holds the older ${held.join(', ')} grant and keeps working as it is. ` +
    `Do not reconnect it to change scope: a new grant is ${current.join(', ') || 'narrower'}, ` +
    'which reaches only what ocmgr created, so the connection would lose this one. ' +
    'https://ocmgr.com/docs/sinks/mappings says how to move to it.'
  );
}

/** Match the named field, not just any successful metadata response. */
export function keyFieldIsUsable(response: unknown, mapping: SinkMapping): boolean {
  const body = (response as { body?: Record<string, unknown> } | undefined)?.body;
  if (!body) return false;
  // A sheet's "key property" is its header row: the host read it and compared it
  // with the mapping's columns, creating it on an empty tab.
  if (mapping.sink.piece === '@activepieces/piece-google-sheets') return body.header === 'matches';
  if (
    mapping.sink.piece === '@activepieces/piece-snowflake' ||
    mapping.sink.adapter === 'bigquery' ||
    mapping.sink.piece === '@activepieces/piece-postgres'
  )
    return body.targetColumns === 'present';
  if (mapping.sink.piece === '@activepieces/piece-salesforce')
    return salesforceKeyFieldIsUsable(response, mapping.sink.key_property);
  return (
    body.name === mapping.sink.key_property &&
    body.hasUniqueValue === true &&
    body.type === 'string'
  );
}

export interface SendSinkTestResult {
  idempotency_replayed?: boolean;
  replayed?: boolean;
  input_differed?: boolean;
  sinkId: string;
  /**
   * Which of the two subjects the sink writes, because the test follows the
   * sink rather than the caller.
   */
  subjectKind: SinkSubjectKind;
  /** The member upserted, when the sink is about people. */
  memberId?: string;
  /** The derived organisation upserted, when the sink is about companies. */
  organisationId?: string;
  deliveryId: string;
  status: SinkDeliveryOutcome['status'];
  farId?: string;
  reason?: string;
  /** Exactly what was sent, so somebody can see it before they enable the sink. */
  properties: Record<string, unknown>;
}

/** A test without `verify` may create a duplicate record rather than update one. */
function requireVerified(sink: { verifiedAt: Date | null }): void {
  if (sink.verifiedAt !== null) return;
  throw new SinkNotVerifiedError(
    'this sink has not been verified. Run `ocmgr sink verify` first, or a test may create a ' +
      'duplicate record rather than updating one.',
  );
}

const testCapRefusal = () =>
  new RequestRefusedError(
    'CONFLICT',
    'The workspace usage cap is holding this sink test.',
    'Retry the same request after the cap lifts.',
  );

async function testCapped(tx: TenantTx, runtime: Pick<SinkRuntime, 'billingMode' | 'now'>) {
  const limit = await readUsageLimit(tx, runtime.billingMode ?? 'off', runtime.now?.());
  return limit?.state === 'capped';
}

/** The latest previous test that no longer holds back a new one. */
function cooldownCutoff(now: Date): Date {
  return new Date(now.getTime() - SINK_TEST_COOLDOWN_SECONDS * 1000);
}

/** Who a test sends: the sink's own subject decides how the reference is read. */
async function sinkTestSubject(
  tx: TenantTx,
  sink: { subject: string },
  subjectRef: string,
): Promise<{ subjectKind: SinkSubjectKind; subjectId: string }> {
  // An activity sink's test names the member whose activity it sends.
  return sink.subject === 'organisation'
    ? { subjectKind: 'organisation', subjectId: await resolveOrganisationRef(tx, subjectRef) }
    : { subjectKind: 'member', subjectId: await resolveMemberId(tx, subjectRef) };
}

/** Who a test would send, without claiming the cooldown or contacting the vendor. */
export async function previewSinkTest(
  tx: TenantTx,
  sinkRef: string,
  subjectRef: string,
  runtime: Pick<SinkRuntime, 'billingMode' | 'now'> = {},
) {
  const sink = await sinkRow(tx, sinkRef);
  if (await testCapped(tx, runtime)) throw testCapRefusal();
  requireVerified(sink);
  if (sink.lastTestAt !== null && sink.lastTestAt > cooldownCutoff(runtime.now?.() ?? new Date()))
    throw new SinkTestCooldownError(SINK_TEST_COOLDOWN_SECONDS);
  const { subjectKind, subjectId } = await sinkTestSubject(tx, sink, subjectRef);
  return {
    sinkId: sink.id,
    subjectKind,
    ...(subjectKind === 'organisation' ? { organisationId: subjectId } : { memberId: subjectId }),
  };
}

/**
 * Upsert one named subject, now.
 *
 * This is the one capability here that writes a real record into somebody's CRM
 * on demand, which is why it is admin on every surface and why the cooldown is a
 * column rather than a counter in a process: the three surfaces that can send
 * one are three different processes, and the thing being protected is a
 * customer's CRM.
 *
 * It runs whether or not the sink is enabled — seeing what a sink would send is
 * the reason to send one — but it still needs a verified key property, because
 * a test that created a duplicate contact would be a worse answer than a
 * refusal.
 *
 * **The sink's subject decides what `subjectRef` is**, and the sink row is
 * the authority for it exactly as it is for the backfill's walk. Resolving an
 * organisation sink's ref as a member would pass a person's uuid to an
 * organisation mapping with no properties, creating a blank Company keyed on
 * a person. Read the subject here to keep resolution and delivery consistent.
 */
export async function sendSinkTest(
  db: TenantDb,
  workspaceId: string,
  sinkId: string,
  subjectRef: string,
  runtime: SinkRuntime,
): Promise<SendSinkTestResult> {
  return idempotentPost(
    (fn) => db.tenant(workspaceId, fn),
    {
      tool: 'send_sink_test',
      key: runtime.idempotency_key,
      eventId: runtime.event_id,
      actor: runtime.actor ?? { type: 'system' },
      input: { sinkId, subjectRef },
    },
    () => sendSinkTestOnce(db, workspaceId, sinkId, subjectRef, runtime),
    {
      outcome: (result) =>
        ['sent', 'skipped', 'failed'].includes(result.status) ? 'complete' : 'retry',
      // A retry owns the original delivery. Creating a new delivery would bypass
      // its Retry-After and let the background retry post the original as well.
      resume: (previous) =>
        sendSinkTestOnce(db, workspaceId, previous.sinkId, subjectRef, runtime, previous),
    },
  );
}
async function sendSinkTestOnce(
  db: TenantDb,
  workspaceId: string,
  sinkId: string,
  subjectRef: string,
  runtime: SinkRuntime,
  previous?: SendSinkTestResult,
): Promise<SendSinkTestResult> {
  const now = runtime.now ?? (() => new Date());
  sinkId = await db.tenant(workspaceId, (tx) => resolveSinkRef(tx, sinkId));
  const prepared = await db.tenant(workspaceId, async (tx) => {
    const sink = await sinkRow(tx, sinkId);
    const capped = await testCapped(tx, runtime);
    if (previous) {
      const subjectId = previous.organisationId ?? previous.memberId;
      if (!subjectId) throw new Error('The pending sink test has no subject');
      return {
        subjectKind: previous.subjectKind,
        subjectId,
        deliveryId: previous.deliveryId,
        mapping: sink.mapping,
        capped,
      };
    }
    if (capped) throw testCapRefusal();
    requireVerified(sink);
    const claimed = await tx
      .update(sinks)
      .set({ lastTestAt: now(), updatedAt: now() })
      .where(
        and(
          eq(sinks.id, sinkId),
          sql`(${sinks.lastTestAt} is null or ${sinks.lastTestAt} <= ${cooldownCutoff(now()).toISOString()}::timestamptz)`,
        ),
      )
      .returning({ id: sinks.id });
    if (claimed.length === 0) throw new SinkTestCooldownError(SINK_TEST_COOLDOWN_SECONDS);
    const { subjectKind, subjectId } = await sinkTestSubject(tx, sink, subjectRef);
    const loaded = await loadSink(tx, sinkId, runtime);
    // Before the row exists: a test is somebody at a terminal, and the honest
    // answer to a misconfigured connection is CONFIG and the repair, not a
    // skipped delivery row and a spent cooldown.
    validateWarehouseSinkConfig(
      loaded.mapping.sink.piece,
      loaded.connection.config,
      loaded.connection.id,
      await sharedTableSubjects(tx, loaded.connection.id, loaded.sink.subject),
    );
    assertPieceEgress(loaded.piece.piece);
    const [delivery] = await tx
      .insert(sinkDeliveries)
      .values({
        sinkId,
        eventId: deterministicId('test', sinkId, subjectId, now().toISOString()),
        usageBackfill: false,
        requestProtocol: 0,
        subjectKind,
        ...(subjectKind === 'organisation'
          ? { organisationId: subjectId }
          : { memberId: subjectId }),
        action: 'upsert',
      })
      .returning({ id: sinkDeliveries.id });
    if (delivery === undefined) throw new Error('the test delivery was not created');
    return { subjectKind, subjectId, deliveryId: delivery.id, mapping: loaded.mapping.id, capped };
  });
  let properties: Record<string, unknown> = {};
  let outcome = prepared.capped
    ? undefined
    : await deliverSink(db, workspaceId, prepared.deliveryId, runtime, {
        test: true,
        onProperties: (sent) => {
          properties = sent;
        },
      });
  // The delivery worker can have finished between keyed calls. Read its final
  // result instead of freezing "already sent" as an unsuccessful replay.
  const [delivery] = await db.tenant(workspaceId, (tx) =>
    tx
      .select({
        status: sinkDeliveries.status,
        farId: sinkDeliveries.farId,
        reason: sinkDeliveries.lastError,
        fields: sinkDeliveries.sentFields,
      })
      .from(sinkDeliveries)
      .where(eq(sinkDeliveries.id, prepared.deliveryId)),
  );
  if (delivery?.status === 'sent') {
    outcome = { status: 'sent', ...(delivery.farId === null ? {} : { farId: delivery.farId }) };
    if (Object.keys(properties).length === 0) properties = delivery.fields ?? {};
  } else if (delivery?.status === 'skipped' || delivery?.status === 'failed') {
    outcome = { status: delivery.status, reason: delivery.reason ?? 'delivery is final' };
  }
  if (!outcome) throw testCapRefusal();
  await recordSinkAudit(
    db,
    workspaceId,
    {
      action: 'sink.test_sent',
      actor: runtime.actor,
      // The subject is on this one and on no other: a test is the one far-side
      // call that names a record somebody chose.
      subjects: {
        sinkId,
        mapping: prepared.mapping,
        ...(prepared.subjectKind === 'organisation'
          ? { organisationId: prepared.subjectId }
          : { memberId: prepared.subjectId }),
        deliveryId: prepared.deliveryId,
      },
      after: {
        status: outcome.status,
        ...('farId' in outcome && outcome.farId !== undefined ? { farId: outcome.farId } : {}),
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
      },
      now: now(),
    },
    runtime.log,
  );
  return {
    sinkId,
    subjectKind: prepared.subjectKind,
    ...(prepared.subjectKind === 'organisation'
      ? { organisationId: prepared.subjectId }
      : { memberId: prepared.subjectId }),
    deliveryId: prepared.deliveryId,
    status: outcome.status,
    properties,
    ...('farId' in outcome && outcome.farId !== undefined ? { farId: outcome.farId } : {}),
    ...('reason' in outcome ? { reason: outcome.reason } : {}),
  };
}

/** Terminal operator diagnostic: synthetic vendor data and sanitized response evidence. */
export async function liveCheckSink(
  db: TenantDb,
  workspaceId: string,
  sinkId: string,
  runtime: SinkRuntime,
  input: { dryRun?: boolean; field?: string } = {},
) {
  const options = SinkLiveCheckOptions.parse(input);
  const { loaded, subjects } = await db.tenant(workspaceId, async (tx) => {
    const loaded = await loadSink(tx, sinkId, runtime);
    return {
      loaded,
      subjects: await sharedTableSubjects(tx, loaded.connection.id, loaded.sink.subject),
    };
  });
  sinkId = loaded.sink.id;
  validateWarehouseSinkConfig(
    loaded.mapping.sink.piece,
    loaded.connection.config,
    loaded.connection.id,
    subjects,
  );
  if (!['hubspot', 'salesforce', 'snowflake'].includes(loaded.mapping.id))
    throw new SinkConnectionError(
      'Live checks support hubspot, salesforce and snowflake mappings only',
    );
  const now = runtime.now ?? (() => new Date());
  if (!options.dryRun) assertPieceEgress(loaded.piece.piece);
  const ctx = options.dryRun
    ? undefined
    : await pieceContext(db, workspaceId, loaded, runtime, now);
  const result = await runSinkLiveCheck(
    loaded.mapping,
    loaded.piece,
    loaded.connection.config,
    options,
    ctx,
    runtime,
    async (rejectedCredentials) => {
      const refreshed = await pieceContext(db, workspaceId, loaded, runtime, now, {
        rejectedCredentials,
      });
      if (rejectedCredentials.instance_url !== refreshed.credentials.instance_url)
        throw new SinkNotVerifiedError('The Salesforce instance changed; run sink verify again.');
      return refreshed;
    },
  );
  if (!options.dryRun)
    await recordSinkAudit(
      db,
      workspaceId,
      {
        action: 'sink.live_checked',
        actor: runtime.actor,
        subjects: { sinkId, probeId: result.probeId, mapping: loaded.mapping.id },
        after: { ok: result.ok },
        now: now(),
      },
      runtime.log,
    );
  return { sinkId, ...result };
}
