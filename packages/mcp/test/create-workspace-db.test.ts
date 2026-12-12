import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedAdditionalWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { create_workspace } from '../src/tools/operations.js';

describe.skipIf(databaseUrl() === null)('workspace tool live owner defense', () => {
  let t: TestDatabase;
  let parent: string;
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspaceWithOrganisation(t.system, 'MCP source');
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each(['member', 'viewer'] as const)(
    'refuses %s even if admin capability somehow passed the surface gate',
    async (role) => {
      const userId = randomUUID();
      await t.system
        .insert(schema.authUser)
        .values({ id: userId, name: role, email: `${role}@example.test` });
      await t.system
        .insert(schema.authMember)
        .values({ id: randomUUID(), organizationId: parent, userId, role });
      const ctx = directContext({
        db: t.db,
        workspaceId: parent,
        actor: { type: 'user', id: userId },
        writeEnabled: true,
        adminEnabled: true,
        createWorkspace: (input) =>
          seedAdditionalWorkspace(t, {
            ...input,
            origin: 'served',
            fromWorkspaceId: parent,
            creatorUserId: userId,
            addOwnerMember: true,
          }),
      });
      await expect(create_workspace.handler(ctx, { name: `${role} child` })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    },
  );
});
