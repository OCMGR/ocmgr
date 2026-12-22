import { describe, expect, it } from 'vitest';
import { progressInput, runInput } from '../src/workflow.js';

const first = { delivery: 'mcp.event', subscription: 'sub_test' };
const report = {
  run_id: 'c1f0a1de-7f0b-4c7b-9a53-3f0f3a3c5c11',
  update_id: 'review_1',
  sequence: 1,
  state: 'running',
};
const NIL = '00000000-0000-0000-0000-000000000000';

// ChatGPT fills optional fields instead of leaving them out, and a first run
// was refused with "Invalid UUID at previous_run".
describe('workflow reporting input', () => {
  it.each([null, '', NIL])('reads %j in an optional field as not supplied', (blank) => {
    const run = runInput.parse({
      ...first,
      execution_key: blank,
      previous_run: blank,
      reporting_host: blank,
      update: blank,
    });
    expect(run.execution_key).toBe('initial');
    expect(run.previous_run).toBeUndefined();
    expect(run.reporting_host).toBeUndefined();
    expect(run.update).toBeUndefined();

    const progress = progressInput.parse({
      ...report,
      steps: [{ key: 'review', state: 'completed', reason: blank }],
      external_id: blank,
      request_handoff: blank,
      traceparent: blank,
      handoff_id: blank,
    });
    expect(progress.steps[0]?.reason).toBeUndefined();
    expect(progress.external_id).toBeUndefined();
    expect(progress.request_handoff).toBeUndefined();
    expect(progress.traceparent).toBeUndefined();
    expect(progress.handoff_id).toBeUndefined();
  });
  it('still refuses a wrong value, and a blank required field', () => {
    expect(runInput.safeParse({ ...first, previous_run: 'latest' }).success).toBe(false);
    expect(runInput.safeParse({ ...first, reporting_host: 'ChatGPT' }).success).toBe(false);
    expect(runInput.safeParse({ ...first, delivery: '' }).success).toBe(false);
    expect(progressInput.safeParse({ ...report, steps: [], run_id: '' }).success).toBe(false);
  });
});
