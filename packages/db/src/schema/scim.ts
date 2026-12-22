/** Better Auth SCIM 1.7.31 models. Auth-role only; these tables have no tenant RLS. */

import { sql } from 'drizzle-orm';
import { boolean, index, integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { authUser } from './auth.js';
import { timestamptz } from './tenant.js';

export const authScimManagedConnection = pgTable(
  'auth_scim_managed_connection',
  {
    id: text('id').primaryKey(),
    creationRequestId: text('creation_request_id').notNull(),
    connectionId: text('connection_id').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    status: text('status').notNull(),
    revision: integer('revision').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    createdBy: text('created_by').notNull(),
    decommissionStartedAt: timestamptz('decommission_started_at'),
    decommissionStartedBy: text('decommission_started_by'),
    decommissionedAt: timestamptz('decommissioned_at'),
    decommissionedBy: text('decommissioned_by'),
  },
  (t) => [
    uniqueIndex('auth_scim_managed_connection_creation_request_id_key').on(t.creationRequestId),
    uniqueIndex('auth_scim_managed_connection_connection_id_key').on(t.connectionId),
    index('auth_scim_managed_connection_provisioning_domain_id_idx').on(t.provisioningDomainId),
    uniqueIndex('auth_scim_one_active_workspace')
      .on(t.provisioningDomainId)
      .where(sql`${t.status} = 'active'`),
  ],
);

export const authScimManagedCredential = pgTable(
  'auth_scim_managed_credential',
  {
    id: text('id').primaryKey(),
    connectionRecordId: text('connection_record_id')
      .notNull()
      .references(() => authScimManagedConnection.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    tokenDigest: text('token_digest').notNull(),
    hashVersion: text('hash_version').notNull(),
    activeSlotKey: text('active_slot_key').notNull(),
    status: text('status').notNull(),
    serializedScopes: text('serialized_scopes').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    createdBy: text('created_by').notNull(),
    lastUsedAt: timestamptz('last_used_at'),
    revokedAt: timestamptz('revoked_at'),
    revokedBy: text('revoked_by'),
    decommissionedAt: timestamptz('decommissioned_at'),
  },
  (t) => [
    index('auth_scim_managed_credential_connection_record_id_idx').on(t.connectionRecordId),
    uniqueIndex('auth_scim_managed_credential_credential_id_key').on(t.credentialId),
    uniqueIndex('auth_scim_managed_credential_active_slot_key_key').on(t.activeSlotKey),
  ],
);

export const authScimManagedConnectionEvent = pgTable(
  'auth_scim_managed_connection_event',
  {
    id: text('id').primaryKey(),
    connectionRecordId: text('connection_record_id')
      .notNull()
      .references(() => authScimManagedConnection.id, { onDelete: 'cascade' }),
    eventKey: text('event_key').notNull(),
    sequence: integer('sequence').notNull(),
    type: text('type').notNull(),
    actorId: text('actor_id').notNull(),
    credentialId: text('credential_id'),
    createdAt: timestamptz('created_at').notNull(),
  },
  (t) => [
    index('auth_scim_managed_connection_event_connection_record_id_idx').on(t.connectionRecordId),
    uniqueIndex('auth_scim_managed_connection_event_event_key_key').on(t.eventKey),
  ],
);

export const authScimConnectionBinding = pgTable(
  'auth_scim_connection_binding',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    connectionKey: text('connection_key').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    decommissionedAt: timestamptz('decommissioned_at'),
    decommissionStatus: text('decommission_status').notNull(),
    decommissionCursorUserId: text('decommission_cursor_user_id'),
    decommissionReconciledUserCount: integer('decommission_reconciled_user_count').notNull(),
    decommissionBatchCount: integer('decommission_batch_count').notNull(),
    decommissionRevision: integer('decommission_revision').notNull(),
    decommissionCompletedAt: timestamptz('decommission_completed_at'),
    decommissionLeaseId: text('decommission_lease_id'),
    decommissionLeaseExpiresAt: timestamptz('decommission_lease_expires_at'),
  },
  (t) => [
    index('auth_scim_connection_binding_connection_id_idx').on(t.connectionId),
    uniqueIndex('auth_scim_connection_binding_connection_key_key').on(t.connectionKey),
  ],
);

export const authScimIdentityTombstone = pgTable(
  'auth_scim_identity_tombstone',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    externalId: text('external_id').notNull(),
    externalIdKey: text('external_id_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    profile: text('profile').notNull(),
    deletedAt: timestamptz('deleted_at').notNull(),
  },
  (t) => [
    index('auth_scim_identity_tombstone_connection_id_idx').on(t.connectionId),
    index('auth_scim_identity_tombstone_provisioning_domain_id_idx').on(t.provisioningDomainId),
    uniqueIndex('auth_scim_identity_tombstone_external_id_key_key').on(t.externalIdKey),
    index('auth_scim_identity_tombstone_user_id_idx').on(t.userId),
  ],
);

export const authScimSubject = pgTable(
  'auth_scim_subject',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    profileSourceId: text('profile_source_id'),
    revision: integer('revision').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('auth_scim_subject_user_id_key').on(t.userId),
    index('auth_scim_subject_profile_source_id_idx').on(t.profileSourceId),
  ],
);

export const authScimUser = pgTable(
  'auth_scim_user',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    connectionUserKey: text('connection_user_key').notNull(),
    userName: text('user_name').notNull(),
    userNameKey: text('user_name_key').notNull(),
    primaryEmail: text('primary_email').notNull(),
    workEmailValueIndex: text('work_email_value_index').notNull(),
    emailValueIndex: text('email_value_index').notNull(),
    displayName: text('display_name').notNull(),
    formattedName: text('formatted_name').notNull(),
    givenName: text('given_name'),
    familyName: text('family_name'),
    serializedEmails: text('serialized_emails').notNull(),
    serializedAttributes: text('serialized_attributes'),
    externalId: text('external_id'),
    externalIdKey: text('external_id_key'),
    active: boolean('active').notNull(),
    orderKey: text('order_key').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    index('auth_scim_user_connection_id_idx').on(t.connectionId),
    index('auth_scim_user_provisioning_domain_id_idx').on(t.provisioningDomainId),
    index('auth_scim_user_user_id_idx').on(t.userId),
    uniqueIndex('auth_scim_user_connection_user_key_key').on(t.connectionUserKey),
    uniqueIndex('auth_scim_user_user_name_key_key').on(t.userNameKey),
    uniqueIndex('auth_scim_user_external_id_key_key').on(t.externalIdKey),
    uniqueIndex('auth_scim_user_order_key_key').on(t.orderKey),
  ],
);

export const authScimProjectionGrant = pgTable(
  'auth_scim_projection_grant',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    scimUserId: text('scim_user_id')
      .notNull()
      .references(() => authScimUser.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    sourceValue: text('source_value'),
    role: text('role').notNull(),
    grantKey: text('grant_key').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    index('auth_scim_projection_grant_connection_id_idx').on(t.connectionId),
    index('auth_scim_projection_grant_provisioning_domain_id_idx').on(t.provisioningDomainId),
    index('auth_scim_projection_grant_scim_user_id_idx').on(t.scimUserId),
    index('auth_scim_projection_grant_user_id_idx').on(t.userId),
    uniqueIndex('auth_scim_projection_grant_grant_key_key').on(t.grantKey),
  ],
);

export const authScimGroup = pgTable(
  'auth_scim_group',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    provisioningDomainId: text('provisioning_domain_id').notNull(),
    revision: integer('revision').notNull(),
    displayName: text('display_name').notNull(),
    displayNameKey: text('display_name_key').notNull(),
    externalId: text('external_id'),
    externalIdKey: text('external_id_key'),
    orderKey: text('order_key').notNull(),
    createdAt: timestamptz('created_at').notNull(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    index('auth_scim_group_connection_id_idx').on(t.connectionId),
    index('auth_scim_group_provisioning_domain_id_idx').on(t.provisioningDomainId),
    uniqueIndex('auth_scim_group_display_name_key_key').on(t.displayNameKey),
    uniqueIndex('auth_scim_group_external_id_key_key').on(t.externalIdKey),
    uniqueIndex('auth_scim_group_order_key_key').on(t.orderKey),
  ],
);

export const authScimGroupMember = pgTable(
  'auth_scim_group_member',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id').notNull(),
    groupId: text('group_id')
      .notNull()
      .references(() => authScimGroup.id, { onDelete: 'cascade' }),
    scimUserId: text('scim_user_id')
      .notNull()
      .references(() => authScimUser.id, { onDelete: 'cascade' }),
    membershipKey: text('membership_key').notNull(),
    createdAt: timestamptz('created_at').notNull(),
  },
  (t) => [
    index('auth_scim_group_member_connection_id_idx').on(t.connectionId),
    index('auth_scim_group_member_group_id_idx').on(t.groupId),
    index('auth_scim_group_member_scim_user_id_idx').on(t.scimUserId),
    uniqueIndex('auth_scim_group_member_membership_key_key').on(t.membershipKey),
  ],
);
