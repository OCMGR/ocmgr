import { DigestOutput } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('digest REST and MCP parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('serves identical read-scoped data and text with CSV sections', async () => {
    const input = TOOL_DEFINITIONS.get_digest.input.parse({
      period: 'quarter',
      sections: ['needs_you', 'kpis'],
      format: 'text',
    });
    const mcp = DigestOutput.parse(
      await TOOL_DEFINITIONS.get_digest.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId }),
        input,
      ),
    );
    const rest = DigestOutput.parse(
      await h.json('/v1/digest?period=quarter&sections=needs_you,kpis&format=text', {
        token: h.readToken,
      }),
    );
    expect({ ...rest, as_of: '' }).toEqual({ ...mcp, as_of: '' });
    const repeated = DigestOutput.parse(
      await h.json('/v1/digest?period=quarter&sections=needs_you&sections=kpis&format=text', {
        token: h.readToken,
      }),
    );
    expect({ ...repeated, as_of: '' }).toEqual({ ...mcp, as_of: '' });
    expect(rest.text).toContain('Last quarter');
    expect(rest.needs_you?.open).toBe(0);
  });
  it('accepts a section-only read and rejects invalid shapes', async () => {
    const rest = DigestOutput.parse(
      await h.json('/v1/digest?sections=needs_you', { token: h.readToken }),
    );
    expect(rest.kpis).toBeUndefined();
    for (const query of [
      'period=today',
      'sections=anything',
      'sections=kpis&sections=anything',
      'format=csv',
    ]) {
      const response = await h.request(`/v1/digest?${query}`);
      expect(response.status).toBe(400);
    }
  });
});
