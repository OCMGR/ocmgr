import { sql } from 'drizzle-orm';
import { foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { connections, workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

/**
 * What a source's own user list says about an account, and whether OCMGR acts on
 * it. Keyed on the source's account id rather than the identity, so a list can name
 * a bot nothing has imported. A repair reads `evidence` and sets `classified_at`,
 * which takes an account out of community counts while it stands. It deletes nothing
 * and every step can be undone: `cleared_at` is a person or a later list saying
 * otherwise. Only erasure removes what a row says, and rows are never deleted.
 */
export const nonPersonAccounts = pgTable(
  'non_person_accounts',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    externalId: text('external_id'),
    evidence: text('evidence').$type<'bot' | 'person' | null>(),
    evidenceAt: timestamptz('evidence_at'),
    classifiedAt: timestamptz('classified_at'),
    clearedAt: timestamptz('cleared_at'),
    clearedBy: text('cleared_by').$type<'person' | 'evidence' | null>(),
    createdAt: writeStamp('created_at'),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    uniqueIndex('non_person_accounts_source_key').on(t.workspaceId, t.connectionId, t.externalId),
    index('non_person_accounts_active_idx')
      .on(t.workspaceId, t.connectionId, t.externalId)
      .where(
        sql`${t.classifiedAt} is not null and ${t.clearedAt} is null and ${t.redactedAt} is null`,
      ),
  ],
);
