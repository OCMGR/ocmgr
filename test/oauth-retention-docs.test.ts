import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('OAuth retention documentation', () => {
  it('documents the production queue and the command to inspect it', () => {
    const jobs = read('packages/engine/src/oauth-jobs.ts');
    const queue = jobs.match(/OAUTH_SWEEP_QUEUE = '([^']+)'/)?.[1];
    expect(queue).toBe('oauth.sweep');
    for (const path of ['AGENTS.md', 'packages/mcp/resources/setup.md']) {
      const doc = read(path);
      expect(doc).toContain(`ocmgr jobs ls --queue ${queue} --state completed --json`);
      expect(doc).toContain('minute 23');
      expect(doc).toContain('pieces-only');
      expect(doc).toContain('enqueue-only');
    }
    expect(jobs).toContain("OAUTH_SWEEP_CRON = '23 * * * *'");
    expect(read('packages/cli/src/worker.ts')).toContain('cron: OAUTH_SWEEP_CRON');
  });
  it('keeps the metadata-retention exception separate from observation and audit history', () => {
    expect(read('AGENTS.md')).toContain(
      'These retention exceptions do not allow deleting observations or audit history.',
    );
  });
});
