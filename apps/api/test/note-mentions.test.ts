import { listWorkspaceMembers } from '@ocmgr/auth';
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
  it('validates auth membership and sends one notification across retries', async () => {
    if (!h.auth || !h.signIn || !h.workspace) throw new Error('auth harness required');
    await h.signIn('mentioned@example.org');
    const [person] = await listWorkspaceMembers(h.auth, h.workspaceId);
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
});
