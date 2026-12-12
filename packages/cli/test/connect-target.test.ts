import { describe, expect, it } from 'vitest';
import { resolveConnectTarget } from '../src/commands/connect.js';

const id = '5b898fd0-045e-4ce7-b77c-81d74a1303c0';
const rows = [{ id, kind: 'github', config: { connector: 'github' } }];
describe('connect target selection', () => {
  it('accepts a connection ID without guessing its kind', () =>
    expect(resolveConnectTarget(id, [])).toBe(id));
  it('resolves one registered connector in this workspace', () =>
    expect(resolveConnectTarget('github', rows)).toBe(id));
  it('gives a create command when no connection exists', () =>
    expect(() => resolveConnectTarget('github', [])).toThrow('No github connection'));
  it('requires an explicit ID when the connector has several connections', () =>
    expect(() =>
      resolveConnectTarget('github', [
        ...rows,
        { ...rows[0], id: 'other', kind: 'github', config: { connector: 'github' } },
      ]),
    ).toThrow('Several github connections'));
});
