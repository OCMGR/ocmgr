import { join } from 'node:path';
import { bindEvent, localReporter } from './reporting.mjs';

// Only a finished hook supplies the public event run ID. Never infer success
// from the latest job status, a generated summary or a nearby timestamp.
export function observation(event, config, delivery) {
  if (
    typeof delivery !== 'string' ||
    !/^mcp\.[A-Za-z0-9_.-]+$/.test(delivery) ||
    !delivery.endsWith(`.${config.subscription}`)
  )
    return;
  const result = new Map([
    ['ok', 'completed'],
    ['error', 'failed'],
    ['skipped', 'skipped'],
  ]).get(event.status);
  if (!result) return;
  const incoming = {
    agent: 'OpenClaw',
    source: 'mcp-events',
    job: event.jobId,
    run: event.runId,
    eventId: delivery,
  };
  const steps = ['execution', 'announcement'];
  const binding = bindEvent(
    { subscription: config.subscription, delivery, steps },
    incoming,
    config.subscription,
  );
  if (!binding) return;
  let announcement;
  if (result === 'completed') {
    if (event.deliveryStatus === 'delivered' && event.delivered !== false)
      announcement = 'accepted';
    if (event.deliveryStatus === 'not-requested' && event.delivered !== true)
      announcement = 'silent';
    if (event.deliveryStatus === 'not-delivered' && event.delivered !== true) {
      if (event.deliveryError) announcement = 'failed';
      else if (event.deliverySuppressionReason) announcement = 'silent';
    }
  }
  // A late definitive announcement can advance a previously incomplete run.
  const sequence = announcement ? 2 : 1;
  return [binding, { ...incoming, result, sequence, announcement }];
}

function transport(origin, key) {
  const url = new URL(origin);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !key?.trim()
  )
    throw new Error('Datum reporting requires an HTTPS origin and a server credential');
  async function post(path, input) {
    const response = await fetch(new URL(path, url), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('Report refused'), { status: response.status });
    }
    return response;
  }
  return {
    async start(input) {
      return (await post('/v1/workflow-runs', input)).json();
    },
    async report({ run_id, ...update }, plan) {
      if (!/^[a-f0-9-]{36}$/.test(run_id)) throw new Error('Invalid run');
      const body = forPlan(update, plan);
      const res = await post(`/v1/workflow-runs/${run_id}/updates`, body);
      await res.body?.cancel();
    },
  };
}

// A receipt only contains the delivery ID. Read the actual step keys from
// Datum, so a missing announcement never silently completes a two-step plan.
export function forPlan(update, plan) {
  const keys = plan
    .map((step) => step.key)
    .sort()
    .join(',');
  if (keys === 'announcement,execution') return update;
  if (keys !== 'execution') throw new Error('Unsupported plan');
  const [execution] = update.steps;
  return { ...update, state: execution.state, steps: [execution] };
}

export default {
  id: 'datum-reporting',
  name: 'Datum reporting',
  register(api) {
    const { server, jobs } = api.pluginConfig ?? {};
    if (!server || !jobs?.length) return;
    const allowed = new Map(jobs.map((job) => [job.jobId, job]));
    if (allowed.size !== jobs.length) throw new Error('Duplicate Datum job');
    const emit = localReporter({
      ...transport(process.env.DATUM_REPORTING_ORIGIN, process.env.DATUM_MCP_API_KEY),
      transient: (e) =>
        e.name === 'TimeoutError' || e instanceof TypeError || e.status === 429 || e.status >= 500,
    });
    api.on('cron_changed', async (event) => {
      const cfg = allowed.get(event.jobId);
      const schedule = event.job?.schedule;
      if (
        !cfg ||
        event.action !== 'finished' ||
        event.job?.id !== event.jobId ||
        schedule?.kind !== 'event' ||
        schedule.source !== 'mcp-events' ||
        schedule.options?.server !== server ||
        !/^event:[0-9a-f]{64}$/.test(event.runId ?? '')
      )
        return;
      try {
        const { findDelivery } = await import('./receipt.mjs');
        const path = join(api.runtime.state.resolveStateDir(), 'state', 'openclaw.sqlite');
        const delivery = findDelivery(path, event.jobId, event.runId);
        const pair = observation(event, cfg, delivery);
        if (pair) await emit(...pair);
        else api.logger.warn('Datum skipped an unmatched MCP event receipt');
      } catch (error) {
        api.logger.warn(
          error.status
            ? `Datum refused the report (HTTP ${error.status})`
            : 'Datum could not read the receipt or submit the outcome',
        );
      }
    });
  },
};
