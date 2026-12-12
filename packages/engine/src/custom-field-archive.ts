import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { RequestRefusedError } from './errors.js';
import { findCustomFieldRow } from './labels.js';

export const ArchiveCustomFieldInput = z.strictObject({
  field: z.string().trim().min(1).describe('Custom-field key or UUID.'),
  archived: z.boolean().default(true).describe('False restores the definition to the catalogue.'),
});
export const ArchiveCustomFieldOutput = z.strictObject({
  id: z.uuid(),
  key: z.string(),
  archived: z.boolean(),
});
/** Hide the definition from pickers without erasing values, filters or audit history. */
export async function archiveCustomField(
  tx: TenantTx,
  raw: z.input<typeof ArchiveCustomFieldInput>,
  actor: Actor,
) {
  const input = ArchiveCustomFieldInput.parse(raw);
  await lockWorkspace(tx, 'exclusive', 'custom.fields.archive');
  const field = await findCustomFieldRow(tx, input.field);
  if (!field)
    throw new RequestRefusedError(
      'NOT_FOUND',
      'No such custom field.',
      'Use list_custom_fields with include_archived: true.',
    );
  if (Boolean(field.archived_at) !== input.archived) {
    await tx
      .update(schema.customFields)
      .set({ archivedAt: input.archived ? new Date() : null, updatedAt: new Date() })
      .where(eq(schema.customFields.id, field.id));
    await tx.insert(schema.auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: input.archived ? 'custom_field.archived' : 'custom_field.restored',
      subjects: { customFieldId: field.id, key: field.key },
    });
  }
  return { id: field.id, key: field.key, archived: input.archived };
}
