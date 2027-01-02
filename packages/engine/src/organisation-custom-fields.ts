import type { Actor, Expected } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { CustomFieldSubjectError, OrganisationNotFoundError } from './errors.js';
import {
  assertCustomFieldWrite,
  assertCustomValue,
  checkCustomValue,
  defineCustomField,
} from './labels.js';
import { resolveOrganisationKey } from './organisation-alias-resolution.js';
import { organisationReadySql } from './organisation-erasure.js';
import { listedOrganisationSql } from './organisation-exclusion-state.js';
import { recordOrganisationEvents } from './organisation-privacy.js';

export async function organisationCustomFields(tx: TenantTx, organisationId: string) {
  return tx
    .select({
      key: schema.customFields.key,
      name: schema.customFields.name,
      valueType: schema.customFields.valueType,
      value: schema.organisationCustomValues.value,
    })
    .from(schema.organisationCustomValues)
    .innerJoin(
      schema.customFields,
      eq(schema.customFields.id, schema.organisationCustomValues.fieldId),
    )
    .where(eq(schema.organisationCustomValues.organisationId, organisationId))
    .orderBy(schema.customFields.key);
}
export async function setOrganisationCustomField(
  tx: TenantTx,
  input: {
    expected?: Expected | undefined;
    agentChannel?: boolean;
    organisation: string;
    field: string;
    value: string | null;
    name?: string;
    valueType?: string;
    subject?: 'organisation' | 'both';
    actor?: Actor;
  },
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.fields');
  const key = await resolveOrganisationKey(tx, input.organisation);
  const [org] = await tx
    .select({
      ...getTableColumns(schema.organisations),
      listed: listedOrganisationSql(sql`organisations.key`),
    })
    .from(schema.organisations)
    .where(
      and(eq(schema.organisations.key, key), organisationReadySql(sql`${schema.organisations.id}`)),
    );
  if (!org) throw new OrganisationNotFoundError(input.organisation);
  await checkCustomValue(tx, input, { organisationId: org.id });
  await assertCustomFieldWrite(tx, input.field, input.value);
  const field = await defineCustomField(tx, {
    key: input.field,
    subject: input.subject ?? 'organisation',
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.valueType === undefined ? {} : { valueType: input.valueType }),
    ...(input.actor === undefined ? {} : { actor: input.actor }),
  });
  if (field.subject === 'member')
    throw new CustomFieldSubjectError(
      'field.subject: this field applies to members; explicitly use subject both to share it',
    );
  assertCustomValue(field, input.value);
  const [previous] = await tx
    .select()
    .from(schema.organisationCustomValues)
    .where(
      and(
        eq(schema.organisationCustomValues.organisationId, org.id),
        eq(schema.organisationCustomValues.fieldId, field.id),
      ),
    );
  await tx
    .insert(schema.organisationCustomValues)
    .values({ organisationId: org.id, fieldId: field.id, value: input.value })
    .onConflictDoUpdate({
      target: [
        schema.organisationCustomValues.workspaceId,
        schema.organisationCustomValues.organisationId,
        schema.organisationCustomValues.fieldId,
      ],
      set: { value: input.value, observedAt: new Date(), updatedAt: new Date() },
    });
  // A real change only: clearing a value the organisation never had is not one.
  if ((previous?.value ?? null) !== input.value) {
    await tx.insert(schema.auditEvents).values({
      action: 'organisation.custom_field_set',
      actorType: input.actor?.type ?? 'user',
      actorId: input.actor?.id,
      subjects: { organisationId: org.id, fieldId: field.id },
      before: { value: previous?.value ?? null },
      after: { value: input.value },
    });
    if (org.listed)
      await recordOrganisationEvents(tx, [
        {
          topic: 'organisation.updated',
          data: {
            organisation_id: org.id,
            key: org.key,
            kind: org.kind,
            name: org.name,
            domain: org.domain,
            github_login: org.githubLogin,
            members: org.memberCount,
            employees: org.employees,
            changed: [`custom.${field.key}`],
          },
        },
      ]);
  }
  return {
    organisationId: org.id,
    fieldId: field.id,
    key: field.key,
    name: field.name,
    value: input.value,
    replaced: previous !== undefined && previous.value !== input.value,
    ...(previous === undefined ? {} : { previousValue: previous.value }),
  };
}
