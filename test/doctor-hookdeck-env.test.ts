import { describe, expect, it } from 'vitest';
import { checkEnv, ENV_KEYS } from '../packages/cli/src/doctor/env.js';
import { hookdeckCellPacing, hookdeckDeliveryRateFor } from '../packages/engine/src/hookdeck.js';

// Keep this in the repository unit project: the CLI project starts Postgres and builds the binary.
describe('doctor Hookdeck delivery rate environment', () => {
  it.each([
    'OCMGR_HOOKDECK_CONNECTION_RATE',
    'OCMGR_HOOKDECK_CONNECTION_RATES',
    'OCMGR_HOOKDECK_CELL_RATE',
  ])('inventories %s', (key) => expect(ENV_KEYS).toContain(key));
  it.each([
    [undefined, undefined, true],
    ['', '', true],
    ['1', undefined, true],
    ['999999/hour', 'github=10, piece:hubspot=60/minute', true],
    ['8/minute', 'github=300/minute', true],
    ['8/concurrent', undefined, false],
    ['2', 'github=8/concurrent', false],
    ['0', undefined, false],
    ['-1', undefined, false],
    ['1.5', undefined, false],
    ['1000000', undefined, false],
    ['Infinity', undefined, false],
    [' ', undefined, false],
    [undefined, ' ', false],
    ['bad', 'github=10', false],
    ['2', 'github=10,slack=0', false],
    ['2', 'github=10,github=20', false],
    ['2', 'github=10,bad kind=2', false],
    ['2', 'github=10,', false],
    ['2', 'github=secret-sentinel', false],
  ])('agrees with provisioning for default %j and overrides %j', (rate, rates, valid) => {
    const result = checkEnv({
      DATABASE_URL: 'postgres://u:p@localhost/db',
      OCMGR_HOOKDECK_CONNECTION_RATE: rate,
      OCMGR_HOOKDECK_CONNECTION_RATES: rates,
    });
    expect(result.ok).toBe(valid);
    expect(JSON.stringify(result.issues)).not.toContain('secret-sentinel');
    const parse = () => hookdeckDeliveryRateFor('github', rate, rates);
    if (valid) expect(parse).not.toThrow();
    else expect(parse).toThrow(/OCMGR_HOOKDECK_CONNECTION_RATE/);
  });
  it.each([
    ['5', '3', 'github=10', true],
    ['999999', '100000', 'github=100000/hour', true],
    ['5', '100001', undefined, false],
    ['5', '1', 'discourse=100001/minute', false],
    ['20/concurrent', '3', undefined, true],
    ['600/minute', undefined, undefined, true],
    ['5', undefined, 'github=10', false],
    ['0', '3', undefined, false],
    ['5/day', '3', undefined, false],
    ['secret-sentinel', '3', undefined, false],
  ])(
    'agrees with provisioning for cell %j, default %j and overrides %j',
    (cell, rate, rates, valid) => {
      const result = checkEnv({
        DATABASE_URL: 'postgres://u:p@localhost/db',
        OCMGR_HOOKDECK_CELL_RATE: cell,
        OCMGR_HOOKDECK_CONNECTION_RATE: rate,
        OCMGR_HOOKDECK_CONNECTION_RATES: rates,
      });
      expect(result.ok).toBe(valid);
      expect(JSON.stringify(result.issues)).not.toContain('secret-sentinel');
      const parse = () => hookdeckCellPacing('github', cell, rate, rates);
      if (valid) expect(parse).not.toThrow();
      else expect(parse).toThrow(/OCMGR_HOOKDECK_/);
    },
  );
});
