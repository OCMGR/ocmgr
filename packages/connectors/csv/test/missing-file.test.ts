import { ConnectorSetupError } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { createCsvConnector } from '../src/index.js';
import { filesUnder } from '../src/read.js';

it('says a missing file is not on the server, in words, and that retrying will not help', async () => {
  const path = '/data/imports/no-such-file.csv';
  const error = await filesUnder(path).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectorSetupError);
  expect((error as ConnectorSetupError).permanent).toBe(true);
  expect((error as Error).message).toBe(
    `No file or folder at ${path} on the Datum server. Copy the file into the server's import directory first, or create a CSV source that uploads the file from your browser.`,
  );
  const verified = await createCsvConnector().verify({
    connectionId: 'conn-1',
    ingestRunId: 'run-1',
    config: { path, delimiter: ',', rowsPerPage: 1000, relaxColumnCount: true },
    credentials: {},
    now: () => '2026-11-07T00:00:00.000Z',
  });
  expect(verified.ok).toBe(false);
  expect(verified.message).not.toMatch(/ENOENT/);
  expect(verified.message).toContain('on the Datum server');
});
