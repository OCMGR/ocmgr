import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { actTokenComparison } from '../../../scripts/act-token-comparison.js';
import { ACT_COMPARISON_CODE, measureMessages } from './act-token-fixture.js';

describe('ADR 0047 whole-conversation measurement', { timeout: 60000 }, () => {
  it('executes equivalent workflows over memory MCP peers with reproducible published sizes', async () => {
    const first = await actTokenComparison();
    const second = await actTokenComparison();
    expect(second).toEqual(first);
    const { report, transcripts, received } = first;
    expect(report.fixture).toMatchObject({
      members: 40,
      vendors: 2,
      gatewayCallsPerRoute: 80,
      datumTools: 73,
      actProfileTools: 14,
    });
    const requests = (messages: typeof transcripts.direct) =>
      messages.flatMap(({ endpoint, message }) =>
        'method' in message && message.method === 'tools/call'
          ? [{ endpoint, params: message.params }]
          : [],
      );
    const directCalls = requests(transcripts.direct);
    expect(directCalls).toHaveLength(81);
    expect(directCalls.filter((call) => call.endpoint === 'swag')).toHaveLength(40);
    expect(directCalls.filter((call) => call.endpoint === 'crm')).toHaveLength(40);
    expect(requests(transcripts.act)).toHaveLength(1);
    expect(requests(transcripts.act)[0]?.params).toMatchObject({ name: 'act' });
    expect(requests(transcripts.reviewedAct)).toHaveLength(2);
    // The same two real in-process upstreams see identical 80 writes for each route.
    expect(received.slice(80, 160)).toEqual(received.slice(0, 80));
    for (let start = 160; start < 400; start += 80)
      expect(received.slice(start, start + 80)).toEqual(received.slice(0, 80));
    expect(requests(transcripts.leanAct)).toHaveLength(1);
    expect(requests(transcripts.reviewedLeanAct)).toHaveLength(2);
    expect(new Set(received.map((call) => call.args.email)).size).toBe(40);
    expect(JSON.stringify(transcripts)).not.toContain('@example.test');
    expect(JSON.stringify(transcripts.direct)).toContain('{{datum:');
    expect(report.direct).toEqual(measureMessages(transcripts.direct));
    expect(report.act).toEqual(measureMessages(transcripts.act));
    expect(report.reviewedAct).toEqual(measureMessages(transcripts.reviewedAct));
    expect(report.direct.messages).toBe(168); // Three discovery pairs, one read pair, 80 write pairs.
    expect(report.act.messages).toBe(4);
    expect(report.reviewedAct.messages).toBe(6);
    expect(
      readFileSync(
        new URL('../../../test/fixtures/site/mcp-connector.md', import.meta.url),
        'utf8',
      ),
    ).toContain(ACT_COMPARISON_CODE);
    expect(report.leanAct).toEqual(measureMessages(transcripts.leanAct));
    expect(report.reviewedLeanAct).toEqual(measureMessages(transcripts.reviewedLeanAct));
    expect(report.leanAct.messages).toBe(4);
    expect(report.reviewedLeanAct.messages).toBe(6);
  });
});
