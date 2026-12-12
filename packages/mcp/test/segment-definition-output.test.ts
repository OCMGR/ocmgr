import { createSegment } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { create_tag, update_tag } from '../src/tools/labels.js';
import { search_members } from '../src/tools/members.js';
import {
  create_segment,
  list_segments,
  preview_segment,
  segment_status,
  update_segment,
} from '../src/tools/segments.js';

/*
 * The engine stores `activeSince`, but the tools' strict output schema expects
 * `seen_since`, as the input does. Returning the stored spelling would fail
 * validation for a segment with a cut-off, including all of `list_segments`.
 */
describe.skipIf(databaseUrl() === null)('segment definition output', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('uses the same top-level filter tree for preview, create, update and search', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const ctx = directContext({ db: t.db, workspaceId, writeEnabled: true });
    const filter = { all: [{ field: 'contact.name', op: 'contains', value: 'Ada' }] };
    const input = create_segment.input.parse({ name: 'Ada', filter });
    const created = await create_segment.handler(ctx, input);
    expect(created.definition.filter).toEqual(filter);
    expect(
      update_segment.input.safeParse({ segment: created.id, filter, definition: {} }).success,
    ).toBe(false);
    expect(
      (
        await update_segment.handler(
          ctx,
          update_segment.input.parse({ segment: created.id, filter }),
        )
      ).definition.filter,
    ).toEqual(filter);
    expect(
      (await preview_segment.handler(ctx, preview_segment.input.parse({ filter }))).count,
    ).toBe(0);
    expect(
      (await search_members.handler(ctx, search_members.input.parse({ filter }))).members,
    ).toEqual([]);
  });

  it('round-trips seen_since through every tool that returns a definition', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const ctx = directContext({ db: t.db, workspaceId, writeEnabled: true });
    const definition = { seen_since: '2026-06-01T00:00:00.0000021Z', company: 'Acme' };

    const created = create_segment.output.parse(
      await create_segment.handler(ctx, { name: 'Recent Acme', definition }),
    );
    expect(created.definition).toEqual(definition);

    const listed = list_segments.output.parse(await list_segments.handler(ctx, {}));
    expect(listed.segments.map((s) => s.definition)).toEqual([definition]);

    const status = segment_status.output.parse(
      await segment_status.handler(ctx, { segment: created.id }),
    );
    expect(status.definition).toEqual(definition);

    const tag = await create_tag.handler(ctx, { name: 'champion' });
    const narrowed = { ...definition, tags: ['champion'] };
    const updated = update_segment.output.parse(
      await update_segment.handler(ctx, { segment: created.id, definition: narrowed }),
    );
    expect(updated.definition).toEqual({ ...definition, tags: [tag.id] });
    expect(updated.referenceLabels).toEqual({ [tag.id]: 'champion' });
    await update_tag.handler(ctx, { tag: tag.id, name: 'advocate' });
    const renamed = segment_status.output.parse(
      await segment_status.handler(ctx, { segment: created.id }),
    );
    expect(renamed.definition).toEqual({ ...definition, tags: [tag.id] });
    expect(renamed.referenceLabels).toEqual({ [tag.id]: 'advocate' });
    expect(
      list_segments.output.parse(await list_segments.handler(ctx, {})).segments[0]?.definition,
    ).toEqual(renamed.definition);
    expect(
      update_segment.output.parse(
        await update_segment.handler(ctx, { segment: created.id, definition: renamed.definition }),
      ).definition,
    ).toEqual(renamed.definition);
  });

  it('returns an editable filter for a historical CLI cutoff beyond four-digit years', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const ctx = directContext({ db: t.db, workspaceId, writeEnabled: true });
    const filter = { field: 'contact.name', op: 'contains', value: 'Ada' } as const;
    const since = '+010000-01-01T00:00:00.000001Z';
    const segment = await ctx.run((tx) =>
      createSegment(tx, {
        name: 'Historical cutoff',
        definition: { filter, activeSince: since, company: 'Acme' },
      }),
    );
    const listed = list_segments.output.parse(await list_segments.handler(ctx, {}));
    const definition = listed.segments[0]?.definition;
    expect(definition).toEqual({
      company: 'Acme',
      filter: { all: [filter, { field: 'contact.last_seen', op: 'after', value: since }] },
    });
    const updated = await update_segment.handler(
      ctx,
      update_segment.input.parse({ segment: segment.id, definition }),
    );
    expect(updated.definition).toEqual(definition);
  });
});
