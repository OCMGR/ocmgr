import { listWorkspaceMembers } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('workspace note mentions over REST', () => {
  let h: ApiHarness;
  let member: string;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    member = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  it('validates membership and sends one notification across retries', async () => {
    if (!h.auth || !h.signIn || !h.workspace) throw new Error('auth harness required');
    await h.signIn('mentioned@example.org');
    const person = (await listWorkspaceMembers(h.auth, h.workspaceId)).find(
      (p) => p.email === 'mentioned@example.org',
    );
    if (!person) throw new Error('missing person');
    const other = await h.workspace('Other workspace');
    await h.signIn('outside@example.org', { workspaceId: other });
    const [outsider] = await listWorkspaceMembers(h.auth, other);
    const send = vi.spyOn(h.auth.mailer, 'sendNoteMention').mockResolvedValue();
    const input = {
      targetType: 'member',
      targetId: member,
      body: '@Teammate follow up',
      requestId: 'rest-mention',
      mentions: [person.userId],
    };
    const denied = await h.request('/v1/notes', post({ ...input, mentions: [outsider?.userId] }));
    expect(denied.status).toBe(400);
    const first = await h.request('/v1/notes', post(input));
    expect(first.status).toBe(200);
    expect((await h.request('/v1/notes', post(input))).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ email: person.email });
    expect(send.mock.calls[0]?.[0].url).toContain(`/members/${member}#note-`);
    send.mockRestore();
  });

  it.each(['@reader@example.org', '@Team member'])(
    'keeps %s on member note edits without rewriting the text or resending mail',
    async (label) => {
      if (!h.auth || !h.signIn) throw new Error('auth harness required');
      const cookies = await h.signIn('author@example.org');
      await h.signIn('reader@example.org');
      const [reader] = await h.auth.db
        .update(schema.authUser)
        .set({ name: '' })
        .where(eq(schema.authUser.email, 'reader@example.org'))
        .returning({ id: schema.authUser.id });
      if (!reader) throw new Error('missing recipient');
      const send = vi.spyOn(h.auth.mailer, 'sendNoteMention').mockResolvedValue();
      const { id } = await h.json<{ id: string }>('/v1/notes', {
        ...post({
          targetType: 'member',
          targetId: member,
          body: `${label} follow up`,
          requestId: `edit-${label}`,
          mentions: [reader.id],
        }),
        cookies,
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'reader@example.org', noteId: id }),
      );
      const edit = (body: string) =>
        h.json(`/v1/notes/${id}`, { method: 'PATCH', cookies, body: JSON.stringify({ body }) });
      const body = `Please follow up tomorrow, ${label}.`;
      expect(await edit(body)).toMatchObject({ id, body, mentions: [reader.id] });
      expect(await edit('Follow up tomorrow')).toMatchObject({ id, mentions: [] });
      expect(send).toHaveBeenCalledTimes(1);
      send.mockRestore();
    },
  );

  it('keeps the teammate an edit named when two share a display name, emailing neither', async () => {
    if (!h.auth || !h.signIn) throw new Error('auth harness required');
    const cookies = await h.signIn('author@example.org');
    await h.signIn('alex-one@example.org');
    await h.signIn('alex-two@example.org');
    const twins = await h.auth.db
      .update(schema.authUser)
      .set({ name: 'Alex' })
      .where(inArray(schema.authUser.email, ['alex-one@example.org', 'alex-two@example.org']))
      .returning({ id: schema.authUser.id, email: schema.authUser.email });
    const second = twins.find((t) => t.email === 'alex-two@example.org');
    if (twins.length !== 2 || !second) throw new Error('missing teammates');
    const send = vi.spyOn(h.auth.mailer, 'sendNoteMention').mockResolvedValue();
    const { id } = await h.json<{ id: string }>('/v1/notes', {
      ...post({
        targetType: 'member',
        targetId: member,
        body: '@Alex follow up',
        requestId: 'edit-twins',
        mentions: [second.id],
      }),
      cookies,
    });
    expect(send).toHaveBeenCalledTimes(1);
    const edit = (body: string) =>
      h.json(`/v1/notes/${id}`, { method: 'PATCH', cookies, body: JSON.stringify({ body }) });
    expect(await edit('@Alex follow up today')).toMatchObject({ id, mentions: [second.id] });
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
  });
});
