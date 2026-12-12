import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('named manual merges over REST and MCP', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it.each(['REST', 'MCP'])('%s preserves the named Bob alias', async (surface) => {
    const { ada, bob, cy } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const c = await seedConnection(tx);
      return {
        ada: await seedIdentity(tx, c, { activity: 3 }),
        bob: await seedIdentity(tx, c),
        cy: await seedIdentity(tx, c),
      };
    });
    const merge = async (a: string, b: string): Promise<{ linkId: string; memberId: string }> => {
      if (surface === 'REST')
        return h.json(
          `/v1/members/${a}/merge`,
          post({ other_member_id: b, reason: 'operator choice' }),
        );
      const tool = TOOLS_BY_NAME.get('merge_members');
      if (tool === undefined) throw new Error('missing merge_members');
      const ctx = directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        actor: { type: 'api', id: 'anchor-test' },
      });
      return (await tool.handler(
        ctx,
        tool.input.parse({ member_id: a, other_member_id: b, reason: 'operator choice' }),
      )) as { linkId: string; memberId: string };
    };
    const pair = [ada.id, bob.id].sort() as [string, string];
    const [review] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: pair[0],
          bIdentityId: pair[1],
          status: 'skipped',
          score: 0.8,
          logit: 1.4,
          breakdown: {},
        })
        .returning(),
    );
    const first = await merge(ada.memberId, bob.memberId);
    const queued = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.reviewItems));
    expect(queued.find((r) => r.id === review?.id)?.status).toBe('linked');
    const second = await merge(cy.memberId, bob.memberId);
    const [edge] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.links).where(eq(schema.links.id, second.linkId)),
    );
    expect([edge?.aIdentityId, edge?.bIdentityId].sort()).toEqual([bob.id, cy.id].sort());
    expect(edge?.evidence).toMatchObject({ members: [cy.memberId, bob.memberId] });
    const explain = TOOLS_BY_NAME.get('explain_link');
    if (explain === undefined) throw new Error('missing explain_link');
    const raw =
      surface === 'REST'
        ? await h.json(`/v1/members/${ada.memberId}/explain`)
        : await explain.handler(
            directContext({
              db: h.t.db,
              workspaceId: h.workspaceId,
              writeEnabled: true,
              actor: { type: 'api', id: 'anchor-test' },
            }),
            explain.input.parse({ member_id: ada.memberId }),
          );
    // The public Zod contract must retain the named ids as well as the engine.
    const explanation = explain.output.parse(raw) as {
      links: { linkId: string; members?: string[] }[];
    };
    expect(explanation.links.find((l) => l.linkId === second.linkId)?.members).toEqual([
      cy.memberId,
      bob.memberId,
    ]);
    await h.json(`/v1/links/${first.linkId}?reason=wrong`, {
      method: 'DELETE',
      token: h.adminToken,
    });
    const rows = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.identities));
    expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
      rows.find((i) => i.id === bob.id)?.memberId,
    );
    expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
  });
});
