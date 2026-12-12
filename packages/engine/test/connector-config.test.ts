import { expect, it } from 'vitest';
import { storedConnectorSettings } from '../src/connector-config.js';

it('copies stored settings, removing only engine bookkeeping', () => {
  const source = Object.freeze({
    connector: 'dev',
    _reauthPriorStatus: 'paused',
    organization: 'org',
    baseURL: 'typo',
    nested: { connector: 'user-value' },
  });
  expect(storedConnectorSettings(source)).toEqual({
    organization: 'org',
    baseURL: 'typo',
    nested: { connector: 'user-value' },
  });
  expect(source.connector).toBe('dev');
  expect(source._reauthPriorStatus).toBe('paused');
  const legacy = Object.freeze({ organization: 'org' });
  expect(storedConnectorSettings(legacy)).toEqual(legacy);
  expect(storedConnectorSettings(legacy)).not.toBe(legacy);
});
