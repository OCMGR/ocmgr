import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { createAuth, createAuthPool, type MagicLink } from '../src/config.js';

it.skipIf(databaseUrl() === null)(
  'keeps session cookies Secure when the configured HTTPS scheme uses uppercase',
  async () => {
    const t = await freshDatabase();
    const pool = createAuthPool(t.url);
    const links: MagicLink[] = [];
    const auth = createAuth({
      pool,
      publicUrl: 'HTTPS://ocmgr.test',
      secret: `test-secret-${randomUUID()}`,
      rateLimit: false,
      createWorkspace: async () => ({ id: randomUUID() }),
      log: () => undefined,
      onMagicLink: (link) => links.push(link),
    });
    try {
      const start = await auth.handler(
        new Request('https://ocmgr.test/auth/sign-in/magic-link', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://ocmgr.test' },
          body: JSON.stringify({ email: 'case@example.com', callbackURL: 'https://ocmgr.test/' }),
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
      expect(session).toMatch(/; Secure(?:;|$)/i);
    } finally {
      await auth.close();
      await pool.end();
      await t.close();
    }
  },
);
