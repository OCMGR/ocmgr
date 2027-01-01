/** Browser/CLI export batches use native parsers before durable intake. Never retain message text. */
import { createHash } from 'node:crypto';
import {
  apiUserFragments,
  botAndPersonIds,
  deactivationActivity,
  isPerson,
  parseMessages,
  type SlackMessage,
  type SlackUser,
} from '@ocmgr/connector-slack';
import {
  type ActivityEvent,
  type Actor,
  activityMetadata,
  type IdentityFragment,
  WebhookResult,
} from '@ocmgr/core';
import {
  type GraphFenceMode,
  inSet,
  lockWorkspace,
  MembersBusyError,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { ConnectionNotFoundError, pgError, RequestRefusedError } from './errors.js';
import { recordInbound } from './inbound.js';
import { lockIngestMembers } from './ingest-page-locks.js';
import { ingestSavepoint } from './ingest-transaction.js';
import { recordNonPersonEvidence } from './non-person-accounts.js';
import { canonicalJson } from './segment-store.js';
import { storableText, unstorableText } from './without-nul.js';

/**
 * A busy refusal is retryable, although its code is CONFLICT: nothing was
 * accepted, and the same batch (same batchId) may be sent again after a short
 * delay. Clients match the leading token; people and agents read the rest.
 */
export const SLACK_EXPORT_MEMBERS_BUSY_HINT =
  'SLACK_EXPORT_MEMBERS_BUSY: retry the same batch with the same batchId after a short delay; nothing was accepted.';

export const SlackExportBatch = z.strictObject({
  id: z.uuid().describe('The Slack export connection.'),
  batchId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe('SHA-256 of archive, entry and batch position; stable across retries.'),
  observedAt: z.iso.datetime().describe('Stable archive observation time.'),
  kind: z.enum(['users', 'messages']),
  usersComplete: z
    .literal(true)
    .optional()
    .describe(
      'Set on the last users batch of an export. Message batches are refused until it has been accepted, because only users.json says which accounts are bots.',
    ),
  channel: z
    .strictObject({
      id: z
        .string()
        .max(64)
        .regex(/^C[A-Z0-9]+$/),
      name: z.string().min(1).max(100),
    })
    .optional(),
  records: z
    .array(z.record(z.string(), z.unknown()))
    .max(1000)
    .describe(
      'Empty only on a users batch that sets usersComplete: an export whose users.json lists nobody.',
    ),
});

const BATCH_TOO_LARGE = 'SLACK_EXPORT_BATCH_TOO_LARGE';
const USERS_FIRST = 'SLACK_EXPORT_USERS_FIRST';

/** Bound repeated values and fan-out before native parsers allocate their output.
 * The request byte cap alone cannot bound a reaction name repeated for every user.
 * These fields become external ids, where repairing the text could name somebody
 * else's account, so a batch with an unstorable one is refused. */
function assertRecordBounds(input: z.infer<typeof SlackExportBatch>) {
  const scalar = (value: unknown, max: number) => {
    if (
      value !== undefined &&
      (typeof value !== 'string' || value.length > max || unstorableText(value))
    )
      throw new RequestRefusedError('USAGE', 'This batch contains invalid Slack export records.');
  };
  scalar(input.channel?.name, 100);
  let reactors = 0;
  for (const row of input.records) {
    if (input.kind === 'users') {
      scalar(row.id, 64);
      continue;
    }
    scalar(row.user, 64);
    scalar(row.ts, 64);
    scalar(row.thread_ts, 64);
    for (const reaction of Array.isArray(row.reactions) ? row.reactions : []) {
      if (!reaction || typeof reaction !== 'object') continue;
      scalar(reaction.name, 128);
      const users = Array.isArray(reaction.users) ? reaction.users : [];
      reactors += users.length;
      if (reactors > 8000)
        throw new RequestRefusedError(
          'USAGE',
          'This batch expands to too many reactions. Send fewer records.',
          BATCH_TOO_LARGE,
        );
      for (const user of users) scalar(user, 64);
    }
  }
}

/**
 * A display name may hold what jsonb cannot, and `recordInbound` would then keep
 * a receipt with no payload that this adapter can never process, after answering
 * 202. Repair the text so one such name does not cost its whole batch. The input
 * has already been through `JSON.stringify`, so its depth cannot overflow here.
 */
export function storable<T>(value: T): T {
  if (typeof value === 'string') return storableText(value) as T;
  if (Array.isArray(value)) return value.map(storable) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [storableText(key), storable(item)]),
  ) as T;
}

/**
 * A day file cannot say who is a bot: a `channel_join` row has no `bot_id`, and
 * `reactions[].users` is bare ids. Only a users batch can, so what those batches
 * say is kept per connection (one row each, read by key) for the message batches
 * after them. These are ids of non-people, and this connector keeps no snapshot
 * that could overwrite them: `durableState` is off.
 */
const USERS_COMPLETE = 'slack-export:users-complete';
const nonPersonKey = (id: string) => `slack-export:non-person:${id}`;

/** The wire format has no upload id: the users gate belongs to the connection.
 * Readers coexist; a users batch (even an empty final one) excludes readers and
 * other users batches until its receipt and classification changes commit.
 * The unique store key also arbitrates the first upload without a connection
 * write. Reread after a competing INSERT commits before deciding the gate.
 */
async function lockUploadUsers(tx: TenantTx, connectionId: string, kind: 'users' | 'messages') {
  const read = () =>
    tx
      .select({ key: schema.pieceStore.key })
      .from(schema.pieceStore)
      .where(
        and(
          eq(schema.pieceStore.connectionId, connectionId),
          eq(schema.pieceStore.key, USERS_COMPLETE),
        ),
      )
      .for(kind === 'users' ? 'no key update' : 'share');
  const acquire = async () => {
    if ((await read()).length) return;
    await tx
      .insert(schema.pieceStore)
      .values({ connectionId, key: USERS_COMPLETE, value: null })
      .onConflictDoNothing();
    if (!(await read()).length) throw new Error('Slack export users gate missing after insert');
  };
  if (kind === 'messages') return acquire();
  // New SHARE readers can overtake a waiting writer. Bound the time a users
  // batch holds its member locks while waiting for this gate, including first
  // creation. Respect a shorter caller budget. On failure the enclosing ingest
  // savepoint rolls back the timeout, fences, member locks and all writes; do
  // not try to restore a setting inside an aborted transaction.
  const { rows } = await tx.execute<{ setting: string }>(
    sql`select setting from pg_catalog.pg_settings where name = 'lock_timeout'`,
  );
  const previous = Number(rows[0]?.setting);
  if (!Number.isFinite(previous)) throw new Error('Missing lock_timeout setting');
  const timeout = previous > 0 ? Math.min(previous, 30_000) : 30_000;
  await tx.execute(sql`select set_config('lock_timeout', ${`${timeout}ms`}, true)`);
  try {
    await acquire();
  } catch (error) {
    if (pgError(error)?.code !== '55P03') throw error;
    // Same busy contract as member contention in C2. Both upload clients keep
    // the batch pending and retry its original receipt identity.
    throw new RequestRefusedError(
      'CONFLICT',
      'Members are busy; retry this upload batch.',
      SLACK_EXPORT_MEMBERS_BUSY_HINT,
    );
  }
  await tx.execute(sql`select set_config('lock_timeout', ${`${previous}ms`}, true)`);
}

async function rememberUsers(
  tx: TenantTx,
  connectionId: string,
  evidence: ReturnType<typeof botAndPersonIds>,
  complete: boolean,
) {
  const row = (key: string, value: unknown) => ({ connectionId, key, value });
  const rows = [
    // An unfinished list closes the gate again, so a second export waits for its
    // own users too. Null is the tombstone this table already uses.
    row(USERS_COMPLETE, complete ? true : null),
    ...Array.from(new Set(evidence.bots), (id) => row(nonPersonKey(id), true)),
  ];
  for (const batch of chunk(rows))
    await tx
      .insert(schema.pieceStore)
      .values(batch)
      .onConflictDoUpdate({
        target: [
          schema.pieceStore.workspaceId,
          schema.pieceStore.connectionId,
          schema.pieceStore.key,
        ],
        set: { value: sql`excluded.value` },
      });
  // Only an explicit human classification reverses a previous bot flag.
  const people = Array.from(new Set(evidence.people), nonPersonKey);
  for (const keys of chunk(people))
    await tx
      .update(schema.pieceStore)
      .set({ value: null })
      .where(
        and(
          eq(schema.pieceStore.connectionId, connectionId),
          inSet(schema.pieceStore.key, keys, 'text'),
        ),
      );
}

/** Which of these keys the connection holds, not counting tombstones. */
const storedKeys = (tx: TenantTx, connectionId: string, keys: string[]) =>
  tx
    .select({ key: schema.pieceStore.key })
    .from(schema.pieceStore)
    .where(
      and(
        eq(schema.pieceStore.connectionId, connectionId),
        inSet(schema.pieceStore.key, keys, 'text'),
        isNotNull(schema.pieceStore.value),
      ),
    );

/**
 * Refuse messages until the whole list has arrived. A batch accepted earlier could not be
 * corrected later: the identity it makes is not deleted (ground rule 2), so a bot
 * named only by a later users batch has to be stopped at this gate.
 */
async function assertUsersComplete(tx: TenantTx, connectionId: string) {
  if (!(await storedKeys(tx, connectionId, [USERS_COMPLETE])).length)
    throw new RequestRefusedError(
      'USAGE',
      'Send every users batch before any message batch, with usersComplete on the last: only users.json says which accounts are bots. If another export into this source stopped partway through its users, finish that export first.',
      USERS_FIRST,
    );
}

/** The accounts in this batch that a users batch has said are not people. */
async function nonPeopleNamedBy(
  tx: TenantTx,
  connectionId: string,
  input: z.infer<typeof SlackExportBatch>,
) {
  const ids = new Set<string>();
  for (const row of input.records) {
    if (input.kind === 'users') {
      // A sparse profile can belong to a previously identified bot. Keep
      // importing first-time profiles whose export omits the flag.
      if (typeof row.id === 'string' && typeof row.is_bot !== 'boolean') ids.add(row.id);
      continue;
    }
    if (typeof row.user === 'string') ids.add(row.user);
    for (const reaction of Array.isArray(row.reactions) ? row.reactions : [])
      for (const user of Array.isArray(reaction?.users) ? reaction.users : [])
        if (typeof user === 'string') ids.add(user);
  }
  const excluded = new Set<string>();
  for (const keys of chunk([...ids].map(nonPersonKey)))
    for (const { key } of await storedKeys(tx, connectionId, keys))
      excluded.add(key.slice(nonPersonKey('').length));
  return excluded;
}

// The connection scopes the unique key. The file clock can change when an
// archive is reopened. Neither that clock nor the current bot list identifies
// the submitted records. The settings a profile is read with do: `teamId` decides
// whose addresses count as verified, so the list sent again after setting it is
// new work. Keep the batch in field two for unstoredExportBatches. Raise the version
// when a parser change should let the same archive be imported again.
function deliveryId(input: z.infer<typeof SlackExportBatch>, config: Record<string, unknown>) {
  const { batchId, kind, channel, usersComplete, records } = input;
  const settings =
    kind === 'users'
      ? { teamId: config.teamId, includeDeleted: config.includeDeleted !== false }
      : undefined;
  const digest = createHash('sha256')
    .update(canonicalJson({ batchId, kind, channel, usersComplete, records, settings }))
    .digest('hex');
  return `slack-export:${batchId}:v2:${digest}`;
}

/**
 * Receipts accepted before `deliveryId` hashed the parsed page, so match that page
 * exactly. The batch id alone is not enough: the same archive read by a newer
 * uploader keeps its batch ids while its records gain activity, and importing it
 * again is how that activity is added. Removable once those receipts have expired.
 */
const legacyDeliveryId = (batchId: string, page: Buffer) =>
  `slack-export:${batchId}:${createHash('sha256').update(page).digest('hex')}`;

async function priorReceipt(tx: TenantTx, connectionId: string, id: string, legacyId: string) {
  const e = schema.inboundEvents;
  const [prior] = await tx
    .select({ id: e.id })
    .from(e)
    .where(
      and(
        eq(e.connectionId, connectionId),
        eq(e.adapter, 'slack-export'),
        isNull(e.replayedFrom),
        inArray(e.providerEventId, [id, legacyId]),
      ),
    )
    .orderBy(desc(eq(e.providerEventId, id)))
    .limit(1);
  return prior;
}

/** Runs the native parsers. Message text never reaches the page. */
function parsePage(
  input: z.infer<typeof SlackExportBatch>,
  connection: { id: string; config: Record<string, unknown> },
  excludedUsers: ReadonlySet<string>,
) {
  const ctx = { connectionId: connection.id, ingestRunId: 'upload', now: () => input.observedAt };
  let fragments: IdentityFragment[] = [];
  let activities: ActivityEvent[] = [];
  try {
    if (input.kind === 'users') {
      for (const user of input.records as unknown as SlackUser[]) {
        if (!isPerson(user) || typeof user.id !== 'string' || excludedUsers.has(user.id)) continue;
        if (user.deleted === true && connection.config.includeDeleted === false) continue;
        fragments.push(
          ...apiUserFragments(
            ctx,
            user,
            typeof connection.config.teamId === 'string'
              ? { teamId: connection.config.teamId }
              : {},
          ),
        );
        const event = deactivationActivity(ctx, user);
        if (event) activities.push(event);
      }
    } else if (input.channel) {
      const page = parseMessages(
        ctx,
        input.channel.id,
        input.records as unknown as SlackMessage[],
        {
          networkPublic: true,
          storeMessageText: false,
          ref: `#${input.channel.name}`,
          previousChannel: input.channel.name,
          excludedUsers,
        },
      );
      fragments = page.fragments;
      activities = page.activities;
    }
  } catch {
    throw new RequestRefusedError('USAGE', 'This batch contains invalid Slack export records.');
  }
  const page = WebhookResult.parse(
    storable({
      fragments,
      activities: activities.map(({ body: _body, ...event }) => ({
        ...event,
        payload: activityMetadata(event.payload),
      })),
    }),
  );
  const bytes = Buffer.from(JSON.stringify(page));
  return { fragments, activities, bytes };
}

export async function importSlackExportBatch(
  tx: TenantTx,
  raw: z.input<typeof SlackExportBatch>,
  actor: Actor,
) {
  // Parse and bound the batch before touching the database, so a refused batch
  // never opens a savepoint or takes a fence.
  const input = SlackExportBatch.parse(raw);
  if (input.records.length === 0 && !(input.kind === 'users' && input.usersComplete === true))
    throw new RequestRefusedError(
      'USAGE',
      'Only the last users batch of an export may have no records.',
    );
  if (Buffer.byteLength(JSON.stringify(input)) > 768 * 1024)
    throw new RequestRefusedError(
      'USAGE',
      'Split the export into batches smaller than 768 KiB.',
      BATCH_TOO_LARGE,
    );
  assertRecordBounds(input);
  if (input.kind === 'messages' && !input.channel)
    throw new RequestRefusedError('USAGE', 'A public channel id and name are required.');
  if (Date.parse(input.observedAt) > Date.now() + 300_000)
    throw new RequestRefusedError('USAGE', 'The export observation time is in the future.');
  try {
    return await ingestSavepoint(
      tx,
      (nested, mode, { lastBusyAttempt }) =>
        importSlackExportBatchIn(nested, input, actor, mode, lastBusyAttempt),
      { memberBusyRetries: 3 },
    );
  } catch (error) {
    if (!(error instanceof MembersBusyError)) throw error;
    throw new RequestRefusedError(
      'CONFLICT',
      'Members are busy; retry this upload batch.',
      SLACK_EXPORT_MEMBERS_BUSY_HINT,
    );
  }
}

async function importSlackExportBatchIn(
  tx: TenantTx,
  input: z.infer<typeof SlackExportBatch>,
  actor: Actor,
  mode: GraphFenceMode,
  lastBusyAttempt: boolean,
) {
  // Shared excludes erasure through the atomic state/receipt/audit commit.
  // Users may reverse a bot classification: lock all affected owners before the
  // connection row, recheck ownership using ingest's helper, and defer coworkers'
  // derived updates just as ingest does. Its retry policy releases these locks
  // before an ownership retry or exclusive segment-definition fallback.
  await lockWorkspace(tx, mode, mode === 'shared' ? 'slack.export' : 'slack.export.exclusive');
  // Validate with an unlocked read first; connection row locks still follow
  // the complete member set. Recheck under SHARE below before writing anything.
  const [candidate] = await tx
    .select({ config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.id));
  if (!candidate) throw new ConnectionNotFoundError(input.id);
  if (candidate.config.connector !== 'slack-export' || candidate.config.browserUpload !== true)
    throw new RequestRefusedError(
      'USAGE',
      'Use a Slack export connection configured for browser uploads.',
    );
  if (input.kind === 'messages' && !input.channel)
    throw new RequestRefusedError('USAGE', 'A public channel id and name are required.');
  const evidence = input.kind === 'users' ? botAndPersonIds(input.records) : undefined;
  const owners = evidence
    ? await lockIngestMembers(
        tx,
        input.id,
        {
          fragments: [],
          activities: [],
          nonPersonAccounts: { ...evidence, observedAt: input.observedAt },
        },
        lastBusyAttempt ? { timeoutMs: 2000 } : { noWait: true },
      )
    : new Map<string, string>();
  // Intake never writes the connection, health or a cursor. SHARE protects the
  // config against credential/config/disable writers while batches coexist.
  // The users gate below owns ordering; inbound's unique key owns dedupe.
  const [connection] = await tx
    .select({ id: schema.connections.id, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.id))
    .for('share');
  if (!connection) throw new ConnectionNotFoundError(input.id);
  if (connection.config.connector !== 'slack-export' || connection.config.browserUpload !== true)
    throw new RequestRefusedError(
      'USAGE',
      'Use a Slack export connection configured for browser uploads.',
    );
  await lockUploadUsers(tx, connection.id, input.kind);
  // Users hold this gate exclusively until commit. Concurrent message readers
  // have no roster side effects and recordInbound arbitrates their unique insert.
  const providerEventId = deliveryId(input, connection.config);
  const excludedUsers = evidence
    ? new Set<string>()
    : await nonPeopleNamedBy(tx, connection.id, input);
  const submitted = parsePage(input, connection, excludedUsers);
  const prior = await priorReceipt(
    tx,
    connection.id,
    providerEventId,
    legacyDeliveryId(input.batchId, submitted.bytes),
  );
  if (prior) return { inbound_event_id: prior.id, duplicate: true };
  if (evidence) {
    await rememberUsers(tx, connection.id, evidence, input.usersComplete === true);
    // Apart from the rows above, which stop a day file naming a bot. Legacy
    // is_app_user entries may name a person, so a repair reads this.
    await recordNonPersonEvidence(
      tx,
      connection.id,
      { ...evidence, observedAt: input.observedAt },
      { deferDerived: true, lockedMembers: new Set(owners.values()), uploadUsersLocked: true },
    );
  }
  if (input.kind === 'messages') await assertUsersComplete(tx, connection.id);
  // A users batch is read again only when it names a known bot without the flag.
  const known = evidence ? await nonPeopleNamedBy(tx, connection.id, input) : excludedUsers;
  const { fragments, activities, bytes } =
    evidence && known.size > 0 ? parsePage(input, connection, known) : submitted;
  if (bytes.length > 1024 * 1024)
    throw new RequestRefusedError(
      'USAGE',
      'The parsed batch is too large. Send fewer records.',
      BATCH_TOO_LARGE,
    );
  const receipt = await recordInbound(tx, {
    connectionId: connection.id,
    providerEventId,
    raw: bytes,
    verified: true,
    adapter: 'slack-export',
    observedAt: new Date(input.observedAt),
  });
  if (!receipt.duplicate) {
    const ids = [
      ...new Set([
        ...fragments.map((f) => f.externalId),
        ...activities.map((a) => a.identityExternalId),
      ]),
    ];
    const known = ids.length
      ? await tx
          .select({ id: schema.identities.id })
          .from(schema.identities)
          .where(
            and(
              eq(schema.identities.connectionId, connection.id),
              inSet(schema.identities.externalId, ids, 'text'),
            ),
          )
      : [];
    await tx.insert(schema.auditEvents).values({
      id: receipt.inbound_event_id,
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'slack_export.accepted',
      subjects: { connectionId: connection.id, identityIds: known.map((i) => i.id) },
    });
  }
  return receipt;
}
