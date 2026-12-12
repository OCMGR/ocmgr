import { loadCatalogue, proposalFor } from '@ocmgr/connector-catalogue';
import { describe, expect, it } from 'vitest';
import {
  CsvConfig,
  csvConnector,
  mapCsvRows,
  prepareCsvConfig,
  proposeCsvMapping,
} from '../src/index.js';

describe('agent CSV proposals', () => {
  const input = {
    file: 'signups.csv',
    headers: ['email', 'name', 'company'],
    rows: [['a@example.test', 'Ada', 'Acme']],
  };
  it('uses the browser proposal and echoes the actual applied plan', () => {
    const result = proposeCsvMapping(input);
    expect(result.proposal).toEqual(proposalFor(loadCatalogue().byId.values(), input.headers));
    expect(result.columns).toHaveLength(1);
    expect(result.mappings.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('a@example.test');
    const mapped = mapCsvRows(
      CsvConfig.parse({ browserUpload: true, columns: result.columns }),
      input,
      { connectionId: 'test', ingestRunId: 'test', observedAt: '2026-11-01T00:00:00Z' },
    );
    expect(mapped.columns).toEqual(result.columns);
  });
  it.each(['mapping', 'stream', 'field'])(
    'rejects an unknown %s before save and on verify',
    async (key) => {
      const { columns } = proposeCsvMapping(input);
      const plan = columns[0];
      if (!plan?.assignments[0]) throw new Error('Expected a plan');
      if (key === 'field') plan.assignments[0].field = 'bogusfield';
      else if (key === 'mapping' || key === 'stream') plan[key] = 'bogus';
      const config = CsvConfig.parse({ browserUpload: true, columns });
      await expect(prepareCsvConfig(config)).rejects.toThrow();
      const error = await csvConnector.prepareConfig?.(config).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ issues: [{ path: ['columns'], code: 'custom' }] });
      const verified = await csvConnector.verify({ config } as Parameters<
        typeof csvConnector.verify
      >[0]);
      expect(verified.ok).toBe(false);
    },
  );
});
