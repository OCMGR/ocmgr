import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createApiKey, createDb, resolveApiKey, revokeApiKey, schema } from '@ocmgr/db';
import { checkCanaries, createVault, rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  connectionActivated,
  connectionNeedsReauth,
} from '../../engine/src/connection-activation.js';
import { backupAndRecord, DECISION_TABLES, pgDumpConnection } from '../src/commands/backup.js';
import { pgRestore, resolveDump } from '../src/commands/restore.js';
import {
  decodeCopyField,
  overlayDecisions,
  overlayOrder,
  parseCopyHeader,
  pgRestoreFor,
} from '../src/commands/restore-decisions.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();
const execFileAsync = promisify(execFile);

function urlFor(database: TestDatabase): string {
  const url = new URL(databaseUrl() as string);
  url.pathname = `/${database.name}`;
  return url.toString();
}

describe('hourly archive parsing', () => {
  it('decodes COPY text fields, including escapes and NULL', () => {
    expect(decodeCopyField('\\N')).toBeNull();
    expect(decodeCopyField('plain')).toBe('plain');
    expect(decodeCopyField('a\\tb\\nc\\\\d')).toBe('a\tb\nc\\d');
    expect(decodeCopyField('\\x41\\101')).toBe('AA');
    expect(decodeCopyField('\\\\x0102')).toBe('\\x0102');
  });
  it('reads a COPY header with quoted columns, and nothing else', () => {
    expect(parseCopyHeader('COPY public.reports (id, "order", sql) FROM stdin;')).toEqual({
      table: 'reports',
      columns: ['id', 'order', 'sql'],
    });
    expect(parseCopyHeader('COPY pgboss.job (id) FROM stdin;')).toBeNull();
  });
  it('puts keys and revocations first, and parents before children', () => {
    const parents = new Map([
      ['links', []],
      ['member_tags', ['tags']],
      ['connections', []],
      ['sinks', ['connections', 'segments']],
    ]);
    expect(
      overlayOrder(
        [
          'sinks',
          'member_tags',
          'links',
          'tags',
          'negative_assertions',
          'workspace_keys',
          'connections',
          'segments',
        ],
        parents,
      ),
    ).toEqual([
      'workspace_keys',
      'negative_assertions',
      'links',
      'tags',
      'member_tags',
      'segments',
      'connections',
      'sinks',
    ]);
  });
});

describe.skipIf(databaseUrl() === null || !tools.all)('hourly decision recovery', () => {
  it('recovers rotated connection credentials and API-key issuance and revocation', async () => {
    const source = await freshDatabase();
    const restored = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-decisions-'));
    try {
      const workspaceId = await seedWorkspace(source.system);
      // Decision dumps are data-only rescue archives, not full databases.
      // Supply the existing workspace anchor in an already migrated database.
      await restored.superuser.query(
        'insert into workspaces (id, name, slug) values ($1, $2, $2)',
        [workspaceId, 'decision-recovery'],
      );
      const masterKeys = `test:${randomBytes(32).toString('base64')}`;
      const vault = createVault({ masterKeys });
      const plaintext = Buffer.from('{"token":"synthetic-backup-test"}');
      const { connectionId, revoked, active, beforeRotation } = await source.db.tenant(
        workspaceId,
        async (tx) => {
          const connectionId = await seedConnection(tx);
          const crypto = await vault.forWorkspace(tx);
          await tx
            .update(schema.connections)
            .set({
              credentialsEnc: crypto.encrypt(
                'connections',
                'credentials_enc',
                connectionId,
                plaintext,
              ),
            })
            .where(eq(schema.connections.id, connectionId));
          const revoked = await createApiKey(tx, {
            name: 'revoked before hourly backup',
            scopes: ['read'],
            createdBy: { type: 'system' },
          });
          const active = await createApiKey(tx, {
            name: 'issued before hourly backup',
            scopes: ['write'],
            createdBy: { type: 'system' },
          });
          const [key] = await tx.select().from(schema.workspaceKeys);
          return { connectionId, revoked, active, beforeRotation: key?.wrappedDek };
        },
      );
      // These changes happen after the key state available in a nightly dump.
      await source.db.tenant(workspaceId, async (tx) => {
        await rotateWorkspace(tx, masterKeys);
        await revokeApiKey(tx, revoked.id);
      });
      const backup = await backupAndRecord(
        urlFor(source),
        { dir, recipient: null, s3: null, decisions: true },
        {},
      );
      expect(backup.status).toBe('ok');
      if (backup.result === null) throw new Error('hourly backup was not created');
      const dump = await resolveDump(backup.result.path, {});
      await pgRestore(urlFor(restored), dump, null);

      const recovered = await restored.db.tenant(workspaceId, async (tx) => {
        const [connection] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, connectionId));
        const [key] = await tx.select().from(schema.workspaceKeys);
        expect(key?.wrappedDek).toBeDefined();
        expect(key?.wrappedDek).not.toEqual(beforeRotation);
        if (!connection?.credentialsEnc) throw new Error('missing restored credentials');
        return (await vault.forWorkspace(tx)).decrypt(
          'connections',
          'credentials_enc',
          connectionId,
          connection.credentialsEnc,
        );
      });
      expect(recovered).toEqual(plaintext);
      expect(await checkCanaries(restored.db, masterKeys)).toEqual([
        expect.objectContaining({ ok: true, workspaces: 1, failed: 0 }),
      ]);
      expect(await resolveApiKey(restored.db, active.token)).toMatchObject({ ok: true });
      expect(await resolveApiKey(restored.db, revoked.token)).toEqual({
        ok: false,
        reason: 'revoked',
      });
    } finally {
      await Promise.all([
        source.close(),
        restored.close(),
        rm(dir, { recursive: true, force: true }),
      ]);
    }
  }, 300_000);

  it('restores authored records, reversals and filter-member status with existing graph anchors', async () => {
    const source = await freshDatabase();
    const restored = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-decisions-authored-'));
    const authoredTables = [
      'notes',
      'note_revisions',
      'reports',
      'report_stars',
      'organisation_aliases',
      'organisation_exclusions',
      'organisation_tags',
      'organisation_custom_values',
      'activity_tags',
      'sinks',
      'segment_memberships',
    ];
    try {
      const workspaceId = await seedWorkspace(source.system);
      await restored.superuser.query(
        'insert into workspaces (id, name, slug) values ($1, $2, $2)',
        [workspaceId, 'authored-recovery'],
      );
      const anchors = await source.db.tenant(workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx);
        const person = await seedIdentity(tx, connectionId, { activity: 1 });
        const [event] = await tx.select().from(schema.activityEvents);
        const [organisation] = await tx
          .insert(schema.organisations)
          .values({ key: 'domain:example.com', kind: 'email_domain', name: 'Example' })
          .returning();
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: 'Follow up' })
          .returning();
        const [tag] = await tx.insert(schema.tags).values({ name: 'Champion' }).returning();
        const [field] = await tx
          .insert(schema.customFields)
          .values({ key: 'account_owner', name: 'Account owner', subject: 'organisation' })
          .returning();
        if (!event || !organisation || !segment || !tag || !field)
          throw new Error('missing fixture row');
        const [note] = await tx
          .insert(schema.notes)
          .values({
            organisationId: organisation.id,
            body: 'Revised account plan',
            requestId: 'backup-note',
            createdByType: 'user',
            createdById: 'operator',
          })
          .returning();
        if (!note) throw new Error('missing note');
        await tx.insert(schema.noteRevisions).values({ noteId: note.id, body: 'Original plan' });
        const [report] = await tx
          .insert(schema.reports)
          .values({
            name: 'My report',
            sql: 'select 1 as total',
            createdBy: 'user:operator',
            pinned: true,
            tags: ['Review'],
            viaAgent: true,
          })
          .returning();
        if (!report) throw new Error('missing report');
        await tx.insert(schema.reportStars).values({ actor: 'user:operator', reportId: report.id });
        await tx.insert(schema.organisationAliases).values({
          canonicalKey: organisation.key,
          aliasKey: 'github:example',
          createdByType: 'user',
          createdById: 'operator',
          removedAt: new Date('2026-10-01T12:00:00Z'),
        });
        await tx.insert(schema.organisationExclusions).values({
          key: organisation.key,
          reason: 'Personal domain',
          excludedByType: 'user',
          excludedById: 'operator',
          endedAt: new Date('2026-10-01T12:00:00Z'),
          endedByType: 'user',
          endedById: 'restorer',
        });
        await tx
          .insert(schema.organisationTags)
          .values({ organisationId: organisation.id, tagId: tag.id });
        await tx.insert(schema.organisationCustomValues).values({
          organisationId: organisation.id,
          fieldId: field.id,
          value: 'Account team',
        });
        await tx.insert(schema.activityTags).values({
          activityEventId: event.id,
          tagId: tag.id,
          removedAt: new Date('2026-10-01T12:00:00Z'),
        });
        await tx.insert(schema.sinks).values({
          name: 'Selected champions',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          topics: ['member.updated'],
          filter: { segment_id: segment.id },
          createdById: 'operator',
        });
        await tx.insert(schema.segmentMemberships).values({
          segmentId: segment.id,
          memberId: person.memberId,
          kind: 'filter',
          status: 'contacted',
          setByType: 'user',
          setById: 'operator',
          snoozedUntil: new Date('2026-11-01T12:00:00Z'),
        });
        return {
          members: await tx.select().from(schema.members),
          identities: await tx.select().from(schema.identities),
          events: await tx.select().from(schema.activityEvents),
          organisations: await tx.select().from(schema.organisations),
        };
      });
      const backup = await backupAndRecord(
        urlFor(source),
        { dir, recipient: null, s3: null, decisions: true },
        {},
      );
      if (backup.result === null) throw new Error('hourly backup was not created');
      const archive = backup.result.path;
      // `--list` names no server, so Ubuntu's pg_wrapper would run the default
      // cluster's client, which may be older than the archive: use the same
      // resolution `restore --decisions` does.
      const { stdout: contents } = await execFileAsync(await pgRestoreFor(17), ['--list', archive]);
      for (const table of [...authoredTables, 'workspace_keys', 'vault_canary', 'api_keys'])
        expect(contents).toContain(`TABLE DATA public ${table} `);
      for (const table of ['observations', 'activity_events', 'audit_events'])
        expect(contents).not.toContain(`TABLE DATA public ${table} `);

      // A rescue preserves IDs. Restore connections first, then supply the
      // referenced graph rows from the full backup before restoring decisions.
      // No constraints are disabled, so missing dependencies fail this test.
      const connection = pgDumpConnection(urlFor(restored));
      const restoreTables = (tables: readonly string[]) =>
        execFileAsync(
          'pg_restore',
          ['--no-owner', ...connection.args, ...tables.map((table) => `--table=${table}`), archive],
          { env: { ...process.env, ...connection.env } },
        );
      await restoreTables(['connections']);
      await restored.db.tenant(workspaceId, async (tx) => {
        await tx.insert(schema.members).values(anchors.members);
        await tx.insert(schema.identities).values(anchors.identities);
        await tx.insert(schema.activityEvents).values(anchors.events);
        await tx.insert(schema.organisations).values(anchors.organisations);
      });
      await restoreTables(DECISION_TABLES.filter((table) => table !== 'connections'));
      for (const table of authoredTables) {
        const readRows = (database: TestDatabase) =>
          database.db.tenant(
            workspaceId,
            async (tx) =>
              (await tx.execute(sql`select to_jsonb(t) as row from ${sql.identifier(table)} t`))
                .rows,
          );
        const expected = await readRows(source);
        expect(expected, table).toHaveLength(1);
        expect(await readRows(restored), table).toEqual(expected);
      }
    } finally {
      await Promise.all([
        source.close(),
        restored.close(),
        rm(dir, { recursive: true, force: true }),
      ]);
    }
  }, 300_000);

  it('fails loudly when a decision table no longer exists, rather than leaving it out', async () => {
    // pg_dump skips an unmatched `--table` when another one matches, so a
    // renamed table would silently vanish from every hourly archive.
    const source = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-decisions-missing-'));
    try {
      await expect(
        backupAndRecord(
          urlFor(source),
          {
            dir,
            recipient: null,
            s3: null,
            decisions: true,
            onlyTables: [...DECISION_TABLES, 'renamed_decision_table'],
          },
          {},
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining('pg_dump exited'),
        hint: expect.stringContaining('renamed_decision_table'),
      });
      const { rows } = await source.superuser.query<{ status: string }>(
        `select status from ops.backup_runs where kind = 'decisions'`,
      );
      expect(rows.map((r) => r.status)).toEqual(['failed']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await source.close();
    }
  }, 300_000);

  it('fails rather than recording zero migrations when the migration table cannot be read', async () => {
    // `migrations: 0` in a manifest makes `restore-test` reject a good backup
    // and hides that the dump could not see the migration history.
    const source = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-backup-migrations-'));
    try {
      await source.superuser.query(
        'alter table drizzle.__drizzle_migrations rename to __drizzle_migrations_moved',
      );
      await expect(
        backupAndRecord(urlFor(source), { dir, recipient: null, s3: null, decisions: true }, {}),
      ).rejects.toMatchObject({ message: expect.stringContaining('migration') });
      const { rows } = await source.superuser.query<{ status: string }>(
        `select status from ops.backup_runs where kind = 'decisions'`,
      );
      expect(rows.map((r) => r.status)).toEqual(['failed']);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await source.close();
    }
  }, 300_000);

  it('puts an hourly archive back on top of the nightly dump it follows', async () => {
    // A plain data restore into a restored nightly collides with every key it
    // already holds. `restore --decisions` overlays the hourly archive instead.
    const source = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-decisions-overlay-'));
    const target = `cf_overlay_${randomBytes(6).toString('hex')}`;
    const targetUrl = (() => {
      const url = new URL(databaseUrl() as string);
      url.pathname = `/${target}`;
      return url.toString();
    })();
    try {
      const workspaceId = await seedWorkspace(source.system);
      const masterKeys = `test:${randomBytes(32).toString('base64')}`;
      const vault = createVault({ masterKeys });
      const plaintext = Buffer.from('{"token":"synthetic-overlay-test"}');
      const night = await source.db.tenant(workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ status: 'paused' })
          .where(eq(schema.connections.id, connectionId));
        const a = await seedIdentity(tx, connectionId, { activity: 2 });
        const b = await seedIdentity(tx, connectionId, { activity: 1 });
        const crypto = await vault.forWorkspace(tx);
        await tx
          .update(schema.connections)
          .set({
            credentialsEnc: crypto.encrypt(
              'connections',
              'credentials_enc',
              connectionId,
              plaintext,
            ),
          })
          .where(eq(schema.connections.id, connectionId));
        const [tag] = await tx.insert(schema.tags).values({ name: 'Champion' }).returning();
        if (!tag) throw new Error('missing tag');
        await tx.insert(schema.memberTags).values({ memberId: b.memberId, tagId: tag.id });
        const key = await createApiKey(tx, {
          name: 'revoked during the day',
          scopes: ['read'],
          createdBy: { type: 'system' },
        });
        return { connectionId, a, b, tag, key };
      });
      const nightly = await backupAndRecord(urlFor(source), { dir, recipient: null, s3: null }, {});
      if (nightly.result === null) throw new Error('nightly backup was not created');

      // The afternoon: a merge, a key rotation, a revocation, an untag, a note
      // on a member the nightly dump has, and one on a member it does not.
      const late = await source.db.tenant(workspaceId, async (tx) => {
        await connectionNeedsReauth(tx, night.connectionId);
        await linkPair(tx, night.a.id, night.b.id, {
          method: 'manual',
          createdBy: { type: 'user', id: 'operator' },
        });
        await rotateWorkspace(tx, masterKeys);
        await revokeApiKey(tx, night.key.id);
        await tx.delete(schema.memberTags).where(eq(schema.memberTags.tagId, night.tag.id));
        const c = await seedIdentity(tx, night.connectionId);
        const notes = await tx
          .insert(schema.notes)
          .values([
            {
              memberId: await memberOf(tx, night.a.id),
              body: 'Met at the meetup',
              requestId: 'overlay-kept',
              createdByType: 'user',
              createdById: 'operator',
            },
            {
              memberId: c.memberId,
              body: 'About somebody the nightly never saw',
              requestId: 'overlay-skipped',
              createdByType: 'user',
              createdById: 'operator',
            },
          ])
          .returning();
        return { notes };
      });
      const hourly = await backupAndRecord(
        urlFor(source),
        { dir, recipient: null, s3: null, decisions: true },
        {},
      );
      if (hourly.result === null) throw new Error('hourly backup was not created');

      await source.superuser.query(`create database "${target}"`);
      const nightlyDump = await resolveDump(nightly.result.path, {});
      await pgRestore(targetUrl, nightlyDump, null);
      const hourlyDump = await resolveDump(hourly.result.path, {});

      // A full dump is not an overlay, and is refused before anything is written.
      await expect(overlayDecisions(targetUrl, nightlyDump, null)).rejects.toMatchObject({
        code: 'USAGE',
      });

      const pool = new pg.Pool({ connectionString: targetUrl, max: 2 });
      // Forced database cleanup can emit errors on pooled clients.
      pool.on('error', () => {});
      const restored = createDb(pool);
      try {
        const separate = async () =>
          restored.tenant(workspaceId, async (tx) => [
            await memberOf(tx, night.a.id),
            await memberOf(tx, night.b.id),
          ]);
        const [beforeA, beforeB] = await separate();
        expect(beforeA).not.toBe(beforeB);
        expect(await resolveApiKey(restored, night.key.token)).toMatchObject({ ok: true });

        const dry = await overlayDecisions(targetUrl, hourlyDump, null, { dryRun: true });
        expect(dry.dryRun).toBe(true);
        expect(await resolveApiKey(restored, night.key.token)).toMatchObject({ ok: true });

        const applied = await overlayDecisions(targetUrl, hourlyDump, null);
        const row = (table: string) => applied.tables.find((t) => t.table === table);
        expect(dry.tables).toEqual(applied.tables);
        expect(row('links')).toMatchObject({ inserted: 1, skipped: 0 });
        expect(row('api_keys')).toMatchObject({ updated: 1 });
        expect(row('workspace_keys')).toMatchObject({ updated: 1 });
        expect(row('notes')).toMatchObject({ inArchive: 2, inserted: 1, skipped: 1 });
        // Removed after the nightly dump: counted, and never deleted.
        expect(row('member_tags')).toMatchObject({ inArchive: 0, notInArchive: 1 });
        expect(applied.membership).toEqual([
          expect.objectContaining({ workspaceId, repointed: 1 }),
        ]);

        const [afterA, afterB] = await separate();
        expect(afterA).toBe(afterB);
        expect(await resolveApiKey(restored, night.key.token)).toEqual({
          ok: false,
          reason: 'revoked',
        });
        const recovered = await restored.tenant(workspaceId, async (tx) => {
          const [connection] = await tx
            .select()
            .from(schema.connections)
            .where(eq(schema.connections.id, night.connectionId));
          if (!connection?.credentialsEnc) throw new Error('missing restored credentials');
          const notes = await tx.select().from(schema.notes);
          return {
            notes: notes.map((n) => n.id),
            plaintext: (await vault.forWorkspace(tx)).decrypt(
              'connections',
              'credentials_enc',
              night.connectionId,
              connection.credentialsEnc,
            ),
          };
        });
        expect(recovered.plaintext).toEqual(plaintext);
        expect(recovered.notes).toEqual([late.notes[0]?.id]);
        expect(await checkCanaries(restored, masterKeys)).toEqual([
          expect.objectContaining({ ok: true, failed: 0 }),
        ]);

        // Running it again changes nothing.
        const again = await overlayDecisions(targetUrl, hourlyDump, null);
        for (const t of again.tables) expect(t, t.table).toMatchObject({ inserted: 0, updated: 0 });
        // Pause memory must survive a real decisions overlay: audit events are
        // deliberately absent from the hourly archive.
        await restored.tenant(workspaceId, async (tx) => {
          expect(
            (
              await tx.execute(
                sql`select id from audit_events where action = 'connection.reauth_required'`,
              )
            ).rows,
          ).toHaveLength(0);
          const read = async () =>
            (
              await tx
                .select()
                .from(schema.connections)
                .where(eq(schema.connections.id, night.connectionId))
            )[0];
          expect((await read())?.status).toBe('needs_reauth');
          await tx
            .update(schema.connections)
            .set({ status: 'active' })
            .where(eq(schema.connections.id, night.connectionId));
          await connectionActivated(tx, night.connectionId);
          expect((await read())?.status).toBe('paused');
          expect((await read())?.config._reauthPriorStatus).toBeUndefined();
          await tx
            .update(schema.connections)
            .set({ status: 'active' })
            .where(eq(schema.connections.id, night.connectionId));
          await connectionActivated(tx, night.connectionId);
          expect((await read())?.status).toBe('active');
        });
      } finally {
        await pool.end();
      }
    } finally {
      await source.superuser.query(`drop database if exists "${target}" with (force)`);
      await Promise.all([source.close(), rm(dir, { recursive: true, force: true })]);
    }
  }, 300_000);
});
