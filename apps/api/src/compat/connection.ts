/**
 * The connection behind `/community/v1/source/{destinationSourceId}/…`.
 *
 * Common Room's model is that a room creates an "API signal" and gets a numeric
 * destination source id, then pushes users and activity at it. Ours is that
 * data arrives through a connection, which is what carries provenance. So the
 * first push to a source id creates one, and every later push to the same id
 * finds it.
 *
 * Its `kind` is `generic`, and that is the load-bearing decision rather than a
 * shrug. ADR 0008 says rows from generic sources never auto-link
 * probabilistically — only an exact match to a *verified* non-role email links
 * on its own — and caller-asserted data is precisely the "contacts merged
 * because of a dumb upload" complaint the product exists to answer. Naming the
 * connector `commonroom-compat` in the config keeps the two facts separate:
 * what it is (a generic push source, matched conservatively) and where it came
 * from (this compatibility layer).
 *
 * `trusted` is the one dial. Off, an emailed address is an unverified claim.
 * On — a customer's own product backend, whose emails are verified logins — the
 * `email` fragments are written `verified: true` and can link deterministically.
 * It is off by default and only a person can turn it on.
 */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, count, eq, sql } from 'drizzle-orm';
import { badRequest } from '../errors.js';

const { connections } = schema;

export const COMPAT_CONNECTOR = 'commonroom-compat';

/**
 * What a source id may be, and how many of them a workspace may accumulate.
 *
 * `destinationSourceId` is a path parameter that *creates a row on first use*,
 * which makes `POST /source/{anything}/user` a way for one `write` key to write
 * an unbounded number of connections — each of them a provenance record, a
 * name in `GET /api/v2/providers`, and something an operator has to look at and
 * wonder about. Their own ids are small integers; the shape below is wide
 * enough for a customer who names their sources and narrow enough that the row
 * it creates is bounded.
 *
 * The count is the real limit. 200 is far more distinct push sources than a
 * community has (Common Room's own UI lists them one per API signal), and the
 * refusal names the number so an operator who needs another source can use
 * a configured generic push connection instead of discovering it in a graph
 * full of `commonroom-compat:<uuid>` connections nobody meant to make.
 */
export const SOURCE_ID_RE = /^[A-Za-z0-9][\w.:@+-]{0,63}$/;
export const MAX_COMPAT_CONNECTIONS = 200;

export interface CompatConnection {
  id: string;
  sourceId: string;
  /** Emails from a trusted connection are `verified: true`; see ADR 0022. */
  trusted: boolean;
  /** Legacy configuration only: ADR 0007 drops message words regardless of this value. */
  storeText: boolean;
  created: boolean;
}

const nameFor = (sourceId: string) => `${COMPAT_CONNECTOR}:${sourceId}`;

function read(
  row: { id: string; config: Record<string, unknown> },
  sourceId: string,
  created: boolean,
): CompatConnection {
  return {
    id: row.id,
    sourceId,
    trusted: row.config.trusted === true,
    storeText: row.config.storeText === true,
    created,
  };
}

async function find(tx: TenantTx, sourceId: string) {
  const [row] = await tx
    .select({ id: connections.id, config: connections.config })
    .from(connections)
    .where(
      and(
        eq(connections.kind, 'generic'),
        sql`${connections.config}->>'connector' = ${COMPAT_CONNECTOR}`,
        sql`${connections.config}->>'sourceId' = ${sourceId}`,
      ),
    )
    .limit(1);
  return row;
}

/**
 * The connection for this source id, creating it on first use.
 *
 * The graph lock serialises first-use creation and holds the source's trust
 * setting current through the synchronous write. Other generic connections
 * can share its display name. The compatibility mapping owns its source ID.
 */
export async function compatConnection(tx: TenantTx, sourceId: string): Promise<CompatConnection> {
  // Checked before the read, not only before the write: a lookup keyed on an
  // arbitrary-length path segment is still a lookup somebody chose the cost of.
  if (!SOURCE_ID_RE.test(sourceId)) {
    throw badRequest(
      `"${sourceId.slice(0, 64)}" is not a usable source id`,
      'Use the numeric id Common Room gave the API signal, or a short name: letters, digits, and . : @ + _ -.',
    );
  }
  await lockWorkspace(tx);
  const existing = await find(tx, sourceId);
  if (existing !== undefined) return read(existing, sourceId, false);

  // Counted under the lock, so two concurrent first-pushes cannot both read
  // 199 and both insert.
  const [existingCount] = await tx
    .select({ n: count() })
    .from(connections)
    .where(
      and(
        eq(connections.kind, 'generic'),
        sql`${connections.config}->>'connector' = ${COMPAT_CONNECTOR}`,
      ),
    );
  if ((existingCount?.n ?? 0) >= MAX_COMPAT_CONNECTIONS) {
    throw badRequest(
      `this workspace already has ${MAX_COMPAT_CONNECTIONS} auto-created push sources`,
      'Push to an existing compatibility source ID, or create a generic connection and use POST /v1/sources/{id}/push with its mapping.',
    );
  }

  const [created] = await tx
    .insert(connections)
    .values({
      kind: 'generic',
      name: nameFor(sourceId),
      config: {
        connector: COMPAT_CONNECTOR,
        sourceId,
        // Off, and it stays off until a person says otherwise. The whole point
        // of the compat layer is that a stranger's push does not get to assert
        // that an address is verified.
        trusted: false,
        storeText: false,
      },
    })
    .returning({ id: connections.id, config: connections.config });
  if (created === undefined)
    throw new Error(`could not create the ${nameFor(sourceId)} connection`);
  return read(created, sourceId, true);
}
