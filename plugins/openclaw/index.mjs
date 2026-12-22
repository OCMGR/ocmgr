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
    if (event.completionStatus === 'failed') announcement = 'failed';
    else if (event.deliveryStatus === 'delivered' && event.delivered !== false)
      announcement = 'accepted';
    else if (event.deliveryStatus === 'not-requested' && event.delivered !== true)
      announcement = 'silent';
    else if (event.deliveryStatus === 'not-delivered' && event.delivered !== true) {
      if (event.deliveryError) announcement = 'failed';
      else if (event.deliverySuppressionReason) announcement = 'silent';
    }
  }
  // A late definitive announcement can advance a previously incomplete run.
  const sequence = announcement ? 2 : 1;
  return [binding, { ...incoming, result, sequence, announcement }];
}

// The run's page in the Control UI, as parts. Datum builds the link and shows it
// after an owner allows the address. Omit anything Datum would refuse, because a
// missing link must never cost the outcome.
export function hostRun(event, config) {
  const { publicOrigin, controlUi } = config?.gateway ?? {};
  if (typeof publicOrigin !== 'string' || controlUi?.enabled === false) return;
  const url = URL.parse(publicOrigin);
  const basePath = controlUi?.basePath ?? '';
  if (typeof basePath !== 'string') return;
  const base = basePath.trim().replace(/^\/+|\/+$/g, '');
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !/^(?:[A-Za-z0-9._~-]+(?:\/|$))*$/.test(base) ||
    ![event.jobId, event.runId].every(
      (id) => typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id),
    )
  )
    return;
  const address = `${url.origin}${base ? `/${base}` : ''}`;
  // Datum compares the canonical form, which would collapse a dot segment.
  if (address.length > 300 || (base && URL.parse(address)?.pathname !== `/${base}`)) return;
  return { address, job: event.jobId, run: event.runId };
}

function transport(origin, key) {
  const url = URL.parse(origin);
  // Never surface a URL parser error containing the configured input.
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !key?.trim()
  )
    throw new Error('Datum reporting requires an HTTPS origin and a server credential');
  return async (input) => {
    const response = await fetch(new URL('/v1/workflow-runs', url), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, reporting_host: 'OpenClaw' }),
    });
    await response.body?.cancel();
    if (!response.ok) throw Object.assign(new Error('Report refused'), { status: response.status });
  };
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
      submit: transport(process.env.DATUM_REPORTING_ORIGIN, process.env.DATUM_MCP_API_KEY),
      transient: (e) =>
        e.name === 'TimeoutError' || e instanceof TypeError || e.status === 429 || e.status >= 500,
    });
    api.on('cron_changed', async (event, context) => {
      const cfg = allowed.get(event.jobId);
      const schedule = event.job?.schedule;
      if (
        !cfg ||
        event.action !== 'finished' ||
        event.job?.id !== event.jobId ||
        schedule?.kind !== 'event' ||
        schedule.source !== 'mcp-events' ||
        schedule.options?.server !== server ||
        typeof event.runId !== 'string' ||
        !/^event:[0-9a-f]{64}$/.test(event.runId)
      )
        return;
      try {
        const { findDelivery } = await import('./receipt.mjs');
        const path = join(api.runtime.state.resolveStateDir(), 'state', 'openclaw.sqlite');
        const delivery = findDelivery(path, event.jobId, event.runId);
        const pair = observation(event, cfg, delivery);
        if (pair) {
          const [binding, outcome] = pair;
          await emit({ ...binding, host_run: hostRun(event, context?.config) }, outcome);
        } else api.logger.warn('Datum skipped an unmatched MCP event receipt');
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
