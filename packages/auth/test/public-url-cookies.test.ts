import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { createAuth, createAuthPool, type MagicLink } from '../src/config.js';

it.skipIf(databaseUrl() === null)(
  'keeps HTTPS session cookies secure and host-only on a self-hosted origin with a custom port',
  async () => {
    const t = await freshDatabase();
    const pool = createAuthPool(t.url);
    const links: MagicLink[] = [];
    const auth = createAuth({
      pool,
      publicUrl: 'HTTPS://community.example.org:8443',
      secret: `test-secret-${randomUUID()}`,
      rateLimit: false,
      createWorkspace: async () => ({ id: randomUUID() }),
      log: () => undefined,
      onMagicLink: (link) => links.push(link),
    });
    try {
      const start = await auth.handler(
        new Request('https://community.example.org:8443/auth/sign-in/magic-link', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://community.example.org:8443',
          },
          body: JSON.stringify({
            email: 'case@example.com',
            callbackURL: 'https://community.example.org:8443/',
          }),
        }),
      );
      expect(start.status).toBe(200);
      expect(links).toHaveLength(1);
      const link = links[0];
      if (!link) throw new Error('magic link was not issued');
      const followed = await auth.handler(new Request(link.url));
      expect(followed.status).toBe(302);
      const session = followed.headers
        .getSetCookie()
        .find((cookie) => cookie.includes('ocmgr.session_token='));
      expect(session).toBeDefined();
      expect(session).toMatch(/; HttpOnly(?:;|$)/i);
      expect(session).toMatch(/; SameSite=Lax(?:;|$)/i);
      expect(session).not.toMatch(/; Domain=/i);
      expect(session).toMatch(/; Path=\/(?:;|$)/i);
      expect(session).toMatch(/; Secure(?:;|$)/i);
    } finally {
      await auth.close();
      await pool.end();
      await t.close();
    }
  },
);
