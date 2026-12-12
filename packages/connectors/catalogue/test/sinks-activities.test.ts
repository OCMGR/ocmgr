import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  builtinSinkDir,
  loadSinkCatalogue,
  parseSinkMapping,
  sampleProperties,
  WAREHOUSE_ACTIVITY_COLUMNS,
} from '../src/index.js';

describe('warehouse activity catalogue', () => {
  const catalogue = loadSinkCatalogue();
  it.each(['postgres', 'snowflake', 's3', 'bigquery'])(
    '%s has the shared columns and public samples',
    (vendor) => {
      const m = catalogue.byId.get(`${vendor}-activities`);
      expect(m).toBeDefined();
      if (!m) return;
      expect(m.sink.kind).toBe('warehouse');
      expect(m.subject).toBe('activity');
      expect(m.fields.map((f) => f.to)).toEqual(WAREHOUSE_ACTIVITY_COLUMNS);
      expect(m.sink.actions.redact).toBeDefined();
      expect(m.sink.actions.merge).toBeUndefined();
      for (const sample of m.samples)
        expect(sampleProperties(m, sample)).toMatchObject(sample.expect.properties ?? {});
    },
  );
  it('refuses message text and activity Sheets mappings at load', () => {
    const text = readFileSync(join(builtinSinkDir(), 'postgres-activities.yaml'), 'utf8');
    expect(() => parseSinkMapping(text.replace('to: title', 'to: message_text'), 'test')).toThrow();
    expect(() =>
      parseSinkMapping(
        text.replace('@activepieces/piece-postgres', '@activepieces/piece-google-sheets'),
        'test',
      ),
    ).toThrow();
  });
  it('provides all three BigQuery subjects without a piece install', () => {
    for (const id of ['bigquery', 'bigquery-organisations', 'bigquery-activities']) {
      const mapping = catalogue.byId.get(id);
      expect(mapping?.sink.adapter).toBe('bigquery');
      expect(
        mapping?.sink.setup?.inputs.some(
          (i) => i.name === 'serviceAccountJson' && i.kind === 'secret',
        ),
      ).toBe(true);
    }
  });
});
