import { checkExpected, expectedFields } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { forbidden, type OperationsAccess } from './operations-access.js';
import { slackUserIdForEmail, validateRoutingTarget } from './routing/destinations.js';
import { databaseTimeZone } from './time-zones.js';

const prefs = schema.attentionPreferences;
export const preferencesQuery = z.strictObject({ target: z.enum(['workspace', 'personal']) });
const preferencesInputFields = preferencesQuery.extend({
  connection: z.uuid(),
  destination: z.string().min(1).max(256),
  events: z
    .array(
      z.enum([
        'opened',
        'reopened',
        'claim',
        'assign',
        'comment',
        'review',
        'resolved',
        'resolve',
        'mention',
      ]),
    )
    .max(9),
  // Weekday summaries only cover still-open work for a responsible reviewer.
  daily: z
    .array(z.enum(['opened', 'assign']))
    .max(2)
    .optional(),
  first_failure: z.boolean().optional(),
  summary: z.boolean().default(false),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default('09:00'),
  timezone: z
    .string()
    .max(80)
    .refine((s) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: s });
        return true;
      } catch {
        return false;
      }
    })
    .default('UTC'),
  enabled: z.boolean(),
});
export const preferencesInput = preferencesInputFields.extend({
  expected: expectedFields(
    preferencesInputFields.shape,
    'connection',
    'destination',
    'events',
    'daily',
    'first_failure',
    'summary',
    'time',
    'timezone',
    'enabled',
  ),
});
export const preferencesView = z.object({
  settings: preferencesInputFields.nullable(),
  configured: z.boolean(),
});
function recipient(a: OperationsAccess, q: z.infer<typeof preferencesQuery>) {
  if ((!a.human && !a.operator) || (q.target === 'workspace' && !a.owner && !a.operator))
    return forbidden();
  return q.target === 'personal' ? a.principal : 'workspace';
}
export async function readPreferences(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof preferencesQuery>,
) {
  const [r] = await tx
    .select()
    .from(prefs)
    .where(eq(prefs.recipient, recipient(a, q)));
  return { settings: r ? preferencesInputFields.parse(r.settings) : null, configured: !!r };
}
export async function savePreferences(
  tx: TenantTx,
  a: OperationsAccess,
  { expected, ...q }: z.infer<typeof preferencesInput>,
  email?: string,
) {
  const who = recipient(a, q);
  // The recipient may not have a row yet. Serialize first saves too.
  await lockWorkspace(tx, 'exclusive', 'attention.preferences');
  if (expected)
    checkExpected(
      expected,
      (await readPreferences(tx, a, q)).settings ?? {},
      ['events', 'daily'],
      (key, v) => (key === 'timezone' && typeof v === 'string' ? databaseTimeZone(v) : v),
    );
  if (q.enabled && q.summary && q.target === 'workspace')
    return forbidden('Weekday summaries are personal. Turn off the summary for workspace alerts.');
  if (
    q.enabled &&
    ((q.first_failure && q.target !== 'workspace') ||
      (q.daily?.length &&
        (q.target !== 'personal' || !q.summary || q.daily.some((e) => q.events.includes(e)))))
  )
    return forbidden(
      'Choose one notification time per event. Daily reminders require a personal summary.',
    );
  const timezone = databaseTimeZone(q.timezone);
  if (
    q.enabled &&
    q.summary &&
    !(await tx.execute(sql`select 1 from pg_timezone_names where name=${timezone}`)).rows.length
  )
    return forbidden('Choose a supported time zone for the summary.');
  if (q.enabled) {
    if (
      q.target === 'personal' &&
      (!email || (await slackUserIdForEmail(tx, q.connection, email)) !== q.destination)
    )
      return forbidden('Choose your verified team account for private alerts.');
    await validateRoutingTarget(
      tx,
      q.connection,
      q.target === 'workspace'
        ? { kind: 'channel', channelId: q.destination }
        : { kind: 'user', userId: q.destination },
    );
  }
  const settings = { ...q, timezone, events: q.enabled ? q.events : [] };
  await tx
    .insert(prefs)
    .values({ recipient: who, settings })
    .onConflictDoUpdate({
      target: [prefs.workspaceId, prefs.recipient],
      set: { settings, updatedAt: new Date() },
    });
  return { configured: true, settings };
}
