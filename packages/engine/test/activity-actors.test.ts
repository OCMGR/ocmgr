import { randomUUID } from 'node:crypto';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)(
  'preserves actor fields, organisation preference and repeated actors through metadata recovery',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    const rich = randomUUID();
    const empty = randomUUID();
    const handled = randomUUID();
    const ws = await seedWorkspace(t.system);
    try {
      for (const table of [
        'members',
        'member_profiles',
        'identities',
        'activity_events',
        'tags',
        'member_tags',
        'organisations',
        'organisation_members',
      ])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      await t.superuser.query('analyze');
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) values(${rich}::uuid),(${empty}::uuid),(${handled}::uuid)`,
        );
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1,117)`,
        );
        await tx.execute(sql`insert into member_profiles(member_id,attrs)
          select id,jsonb_build_object('name','Person '||id,'title','Engineer') from members where id<>${empty}::uuid`);
        // No name, or a blank one: the handle stands in.
        await tx.execute(sql`update member_profiles set attrs=attrs||'{"name":" ","handle":"handled"}'
          where member_id=${handled}::uuid`);
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'github',id::text,id from members`);
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
          select ${c}::uuid,id,id::text,'comment',now()-interval '1 day','{}' from identities`);
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
          select ${c}::uuid,id,'repeat','comment',now(),'{}' from identities where member_id=${rich}::uuid`);
        await tx.execute(sql`insert into tags(name) values('Alpha'),('beta'),('team'),('Deleted')`);
        await tx.execute(
          sql`insert into tags(name) select 'Unused '||g from generate_series(1,100)g`,
        );
        await tx.execute(sql`insert into member_tags(member_id,tag_id)
          select m.id,t.id from members m cross join tags t
          where m.id<>${empty}::uuid and (t.name in('Alpha','beta','Deleted') or (t.name='team' and m.id=${rich}::uuid))`);
        // A retained assignment must not make a soft-deleted label visible.
        await tx.execute(sql`update tags set deleted_at=now() where name='Deleted'`);
        await tx.execute(sql`insert into organisations(key,kind,name,member_count) values
          ('github:large','github_org','Large Github',1000),
          ('domain:z.test','email_domain','Zed',10),
          ('domain:a.test','email_domain','Alpha Org',10),
          ('domain:small.test','email_domain','A Small',1)`);
        await tx.execute(sql`insert into organisations(key,kind,name)
          select 'github:unused'||g,'github_org','Unused '||g from generate_series(1,100)g`);
        await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
          select o.id,m.id from members m cross join organisations o
          where m.id<>${empty}::uuid and o.key in('github:large','domain:z.test','domain:a.test','domain:small.test')`);
      });
      let first: Awaited<ReturnType<typeof listActivity>> | undefined;
      for (const state of ['unseen', 'healthy']) {
        if (state === 'healthy') await t.superuser.query('analyze');
        meter.statements.length = 0;
        const page = await db.tenant(ws, (tx) =>
          listActivity(tx, { limit: 200, include: ['actor'] }),
        );
        expect(page.events).toHaveLength(121);
        expect(page.events.filter((e) => e.memberId === rich)).toHaveLength(2);
        for (const event of page.events) {
          expect(event.actorName).toBe(
            event.memberId === empty
              ? undefined
              : event.memberId === handled
                ? 'handled'
                : `Person ${event.memberId}`,
          );
          expect(event.actorTitle).toBe(event.memberId === empty ? undefined : 'Engineer');
          expect(event.actorOrganisation).toBe(event.memberId === empty ? undefined : 'Alpha Org');
          expect(event.actorTags).toEqual(
            event.memberId === empty
              ? []
              : event.memberId === rich
                ? ['Alpha', 'beta', 'team']
                : ['Alpha', 'beta'],
          );
          expect(event.team).toBe(event.memberId === rich);
        }
        const actor = meter.statements.find(
          (q) => q.text.includes('select m.id as member_id') && q.text.includes('as tag_names'),
        );
        expect(actor).toBeDefined();
        expect(actor?.text.includes('actor_tag_sample')).toBe(false);
        expect(actor?.text.includes('t.workspace_id = mt.workspace_id')).toBe(state === 'unseen');
        expect(actor?.text.includes('o.workspace_id = om.workspace_id')).toBe(state === 'unseen');
        if (first) expect(page).toEqual(first);
        else first = page;
      }
      meter.statements.length = 0;
      await db.tenant(ws, (tx) => listActivity(tx, { limit: 25 }));
      expect(meter.statements.some((q) => q.text.includes('as tag_names'))).toBe(false);
    } finally {
      await t.close();
    }
  },
);
