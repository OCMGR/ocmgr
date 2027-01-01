import { sql } from 'drizzle-orm';
import { check, index, pgTable, text } from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { workspaces } from './tables.js';
import { tenantPolicy, uuidPrimaryKey, workspaceIdColumn, writeStamp } from './tenant.js';

/**
 * Feedback an agent (or a person at a terminal) sent about Datum itself: a
 * bug, a confusing tool, a missing capability, where it got stuck.
 *
 * Insert-only; the sweeper deletes it after one year (migration 0409). It is
 * about the product, not about the community, so nothing here is matching
 * evidence and nothing links it to a member. Email-shaped strings are masked
 * before the row is written, because an agent describing what went wrong may
 * quote a result it was holding.
 */
export const agentFeedback = pgTable(
  'agent_feedback',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    type: text('type').notNull(),
    impact: text('impact').notNull(),
    message: text('message').notNull(),
    task: text('task'),
    expected: text('expected'),
    actual: text('actual'),
    tools: text('tools').array().notNull().default(sql`'{}'::text[]`),
    agentName: text('agent_name'),
    agentModel: text('agent_model'),
    /** `mcp`, `rest`, `cli` or `web`: where the call came in. */
    surface: text('surface').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    /** The OAuth client that connected the agent, when there was one. */
    clientId: text('client_id'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    index('agent_feedback_created_idx').on(t.workspaceId, t.createdAt.desc(), t.id),
    check(
      'agent_feedback_type',
      sql`type in ('bug', 'friction', 'feature_request', 'docs', 'other')`,
    ),
    check('agent_feedback_impact', sql`impact in ('blocked', 'worked_around', 'minor', 'none')`),
    check('agent_feedback_surface', sql`surface in ('mcp', 'rest', 'cli', 'web')`),
    check('agent_feedback_message_length', sql`length(message) between 1 and 4000`),
  ],
);
