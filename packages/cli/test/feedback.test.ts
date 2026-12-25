import { spawnSync } from 'node:child_process';
import { schema } from '@ocmgr/db';
import { describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('feedback CLI', () => {
  it('validates a dry run and only stores a real submission', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const send = (...args: string[]) =>
        spawnSync(
          process.execPath,
          [CLI_BIN, 'feedback', 'send', '--type', 'docs', '--impact', 'minor', '--json', ...args],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              DATABASE_URL: t.url,
              OCMGR_WORKSPACE: ws,
              OCMGR_FEEDBACK_EMAIL: '',
              SMTP_URL: '',
            },
          },
        );
      const stored = () => t.db.tenant(ws, (tx) => tx.select().from(schema.agentFeedback));
      const invalid = send('--dry-run');
      expect(invalid.status).toBe(2);
      expect(JSON.parse(invalid.stderr)).toMatchObject({ error: { code: 'USAGE' } });
      const preview = send('Check setup steps', '--dry-run');
      expect(preview.status, preview.stderr).toBe(0);
      expect(await stored()).toHaveLength(0);
      expect(JSON.parse(preview.stdout)).toMatchObject({
        wouldSend: { message: 'Check setup steps' },
      });
      const sent = send('Check setup steps');
      expect(sent.status, sent.stderr).toBe(0);
      expect(await stored()).toMatchObject([{ message: 'Check setup steps' }]);
    } finally {
      await t.close();
    }
  });
});
