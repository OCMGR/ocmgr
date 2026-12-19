/** Browser and notification worker against one real workspace. External Slack I/O stays local. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { attentionJob, openAttention, tagMember } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { seedConnection, seedIngestRun } from '../../../packages/db/test/harness.js';
import { apiHarness } from './harness.js';

it.runIf(process.env.OCMGR_HOST_REPORTING_LIVE === '1')(
  'shares, assigns, notifies, resolves and reopens an issue across Home and Needs attention',
  async () => {
    const { attentionBrowser } = await import('../../web/scripts/attention-live.js');
    const h = await apiHarness({
      auth: true,
      webRoot: join(import.meta.dirname, '../../web/dist'),
    });
    const ws = h.workspaceId;
    vi.stubEnv('OCMGR_ATTENTION_ALERTS', 'on');
    try {
      assert(h.signIn);
      const email = 'reviewer@example.test';
      const owner = await h.signIn('owner@example.test', { workspaceId: ws, role: 'owner' });
      const reviewer = await h.signIn(email, { workspaceId: ws, role: 'member' });
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      assert(user);
      const connection = await h.t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, 'slack');
        const [member] = await tx.insert(schema.members).values({}).returning();
        assert(member);
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: id,
            sourceKind: 'slack',
            externalId: 'U0REVIEW',
            memberId: member.id,
          })
          .returning();
        assert(identity);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: await seedIngestRun(tx, id),
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await tagMember(tx, { memberId: member.id, tag: 'team' });
        return id;
      });
      const session = (cookies: string[]) => (path: string, init: RequestInit) => {
        if (path === `/v1/connections/${connection}/discover`)
          return Promise.resolve(
            Response.json({
              connectionId: connection,
              kind: 'slack',
              connector: 'slack',
              targets: [
                { id: 'U0REVIEW', kind: 'user', name: 'Reviewer', selectable: true },
                { id: 'CTEAM', kind: 'channel', name: 'Team', selectable: true },
              ],
            }),
          );
        return h.request(path, { ...init, cookies });
      };
      const sent: { channelId: string; text: string }[] = [];
      const job = attentionJob({
        publicUrl: 'https://ocmgr.test',
        posterFor: async (workspace, id) => {
          assert.equal(workspace, ws);
          assert.equal(id, connection);
          return {
            poster: {
              async openDirectMessage(person) {
                assert.equal(person, 'U0REVIEW');
                return 'DREVIEW';
              },
              async post(message) {
                sent.push(message);
                return { channelId: message.channelId, ts: '123.45' };
              },
              async update() {
                throw Error('Unexpected edit');
              },
            },
          };
        },
      });
      const drain = () =>
        job.run(
          {},
          {
            db: h.t.db,
            jobId: 'attention',
            jobName: job.name,
            now: () => new Date(),
            log: () => {},
            enqueue: async () => null,
          },
        );
      let item = '';
      await attentionBrowser(
        session(owner),
        session(reviewer),
        `user:${user.id}`,
        async () => {
          item = await h.t.db.tenant(
            ws,
            async (tx) =>
              (
                await openAttention(
                  tx,
                  {
                    source: 'sink',
                    service: 'Contacts',
                    key: 'contacts',
                    principal: 'workspace',
                    client: '',
                    reason: 'reconnect',
                  },
                  { operation: 'sync' },
                )
              ).id,
          );
          return item;
        },
        async (kind, channels) => {
          await drain();
          await drain();
          expect(sent.map((m) => m.channelId).sort(), kind).toEqual(channels);
          for (const message of sent) {
            expect(message.text).toContain(`https://ocmgr.test/attention?item=${item}`);
            expect(JSON.stringify(message)).not.toMatch(
              /private fixture|Checked the contact|reviewer@example|Reviewed again/,
            );
            if (kind === 'comment' && message.channelId === 'DREVIEW')
              expect(message.text).toContain('asked you to review');
          }
          sent.length = 0;
        },
      );
    } finally {
      vi.unstubAllEnvs();
      await h.close();
    }
  },
  180000,
);
