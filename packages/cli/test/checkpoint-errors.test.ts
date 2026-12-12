import { fileURLToPath } from 'node:url';
import { toApiError } from '@ocmgr/api';
import { createCsvConnector } from '@ocmgr/connector-csv';
import { createSlackExportConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { ConnectorError } from '@ocmgr/engine';
import { publicError, renderError } from '@ocmgr/mcp';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { expect, it } from 'vitest';
import { toCliError } from '../src/errors.js';

const cases = [
  {
    connector: createCsvConnector(),
    config: {
      path: fileURLToPath(
        new URL(
          '../../connectors/csv/test/fixtures/commonroom-export/contacts.csv',
          import.meta.url,
        ),
      ),
      mapping: 'commonroom-export',
    },
    legacy: { fileIndex: 0, row: 1, files: 1 },
    binding: { input: '0'.repeat(64) },
  },
  {
    connector: createSlackExportConnector(),
    config: {
      path: fileURLToPath(
        new URL('../../connectors/slack/test/fixtures/export.zip', import.meta.url),
      ),
    },
    legacy: { fileIndex: 1 },
    binding: { scope: 'stale' },
  },
  {
    connector: createPieceConnector(pieceMapping('hubspot'), {}),
    config: {},
    legacy: { step: 1 },
    binding: { scope: 'stale' },
  },
];

it.each(cases.flatMap((entry) => [false, true].map((stale) => ({ ...entry, stale }))))(
  '$connector.name checkpoint refusal is USAGE on all surfaces (stale: $stale)',
  async ({ connector: specific, config, legacy, binding, stale }) => {
    const connector = specific as unknown as Connector;
    const cause = await connector
      .backfill(
        {
          config: connector.configSchema.parse(config),
          connectionId: 'test',
          ingestRunId: 'test',
          credentials: {},
          now: () => '2026-10-11T00:00:00Z',
        },
        connector.cursorSchema.parse({ ...legacy, ...(stale ? binding : {}) }),
      )
      .catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(Error);
    const error = new ConnectorError(connector.name, 'backfill', cause);
    expect(toCliError(error)).toMatchObject({
      code: 'USAGE',
      exitCode: 2,
      hint: expect.stringContaining('--cursor null'),
    });
    expect(toApiError(error)).toMatchObject({
      code: 'USAGE',
      hint: 'Restart the backfill with POST /v1/connections/{id}/backfill and cursor: null.',
    });
    for (const render of [renderError, publicError]) {
      expect(render(error)).toMatchObject({
        code: 'USAGE',
        hint: 'Restart the backfill with run_backfill and cursor: null.',
      });
    }
  },
);
