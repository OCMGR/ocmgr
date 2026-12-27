import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { tagMember } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('members terminal parity', () => {
  let t: TestDatabase, ws: string, member: string, staff: string;
  const call = async (...args: string[]) =>
    JSON.parse(
      (
        await exec(process.execPath, [CLI_BIN, ...args, '--json'], {
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws, OCMGR_ACTOR: 'Sam' },
        })
      ).stdout,
    );
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      member = a.memberId;
      staff = b.memberId;
      await tagMember(tx, { memberId: staff, tag: 'team' });
      const [x, y] = [a.id, b.id].sort() as [string, string];
      await tx
        .insert(schema.reviewItems)
        .values({ aIdentityId: x, bIdentityId: y, score: 0.95, logit: 3, breakdown: {} });
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.com',
          kind: 'email_domain',
          name: 'Example',
          domain: 'example.com',
          memberCount: 1,
        })
        .returning();
      if (!organisation) throw new Error('missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: organisation.id, memberId: member });
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  it('defaults search and export to community and supports both team flags', async () => {
    expect(
      (await call('members', 'search')).members.map((m: { memberId: string }) => m.memberId),
    ).toEqual([member]);
    expect((await call('members', 'search', '--team')).members).toHaveLength(2);
    expect((await call('members', 'search', '--no-team')).members).toHaveLength(1);
    expect((await call('export')).members).toHaveLength(1);
    expect((await call('export', '--team')).members).toHaveLength(2);
  });
  it('starts paging reads with an empty shell cursor, including inherited feed flags', async () => {
    expect((await call('members', 'search', '--cursor', '')).members).toMatchObject([
      { memberId: member },
    ]);
    expect((await call('activity', '--cursor', '', 'threads')).threads).toEqual([]);
    // Tagging the staff member above records an outbound event.
    expect((await call('events', 'list', '--cursor', '')).events).toEqual(
      (await call('events', 'list')).events,
    );
    expect(
      (await call('organisations', 'list', '--cursor', '', '--min-members', '1')).organisations,
    ).toMatchObject([{ key: 'domain:example.com' }]);
  });
  it('creates a retry id for a note and edits/deletes it as its terminal author', async () => {
    const note = await call('notes', 'add', 'member', member, '--body', 'Original');
    expect(note.createdBy).toEqual({ type: 'operator', id: 'Sam' });
    await expect(
      call('notes', 'update', note.id, '--body', 'Wrong', '--actor', 'Pat'),
    ).rejects.toThrow();
    expect(await call('notes', 'update', note.id, '--body', 'Corrected')).toMatchObject({
      body: 'Corrected',
    });
    expect(await call('notes', 'delete', note.id)).toMatchObject({ deleted: true });
  });
  it('refuses a missing actor instead of consuming --dry-run and writing bulk tags', async () => {
    const before = await t.db.tenant(ws, (tx) => tx.select().from(schema.memberTags));
    expect(
      await call('tags', 'bulk', 'preview-only', '--all', '--actor=--dry-run', '--dry-run'),
    ).toMatchObject({ dryRun: true });
    const result = call('tags', 'bulk', 'preview-only', '--all', '--actor', '--dry-run');
    await expect.soft(result).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--actor'),
    });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.memberTags))).toEqual(before);
  });
  it('refuses a blank bulk selector instead of implicitly selecting all members', async () => {
    await expect(call('tags', 'bulk', 'champion', '--query', '   ')).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--query'),
    });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.memberTags))).toMatchObject([
      { memberId: staff },
    ]);
    expect(await call('tags', 'bulk', 'champion', '--all', '--dry-run')).toMatchObject({
      selected: 1,
    });
  });
  it('selects filters atomically for bulk tags and segments, with dry runs', async () => {
    const filter = JSON.stringify({ field: 'contact.is_team', op: 'is', value: false });
    expect(await call('tags', 'bulk', 'champion', '--filter', filter, '--dry-run')).toMatchObject({
      selected: 1,
    });
    expect((await call('members', 'search', '--tag', 'champion')).members).toHaveLength(0);
    expect(await call('tags', 'bulk', 'champion', '--filter', filter)).toMatchObject({
      selected: 1,
    });
    const segment = await call('segments', 'create', 'Speakers');
    await expect(call('segments', 'add', segment.id, '--organisation', '')).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--organisation'),
    });
    expect(
      await call('segments', 'add', segment.id, '--filter', filter, '--dry-run'),
    ).toMatchObject({ selected: 1, added: 1 });
    expect(await call('segments', 'add', segment.id, '--filter', filter)).toMatchObject({
      selected: 1,
      added: 1,
    });
    expect(await call('segments', 'add', segment.id, '--tag', 'champion')).toMatchObject({
      selected: 1,
      added: 0,
    });
  });
  it('applies selections larger than one engine batch and rolls the entire dry run back', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const members = Array.from({ length: 501 }, () => ({ id: randomUUID() }));
      await tx.insert(schema.members).values(members);
      await tx.insert(schema.identities).values(
        members.map(({ id }) => ({
          memberId: id,
          connectionId,
          sourceKind: 'github' as const,
          externalId: id,
        })),
      );
    });
    const selected = ['--workspace', workspace, '--all'];
    expect(await call('tags', 'bulk', 'large', ...selected, '--dry-run')).toMatchObject({
      selected: 501,
    });
    expect(await t.db.tenant(workspace, (tx) => tx.select().from(schema.memberTags))).toHaveLength(
      0,
    );
    expect(await call('tags', 'bulk', 'large', ...selected)).toMatchObject({ selected: 501 });
    expect(await t.db.tenant(workspace, (tx) => tx.select().from(schema.memberTags))).toHaveLength(
      501,
    );
    const segment = await call('segments', 'create', 'Large selection', '--workspace', workspace);
    expect(await call('segments', 'add', segment.id, ...selected)).toMatchObject({ selected: 501 });
    expect(
      await t.db.tenant(workspace, (tx) => tx.select().from(schema.segmentMemberships)),
    ).toHaveLength(501);
  });
  it('decides the next queue position and validates history filters', async () => {
    expect(
      await call('review', 'decide', '--rank', '1', '--skip', '--reason', 'Later'),
    ).toMatchObject({ status: 'skipped' });
    expect((await call('audit', 'list', '--actor-type', 'operator')).events.length).toBeGreaterThan(
      0,
    );
    expect((await call('audit', 'list', '--kind', 'erasure-refusals')).events).toEqual([]);
    expect((await call('audit', 'list', '--action', 'segment.updated')).events).toEqual([]);
    await expect(call('audit', 'list', '--action', 'not.a.real.action')).rejects.toThrow();
  });
  it('exports an organisation selected by its key', async () => {
    const result = await call(
      'organisations',
      'export',
      '--format',
      'json',
      '--organisation',
      'domain:example.com',
      '--min-members',
      '0',
    );
    expect(result.organisations).toMatchObject([{ key: 'domain:example.com', name: 'Example' }]);
  });
  it('rejects an unknown organisation before printing a CSV header', async () => {
    await expect(
      exec(
        process.execPath,
        [CLI_BIN, 'organisations', 'export', '--organisation', 'domain:missing.invalid'],
        {
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        },
      ),
    ).rejects.toMatchObject({ stdout: '' });
  });
});
