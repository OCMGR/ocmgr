import { describe, expect, it } from 'vitest';
import { grantedTargets } from '../src/connectors.js';

const ws = 'https://app.test/mcp/11111111-1111-4111-8111-111111111111';
describe('grantedTargets', () => {
  it('names the workspace endpoint and the gateway slugs one consent reaches', () => {
    expect(grantedTargets([ws], ws)).toEqual({ workspace: true, gateways: [] });
    expect(
      grantedTargets(
        [
          `${ws}/gateway/notion~01234567-89ab-4def-8123-456789abcdef`,
          `${ws}/gateway/crm`,
          `${ws}/gateway/notion`,
        ],
        ws,
      ),
    ).toEqual({ workspace: false, gateways: ['crm', 'notion'] });
  });
  it('ignores another workspace, malformed segments and non-arrays', () => {
    const other = 'https://app.test/mcp/22222222-2222-4222-8222-222222222222';
    expect(grantedTargets([other, `${other}/gateway/notion`, `${ws}/gateway/../x`], ws)).toEqual({
      workspace: false,
      gateways: [],
    });
    expect(grantedTargets(null, ws)).toEqual({ workspace: false, gateways: [] });
  });
});
