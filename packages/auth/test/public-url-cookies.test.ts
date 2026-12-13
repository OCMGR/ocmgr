import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { createAuth, createAuthPool, type MagicLink } from '../src/config.js';

it.skipIf(databaseUrl() === null).each([
  ['HTTPS://ocmgr.test', true],
  ['HTTPS://community.example.org:8443', true],
  ['http://localhost:3000', false],
] as const)(
  'sets host-only session cookies for %s according to the configured public scheme',
  async (publicUrl, secure) => {
    const { origin } = new URL(publicUrl);
    const t = await freshDatabase();
    const pool = createAuthPool(t.url);
    const links: MagicLink[] = [];
    const auth = createAuth({
      pool,
      publicUrl,
      secret: `test-secret-${randomUUID()}`,
      rateLimit: false,
      createWorkspace: async () => ({ id: randomUUID() }),
      log: () => undefined,
      onMagicLink: (link) => links.push(link),
    });
    try {
      const start = await auth.handler(
        new Request(`${origin}/auth/sign-in/magic-link`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify({ email: 'case@example.com', callbackURL: `${origin}/` }),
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
      expect(
        session?.startsWith(secure ? '__Secure-ocmgr.session_token=' : 'ocmgr.session_token='),
      ).toBe(true);
      const flags = session
        ?.split('; ')
        .slice(1)
        .map((attribute) => attribute.toLowerCase());
      expect(flags).toEqual(expect.arrayContaining(['httponly', 'samesite=lax', 'path=/']));
      expect(flags?.includes('secure')).toBe(secure);
      expect(flags?.some((flag) => flag.startsWith('domain='))).toBe(false);
    } finally {
      await auth.close();
      await pool.end();
      await t.close();
    }
  },
);
