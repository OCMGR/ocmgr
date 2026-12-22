// Local integration helper for trusted plugins. Never expose this as an HTTP handler.
// Host supplies authenticated, normalized observations and the original durable binding.
import { createHash } from 'node:crypto';

const required = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512;
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function identity(e) {
  if (e.agent === 'Hermes') return [e.agent, e.route, e.messageId, e.session, e.turn];
  if (e.agent === 'OpenClaw') return [e.agent, e.source, e.eventId, e.job, e.run];
  return [];
}

// Persist this result alongside the local turn/job. A hook delivery ID is never
// sufficient. Only enroll routes explicitly configured for this integration.
export function bindEvent(ref, incoming, subscription) {
  const ids = identity(incoming);
  if (
    !ids.length ||
    !ids.every(required) ||
    ids[2] !== ref?.delivery ||
    !required(subscription) ||
    ref.subscription !== subscription ||
    !Array.isArray(ref.steps) ||
    !ref.steps.includes('execution')
  )
    return;
  return {
    delivery: ref.delivery,
    subscription,
    binding: digest(subscription, ...ids),
    announcement: incoming.agent === 'OpenClaw' && ref.steps.includes('announcement'),
  };
}

export function progress(binding, observation) {
  const { sequence, result } = observation;
  if (
    !binding ||
    digest(binding.subscription, ...identity(observation)) !== binding.binding ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    return;
  const steps = [];
  let state;
  const execution = (value, reason) =>
    steps.push({ key: 'execution', state: value, ...(reason ? { reason } : {}) });
  if (result === 'started') {
    state = 'running';
    execution(state);
  } else if (result === 'failed' || result === 'interrupted') {
    state = 'failed';
    execution(state, 'unknown');
  } else if (result === 'skipped') {
    state = 'skipped';
    execution(state);
  } else if (observation.agent === 'Hermes' && ['approval', 'clarification'].includes(result)) {
    state = 'waiting';
    execution(state, result === 'approval' ? 'approval_required' : 'input_required');
  } else if (observation.agent === 'Hermes' && ['expired', 'denied'].includes(result)) {
    state = 'failed';
    execution(state, result === 'expired' ? 'timeout' : 'rejected');
  } else if (result === 'completed') {
    execution('completed');
    state = 'completed';
    if (binding.announcement) {
      const value = new Map([
        ['accepted', 'completed'],
        ['failed', 'failed'],
        ['silent', 'skipped'],
      ]).get(observation.announcement);
      // A late receipt can finish the announcement. Silence must be explicit.
      if (!value) state = 'running';
      else {
        steps.push({ key: 'announcement', state: value });
        if (value === 'failed') state = 'failed';
      }
    }
  } else return;
  // A changed payload with the same sequence must hit the existing conflict check.
  return { sequence, update_id: digest(binding.binding, sequence), state, steps };
}

// Reuse the authenticated reporter and server idempotency. A job retries only
// transient errors. Never replay the trigger or forward the original hook body.
export function localReporter({
  start,
  report,
  submit = async ({ update, ...input }) => {
    const run = await start(input);
    await report({ ...update, run_id: run.id });
  },
  transient,
  capacity = 32,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)
    throw new RangeError('Invalid queue size');
  let queued = 0;
  const tails = new Map();
  return async (binding, observation) => {
    const update = progress(binding, observation);
    if (!update) return false;
    if (queued >= capacity) throw new Error('Reporter busy');
    queued++;
    const { binding: key, delivery, subscription, host_run } = binding;
    const pending = (tails.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            await submit({
              subscription,
              delivery,
              execution_key: key,
              update,
              ...(host_run ? { host_run } : {}),
            });
            return true;
          } catch (error) {
            if (attempt >= 2 || !transient(error)) throw error;
            await delay(250 * 2 ** attempt);
          }
        }
      });
    tails.set(key, pending);
    try {
      return await pending;
    } finally {
      queued--;
      if (tails.get(key) === pending) tails.delete(key);
    }
  };
}
