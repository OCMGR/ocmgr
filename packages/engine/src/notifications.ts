import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { checkOperations, forbidden, type OperationsAccess } from './operations-access.js';
import { slackUserIdForEmail, validateRoutingTarget } from './routing/destinations.js';

const prefs = schema.attentionPreferences;
export const preferencesQuery = z.strictObject({ target: z.enum(['workspace', 'personal']) });
export const preferencesInput = preferencesQuery.extend({
  connection: z.uuid(),
  destination: z.string().min(1).max(256),
  events: z
    .array(
      z.enum(['opened', 'reopened', 'claim', 'assign', 'comment', 'review', 'resolved', 'resolve']),
    )
    .max(8),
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
export const preferencesView = z.object({
  settings: preferencesInput.nullable(),
  configured: z.boolean(),
});
function recipient(a: OperationsAccess, q: z.infer<typeof preferencesQuery>) {
  checkOperations();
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
  return { settings: r ? preferencesInput.parse(r.settings) : null, configured: !!r };
}
export async function savePreferences(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof preferencesInput>,
  email?: string,
) {
  const who = recipient(a, q);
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
  const settings = { ...q, events: q.enabled ? q.events : [] };
  await tx
    .insert(prefs)
    .values({ recipient: who, settings })
    .onConflictDoUpdate({
      target: [prefs.workspaceId, prefs.recipient],
      set: { settings, updatedAt: new Date() },
    });
  return { configured: true, settings };
}
