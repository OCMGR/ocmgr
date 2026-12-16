import { afterEach, expect, it } from 'vitest';
import { configureEgress } from '../../../egress/src/index.js';
import { describeConnector, listConnectors } from '../src/index.js';

afterEach(() => configureEgress('allow'));
it('refuses unsupported warehouse setup under the same policy used by execution', () => {
  configureEgress('deny');
  const catalogue = listConnectors().connectors;
  expect(catalogue.find((c) => c.kind === 'piece:postgres')?.availability?.available).toBe(false);
  expect(catalogue.find((c) => c.kind === 'piece:s3')?.availability?.available).toBe(true);
  expect(describeConnector('piece:s3', 'https://ocmgr.example')?.availability).toEqual({
    available: true,
  });
  expect(catalogue.find((c) => c.kind === 'piece:hubspot')).toMatchObject({
    direction: 'both',
    availability: { available: true },
  });
  expect(describeConnector('piece:postgres', 'https://ocmgr.example')?.availability).toMatchObject({
    available: false,
    message: expect.stringContaining('security policy'),
  });
  expect(describeConnector('piece:hubspot', 'https://ocmgr.example')?.availability).toEqual({
    available: true,
  });
  expect(describeConnector('piece:snowflake', 'https://ocmgr.example')?.availability).toEqual({
    available: true,
  });
  configureEgress('allow');
  expect(describeConnector('piece:snowflake', 'https://ocmgr.example')?.availability).toEqual({
    available: true,
  });
});
