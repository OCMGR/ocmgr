import type { Connector } from '@ocmgr/core';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runDiscover } from '../src/discover.js';

it('rejects Luma-only page sizing on other connectors before provider access', async () => {
  const discover = vi.fn();
  const connector = {
    name: 'github',
    configSchema: z.object({}),
    discover,
  } as unknown as Connector;
  await expect(
    runDiscover(
      { id: 'connection', kind: 'github', config: {} },
      connector,
      {},
      {
        discovery: { resourceId: 'repo', pageSize: 1 },
      },
    ),
  ).rejects.toThrow('Luma');
  expect(discover).not.toHaveBeenCalled();
});

it('explains that a Slack export cannot discover live destinations, without provider access', async () => {
  const discover = vi.fn();
  const connector = {
    name: 'slack-export',
    configSchema: z.object({}),
    discover,
  } as unknown as Connector;
  await expect(
    runDiscover(
      { id: 'export', kind: 'slack', config: { connector: 'slack-export' } },
      connector,
      {},
    ),
  ).rejects.toThrow(/ZIP file.*no API token/);
  expect(discover).not.toHaveBeenCalled();
});

it('gives each discovery its own connector cache scope', async () => {
  const discover = vi.fn(async () => ({}));
  const connector = {
    name: 'discourse',
    configSchema: z.object({}),
    discover,
  } as unknown as Connector;
  const runs = [];
  for (const id of ['first', 'second', 'first']) {
    await runDiscover({ id, kind: 'discourse', config: {} }, connector, {});
    runs.push(vi.mocked(connector.discover).mock.lastCall?.[0].ingestRunId);
  }
  expect(new Set(runs).size).toBe(3);
});
