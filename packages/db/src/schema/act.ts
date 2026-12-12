import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { gatewayServers } from './gateway.js';
import { workspaces } from './tables.js';
import { tenantPolicy, uuidPrimaryKey, workspaceIdColumn, writeStamp } from './tenant.js';

/** Only redacted gateway replies; erasure keeps accounting keys but nulls result. */
export const actJournal = pgTable(
  'act_journal',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    runKey: uuid('run_key').notNull(),
    ordinal: integer('ordinal').notNull(),
    callKey: text('call_key').notNull(),
    serverId: uuid('server_id').notNull(),
    serverGeneration: integer('server_generation'),
    tool: text('tool').notNull(),
    memberIds: uuid('member_ids').array().notNull(),
    ephemeralTokens: text('ephemeral_tokens').array(),
    result: jsonb('result'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [gatewayServers.workspaceId, gatewayServers.id],
    }),
    uniqueIndex('act_journal_call_key_idx').on(t.workspaceId, t.callKey),
    index('act_journal_created_at_idx').on(t.createdAt),
    index('act_journal_members_idx').using('gin', t.memberIds),
  ],
);
