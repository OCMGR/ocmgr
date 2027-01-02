import { membershipRecord, SKEW_MS } from '@ocmgr/db';
import type { TestDatabase } from '../../db/test/harness.js';

/**
 * Manual labels, migration steps and erasure hold the exclusive graph fence.
 * Even a matcher moving accounts under the shared fence must wait. Unrelated
 * account moves can interleave freely: only the owner at a write matters.
 *
 * Copies keep the original write stamp. Count the first appearance only,
 * including for historical imports that publish no events. A stamp identifies
 * a write, never its order. Keep this copy outside the erasure scan.
 */
export async function watchLabels(t: TestDatabase): Promise<void> {
  await t.superuser.query(`
    create table far_label_writes (
      n bigint default nextval('identity_moves_n_seq'), workspace_id uuid, member_id uuid,
      anchor uuid, action text, key uuid, value text, previous timestamptz, replaced text, stamp timestamptz,
      unique (workspace_id, action, key, stamp)
    );
    create function note_label() returns trigger language plpgsql security definer
    set search_path = pg_catalog, public as $$
    declare
      w far_label_writes;
    begin
      if tg_table_name = 'audit_events' then
        w.action := new.action;
        w.member_id := (new.subjects->>'memberId')::uuid;
        if new.action = 'member.redacted' then
          insert into far_label_writes(workspace_id,member_id,action,key)
          select new.workspace_id,w.member_id,'erase',account::uuid
          from jsonb_array_elements_text((new.subjects->'identityIds') ||
            coalesce(new.subjects->'twinIdentityIds','[]'::jsonb)) account;
          return new;
        elsif new.action = 'tag.deleted' then
          w.key := (new.subjects->>'tagId')::uuid;
        else
          w.key := (new.subjects->>'segmentId')::uuid;
          if new.action = 'segment.member_added' then
            select created_at into strict w.stamp from segment_members
              where member_id=w.member_id and segment_id=w.key;
          end if;
        end if;
      elsif tg_op = 'DELETE' then
        insert into far_label_writes(workspace_id,member_id,action,key)
        values(old.workspace_id,old.member_id,'untag',old.tag_id);
        return old;
      else
        w.member_id := new.member_id;
        if tg_table_name = 'notes' then
          w.action := 'note';
          w.key := new.id;
          w.value := new.body;
          w.stamp := new.created_at;
        elsif tg_table_name = 'member_tags' then
          w.action := 'tag';
          w.key := new.tag_id;
          w.stamp := new.created_at;
        else
          w.action := 'field';
          w.key := new.field_id;
          w.value := new.value;
          if tg_op = 'UPDATE' then
            w.previous := old.updated_at;
            w.replaced := old.value;
          end if;
          w.stamp := new.updated_at;
        end if;
      end if;
      insert into far_label_writes(workspace_id,member_id,anchor,action,key,value,previous,replaced,stamp)
      values(new.workspace_id,w.member_id,
        (select anchor_identity_id from members where id=w.member_id),
        w.action,w.key,w.value,w.previous,w.replaced,w.stamp)
      on conflict do nothing;
      return new;
    end $$;
    create trigger watch_audit after insert on audit_events for each row
      when (new.action in ('member.redacted','tag.deleted','segment.member_added','segment.member_removed'))
      execute function note_label();
    create trigger watch_note after insert on notes for each row
      when (new.member_id is not null) execute function note_label();
    create trigger watch_tag after insert on member_tags for each row execute function note_label();
    create trigger watch_untag after delete on member_tags for each row
      when (current_setting('world.untag',true) = 'yes') execute function note_label();
    create trigger watch_value after insert or update of value on member_custom_values for each row
      when (new.value is not null) execute function note_label();
  `);
}

type Step = {
  action:
    | 'move'
    | 'erase'
    | 'note'
    | 'tag'
    | 'untag'
    | 'tag.deleted'
    | 'field'
    | 'segment.member_added'
    | 'segment.member_removed';
  member: string;
  key: string;
  anchor: string | null;
  value: string | null;
  previous: string | null;
  replaced: string | null;
  stamp: string;
  at: Date;
};

/** Labels.tla's had, own and About, indexed by account even while rows are hidden. */
export async function checkLabels(
  t: TestDatabase,
  ws: string,
  segment: string,
  memberOf: ReadonlyMap<string, string>,
  erased: ReadonlySet<string>,
  bad: (rule: string, detail: unknown) => void,
): Promise<void> {
  const { rows: steps } = await t.superuser.query<Step>(
    `
    select m.n, 'move' as action, m.member_id as member, m.identity_id as key,
      null::uuid as anchor, null::text as value, null::text as previous, null::text as replaced, null::text as stamp, i.created_at as at
    from identity_moves m join identities i on i.id=m.identity_id where m.workspace_id=$1
    union all
    select n, action, member_id, key, anchor, value, previous::text, replaced, stamp::text, stamp
    from far_label_writes where workspace_id=$1 order by n`,
    [ws],
  );
  const owner = new Map<string, string>();
  const gone = new Set<string>();
  type Claim = {
    stamp: string;
    beside: string[];
    near: string[];
    value: string | null;
    unsure?: true;
  };
  type Claims = Map<string, Claim>;
  // The trigger tells us who was there. Only an arrival or departure
  // within the clock margin can also put an absent account there.
  const changes: { member: string; id: string; at: number }[] = [];
  if (erased.size) {
    const { rows } = await t.superuser.query<{ action: string; subjects: unknown; at: Date }>(
      `select action,subjects,created_at as at from audit_events where workspace_id=$1
        and action in ('member.merged','member.split','identity.split','cache.rebuilt')`,
      [ws],
    );
    for (const row of rows)
      for (const { identity, from, to } of membershipRecord(row.action, row.subjects).moves)
        for (const member of [from, to])
          changes.push({ member, id: identity, at: row.at.getTime() });
    const born = new Set<string>();
    for (const { action, key, member, at } of steps)
      if (action === 'move' && !born.has(key)) {
        born.add(key);
        changes.push({ member, id: key, at: at.getTime() });
      }
  }
  const had = new Map<string, Claims>();
  const picked: Claims = new Map();
  const own = new Map<string, Claims>();
  const notes = new Map<string, Claim & { about: string }>();
  for (const { action, member, key, anchor, value, previous, replaced, stamp, at } of steps) {
    if (action === 'move') {
      owner.set(key, member);
      continue;
    }
    if (action === 'erase') {
      gone.add(key);
      // As in erasure-label-returns, a write made during a wrong merge
      // is a copy of both people. A later move alone adds nobody.
      for (const people of [...had.values(), ...own.values(), picked])
        for (const [id, claim] of people)
          if (claim.beside.includes(key)) people.delete(id);
          else if (claim.near.includes(key)) claim.unsure = true;
      continue;
    }
    if (action === 'tag.deleted') {
      had.delete(key);
      continue;
    }
    if (
      (action === 'segment.member_added' || action === 'segment.member_removed') &&
      key !== segment
    )
      continue;
    const beside = [...owner].flatMap(([id, on]) => (on === member && !gone.has(id) ? [id] : []));
    if (action === 'untag' || action === 'segment.member_removed') {
      const people = action === 'untag' ? had.get(key) : picked;
      for (const id of beside) people?.delete(id);
      continue;
    }
    // A singleton need not have had its anchor pinned yet.
    const about = beside.length === 1 ? beside[0] : anchor;
    if (!about || !beside.includes(about)) {
      bad('LB write without a live anchor', { member, action, key, anchor, beside });
      continue;
    }
    const near = changes.flatMap((c) =>
      c.member === member && !gone.has(c.id) && Math.abs(c.at - at.getTime()) <= SKEW_MS
        ? [c.id]
        : [],
    );
    const claim = { stamp, beside, near, value };
    if (action === 'note' && value !== null) notes.set(key, { about, ...claim });
    if (action === 'tag') {
      const people: Claims = had.get(key) ?? new Map();
      had.set(key, people.set(about, claim));
    }
    if (action === 'segment.member_added') picked.set(about, claim);
    if (action === 'field') {
      const people: Claims = own.get(key) ?? new Map();
      // The value it replaced and any older value of the anchor are both
      // superseded. The stamp names that value, not its text: an import can
      // write the same text on two people, and one of them can wait.
      const prior = beside.filter((id) => people.has(id));
      if (
        previous === null
          ? prior.some((id) => !people.get(id)?.unsure)
          : !prior.some((id) => {
              const held = people.get(id);
              return held?.stamp === previous && held.value === replaced;
            })
      )
        bad('LB replaced a value nobody held', { member, key, previous, replaced, prior });
      for (const id of prior)
        if (previous === null || people.get(id)?.stamp === previous) people.delete(id);
      own.set(key, people.set(about, claim));
    }
  }
  const { rows } = await t.superuser.query<{
    member: string;
    kind: string;
    key: string;
    value: string | null;
    stamp: string;
    waiting: boolean;
    origin: string | null;
  }>(
    `
    select member_id as member,'tag' as kind,tag_id as key,null::text as value,
      created_at::text as stamp,false as waiting,null::uuid as origin
      from member_tags where workspace_id=$1
    union all select member_id,'field',field_id,value,updated_at::text,false,null
      from member_custom_values where workspace_id=$1 and value is not null
    union all select member_id,'picked',segment_id,null,created_at::text,false,null
      from segment_members where workspace_id=$1
    union all select member_id,'membership',segment_id,null,null,false,null from segment_memberships
      where workspace_id=$1 and left_at is null and kind in ('explicit','both')
    union all select member_id,case when tag_id is not null then 'tag'
        when field_id is not null then 'field' else 'picked' end,
      coalesce(tag_id,field_id,segment_id),label->>'value',
      coalesce(label->>'updated_at',label->>'created_at')::timestamptz::text,true,origin_identity_id
      from label_duplicates where workspace_id=$1
    union all select member_id,case when deleted_at is null and redacted_at is null
        then 'note' else 'removed' end,id,body,null,false,null from notes where workspace_id=$1 and body is not null`,
    [ws],
  );
  // A copy keeps the stamp of the write. Match it once, whether it shows
  // or waits. Only a waiting row needs to tell us which account it follows.
  for (const row of rows) {
    if (erased.has(row.member)) bad('LB label left on erased member', row);
    if (row.kind === 'note' || row.kind === 'removed') continue;
    const shows = (kind: string) =>
      rows.some(
        (r) => !r.waiting && r.member === row.member && r.key === row.key && r.kind === kind,
      );
    if (row.kind === 'membership') {
      if (row.key === segment && !shows('picked')) bad('LB membership without a hand pick', row);
      continue;
    }
    if (row.kind === 'picked') {
      if (row.key !== segment) continue;
      if (!shows('membership')) bad('LB hand pick without a membership', row);
    }
    const people =
      row.kind === 'tag' ? had.get(row.key) : row.kind === 'field' ? own.get(row.key) : picked;
    const match =
      people &&
      [...people].find(
        ([id, claim]) =>
          memberOf.get(id) === row.member && claim.stamp === row.stamp && claim.value === row.value,
      );
    if (!match || (row.waiting && (row.origin !== match[0] || !shows(row.kind))))
      bad('LB unexpected label or wrong account', row);
    if (match) people?.delete(match[0]);
  }
  for (const [key, people] of [...had, ...own, [segment, picked] as const])
    for (const [id, claim] of people)
      if (!claim.unsure) bad('LB missing label', { key, id, claim });
  for (const [key, { about, beside, near, value }] of notes) {
    const found = rows.find((r) => (r.kind === 'note' || r.kind === 'removed') && r.key === key);
    const expected = memberOf.get(about);
    if (beside.some((id) => gone.has(id))) {
      if (found) bad('LB note about an erased person survived', { key, beside });
    } else if (!found && near.some((id) => gone.has(id))) {
      // Within the tolerance: the erasure may count it as about them too.
    } else if (found?.kind !== 'note' || found.member !== expected || found.value !== value)
      bad('LB note missing or on the wrong member', { key, about, expected, found });
  }
}
