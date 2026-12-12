import type { TenantDb, TenantTx } from '@ocmgr/db';
import { egressFetch } from '@ocmgr/egress';
import { invokeTool, TOOLS_BY_NAME, type ToolContext } from '@ocmgr/mcp';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineJob, type JobContext } from '../../../packages/jobs/src/define.js';
import { memoryMetrics } from '../../../packages/telemetry/test/manual.js';
import { createApp } from '../src/app.js';

it('keeps request and handler canaries out of real metric aggregation without sockets', async () => {
  const canary = 'PrivateCanary9923';
  const metrics = memoryMetrics();
  try {
    const app = createApp({ db: {} as TenantDb });
    await app.request(`/missing/${canary}?query=${canary}`, {
      method: 'POST',
      headers: { 'x-canary': canary },
      body: canary,
    });
    await app.request(`/v1/members/${canary}?query=${canary}`);
    const tool = TOOLS_BY_NAME.get('search_members');
    if (!tool) throw new Error('search_members missing');
    await invokeTool(
      { ...tool, handler: async () => ({ secret: canary }) },
      { surface: 'mcp' } as ToolContext,
      { query: canary },
    );
    const job = defineJob({
      name: 'route.evaluate',
      schema: z.object({ workspaceId: z.string(), secret: z.string() }),
      async run() {},
    });
    await job.run({} as TenantTx, { workspaceId: canary, secret: canary }, {} as JobContext);
    await egressFetch('allow', async () => new Response(null, { status: 503 }), { kind: 'github' })(
      `https://${canary}.invalid/${canary}`,
    );
    const data = await metrics.collect();
    expect(JSON.stringify(data)).not.toContain(canary);
    const points = data.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
    expect(points.map((p) => p.descriptor.name).sort()).toEqual([
      'datum.egress.duration',
      'datum.job.duration',
      'datum.tool.duration',
      'http.server.request.duration',
    ]);
    expect(
      points
        .find((p) => p.descriptor.name === 'http.server.request.duration')
        ?.dataPoints.map((p) => p.attributes['http.route']),
    ).toContain('unmatched');
    expect(
      points.find((p) => p.descriptor.name === 'datum.egress.duration')?.dataPoints[0]?.attributes,
    ).toEqual({ 'connector.kind': 'github', outcome: 'http_5xx' });
  } finally {
    await metrics.shutdown();
  }
});
