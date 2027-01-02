import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Case, collect, context } from '../../registry/test/awkward.js';
import { CsvConfig, createCsvConnector } from '../src/index.js';
export default {
  kind: 'csv',
  trustsPage: 'The connector reads a local file by row, with no remote list to replay.',
  gaps: { full: 'A file has every row.' },
  changes: [
    { input: 'pages', account: 'contact_token:701' },
    { input: 'overlap', account: 'contact_token:702' },
  ].map(({ input, account }) => ({
    input,
    source: 'walk',
    action: 'remove',
    fragments: [account, [account, 'joined_at', '2026-02-20T09:10:11.123Z']],
    reason: 'A profile repeated on a later page of one file no longer repeats its single values.',
  })),
  jobTitlePlaceholder:
    'NA is a job-title placeholder. Restoring it would add a profile observation.',

  exception: {
    check: 7,
    known: 'The CSV row hash includes the original timestamp cell',
    source: 'walk',
    input: 'offset',
  },
  name: true,
  title: true,
  async read({ rows, size }) {
    const path = await mkdtemp(join(tmpdir(), 'awkward-csv-'));
    try {
      const contacts = [
        'contact_token,full_name,job_title,first_activity_date',
        ...rows.map((r) => [r.author, r.name, r.title, r.time].join(',')),
      ];
      await writeFile(join(path, 'contacts.csv'), contacts.join('\n'));
      const lines = [
        'contact_token,full_name,activity_timestamp,activity_type,service_name,url',
        ...rows.map((r) => [r.author, r.name, r.time, 'github_star', 'github', r.url].join(',')),
      ];
      await writeFile(join(path, 'activities.csv'), lines.join('\n'));
      return await collect(
        createCsvConnector(),
        context(CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: size })),
      );
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  },
} satisfies Case;
