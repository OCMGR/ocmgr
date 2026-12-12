import { expect, it } from 'vitest';
import {
  applyRecord,
  mappingById,
  planFor,
} from '../../packages/connectors/catalogue/src/index.js';

it.each(['commonroom-upload', 'commonroom-export'] as const)(
  '%s synthetic drift retains role observations and distinct rows',
  async (shape) => {
    const { generate, csvExportShape } = await import('../src/generate.js');
    const mapping = mappingById(shape);
    const stream = mapping.streams.contacts;
    if (!stream) throw new Error('no contacts');
    for (const noise of ['low', 'medium', 'high'] as const) {
      const fixture = generate({
        humans: 200,
        seed: 7,
        noise,
        roleAddressRate: 1,
        headerDrift: true,
      });
      const { headers, rows } = csvExportShape(fixture, shape);
      const plan = planFor(stream, headers);
      const records = rows.map((row) =>
        applyRecord(
          mapping,
          'contacts',
          row,
          {
            connectionId: 'csv',
            ingestRunId: 'run',
            observedAt: '2026-09-14T00:00:00Z',
          },
          { plan },
        ),
      );
      const before = new Set(rows.map((row) => row[0])).size;
      const after = new Set(records.map((row) => row.externalId)).size;
      process.stdout.write(
        `${JSON.stringify({
          shape,
          noise,
          rows: rows.length,
          beforeDistinctIds: before,
          afterDistinctIds: after,
        })}\n`,
      );
      expect(after).toBeGreaterThan(before);
      expect(
        records.every((row) => row.fragments.some((f) => f.field === 'email' && !f.verified)),
      ).toBe(true);
    }
  },
);
