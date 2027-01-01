/**
 * A tag name or custom-field key shaped like a uuid is still a name.
 * Lookup must prefer an existing id, then a matching name. A uuid with
 * neither match is a stale id and must not create a tag by accident.
 */
import { randomUUID } from 'node:crypto';
import type { ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  classifyError,
  createTag,
  deleteTag,
  getSegment,
  getTag,
  ingest,
  listMembers,
  searchMembers,
  setCustomField,
  TagNotFoundError,
  tagMember,
  tagMembers,
  tagOrganisation,
  untagOrganisation,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('uuid-shaped label names', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;
  let identityId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'ada',
            field: 'name' as ObservationField,
            value: 'Ada Lovelace',
            verified: false,
            observedAt: T0,
            ingestRunId: runId,
          },
        ],
        activities: [],
      });
      identityId = result.touchedIdentityIds[0] as string;
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identityId));
      memberId = row?.memberId as string;
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('reads legacy UUID-named tags but refuses new UUID names', async () => {
    const name = randomUUID();
    const [first] = await t.db.tenant(ws, (tx) =>
      tx.insert(schema.tags).values({ name }).returning(),
    );
    if (!first) throw new Error('missing legacy tag');
    expect((await t.db.tenant(ws, (tx) => getTag(tx, first.id))).name).toBe(name);
    await expect(t.db.tenant(ws, (tx) => createTag(tx, { name }))).rejects.toMatchObject({
      code: 'USAGE',
    });
  });

  it('refuses a uuid that names no tag rather than creating a tag called it', async () => {
    const stale = randomUUID();
    for (const write of [
      () => t.db.tenant(ws, (tx) => tagMember(tx, { memberId, tag: stale, actor: userActor })),
      () => t.db.tenant(ws, (tx) => tagMembers(tx, { memberIds: [memberId], tag: stale })),
    ]) {
      const error = await write().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(TagNotFoundError);
      expect(classifyError(error).code).toBe('NOT_FOUND');
    }
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.tags).where(eq(schema.tags.name, stale)),
    );
    expect(rows).toEqual([]);
  });

  it('refuses a stale tag id on an organisation, and finds an id in upper case', async () => {
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.organisations)
        .values({ key: 'domain:uuid-tags.test', kind: 'email_domain', name: 'Uuid Tags' }),
    );
    const stale = randomUUID();
    const error = await t.db
      .tenant(ws, (tx) =>
        tagOrganisation(tx, { organisation: 'domain:uuid-tags.test', tag: stale }),
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(error).toBeInstanceOf(TagNotFoundError);
    expect(classifyError(error).code).toBe('NOT_FOUND');
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.tags).where(eq(schema.tags.name, stale)),
    );
    expect(rows).toEqual([]);

    const tag = await t.db.tenant(ws, (tx) => createTag(tx, { name: 'Partner' }));
    const tagged = await t.db.tenant(ws, (tx) =>
      tagOrganisation(tx, { organisation: 'domain:uuid-tags.test', tag: tag.id.toUpperCase() }),
    );
    expect(tagged).toMatchObject({ tagId: tag.id, name: 'Partner', created: true });
    const untagged = await t.db.tenant(ws, (tx) =>
      untagOrganisation(tx, { organisation: 'domain:uuid-tags.test', tag: tag.id.toUpperCase() }),
    );
    expect(untagged).toMatchObject({ tagId: tag.id, removed: true });
  });

  /**
   * When one tag is named like another tag’s id, the id wins as `findTagRow`
   * decides it. Heap order must not determine which tag is added or removed.
   */
  it('on an organisation, an id names its tag even when another tag is named that id', async () => {
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.organisations)
        .values({ key: 'domain:uuid-shadow.test', kind: 'email_domain', name: 'Uuid Shadow' }),
    );
    const id = randomUUID();
    // The tag *named* that id is written first, so the table returns it first.
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.tags).values({ name: id, entityTypes: ['organization'] });
      await tx.insert(schema.tags).values({ id, name: 'Shadowed', entityTypes: ['organization'] });
    });
    const tagged = await t.db.tenant(ws, (tx) =>
      tagOrganisation(tx, { organisation: 'domain:uuid-shadow.test', tag: id }),
    );
    expect(tagged).toMatchObject({ tagId: id, name: 'Shadowed', created: true });
    const untagged = await t.db.tenant(ws, (tx) =>
      untagOrganisation(tx, { organisation: 'domain:uuid-shadow.test', tag: id }),
    );
    expect(untagged).toMatchObject({ tagId: id, removed: true });
  });

  it('resolves member filters ID first, even if the ID is archived', async () => {
    await t.db.tenant(ws, async (tx) => {
      const real = await createTag(tx, { name: 'ID wins' });
      const fallback = randomUUID();
      const [shadow, legacy] = await tx
        .insert(schema.tags)
        .values([{ name: real.id }, { name: fallback }])
        .returning();
      if (!shadow || !legacy) throw new Error('missing tags');
      await tagMember(tx, { memberId, tag: shadow.id });
      await tagMember(tx, { memberId, tag: legacy.id });
      const check = async () => {
        for (const read of [searchMembers, listMembers]) {
          const ref = real.id.toUpperCase();
          expect((await read(tx, { tags: [ref] })).total).toBe(0);
          expect((await read(tx, { tags: [ref, fallback] })).total).toBe(1);
          expect((await read(tx, { tags: [shadow.id] })).total).toBe(1);
        }
      };
      await check();
      await deleteTag(tx, { tag: real.id });
      await check();
    });
  });

  it('reads a legacy UUID-named segment by its stable id', async () => {
    const name = randomUUID();
    const [segment] = await t.db.tenant(ws, (tx) =>
      tx.insert(schema.segments).values({ name }).returning(),
    );
    if (!segment) throw new Error('missing legacy segment');
    expect((await t.db.tenant(ws, (tx) => getSegment(tx, segment.id))).name).toBe(name);
  });

  it('a uuid-shaped custom field key is set twice, not refused the second time', async () => {
    const key = randomUUID();
    const first = await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId, field: key, value: 'one' }),
    );
    const second = await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId, field: key, value: 'two' }),
    );
    expect(second).toMatchObject({ fieldId: first.fieldId, replaced: true, previousValue: 'one' });
  });
});
