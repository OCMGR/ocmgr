import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const docs = readFileSync(new URL('../test/fixtures/site/events.md', import.meta.url), 'utf8');
it('has one tenant cutover, with verification before disabling and explicit rollback', () => {
  const earlier = docs.split('### Workspace UUID case on upgrade')[1]?.split('### What Outpost')[0];
  expect(earlier).toContain('(#coordinated-tenant-case-cutover)');
  expect(earlier).not.toContain('```sh');
  const cutover =
    docs.split('### Coordinated tenant case cutover')[1]?.split('### Populated migration')[0] ?? '';
  const gates = [
    '**Inventory',
    '**Agree the window',
    '**Pause publishers',
    '**Prepare dual-key',
    '**Controlled verification',
    '**Disable legacy',
    '**Resume only',
  ];
  let previous = -1;
  for (const gate of gates) {
    const index = cutover.indexOf(gate);
    expect(index).toBeGreaterThan(previous);
    previous = index;
  }
  expect(cutover).toContain('re-enable legacy destinations');
  expect(cutover).toContain('does\nnot redirect it');
  expect(cutover).toContain('eligible_for_retry:false');
  expect(cutover).toContain('verify-receipt --event-id "$TEST_ID" --require-valid-signature');
  expect(cutover).not.toMatch(/-X DELETE|events publish --since/);
  expect(cutover).toContain('/api/v1$1');
});

it('the documented drain gate refuses delayed retries, inflight work, missing namespaces and query failures', ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-drain-doc-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const gate = docs.match(/ {3}assert_drained\(\) \{([\s\S]*?)\n {3}\}/)?.[0];
  expect(gate).toBeDefined();
  const run = (overrides: Record<string, string> = {}) =>
    spawnSync(
      'bash',
      [
        '-c',
        `
    docker() { if [ "$BROKER_FAIL" = 1 ]; then return 1; fi; printf '%s' "$QUEUES"; }
    redis_read() {
      if [ "$REDIS_FAIL" = 1 ]; then return 1; fi
      if [ "$1" = EXISTS ]; then printf '%s' "$EXISTS";
      elif [ "$2" = rsmq:deliverymq-retry ]; then printf '%s' "$RETRIES";
      else printf '%s' "$DLQ"; fi
    }
    ${gate}
    assert_drained
  `,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          CUTOVER_DIR: dir,
          RSMQ_PREFIX: 'rsmq:',
          QUEUES: '[{"name":"delivery","messages_ready":0,"messages_unacknowledged":0}]',
          EXISTS: '1',
          RETRIES: '0',
          DLQ: '0',
          ...overrides,
        },
      },
    );
  expect(run().status).toBe(0);
  for (const bad of [
    { RETRIES: '1' },
    { DLQ: '1' },
    { EXISTS: '0' },
    { REDIS_FAIL: '1' },
    { BROKER_FAIL: '1' },
    { QUEUES: '[]' },
    { QUEUES: 'not-json' },
    { QUEUES: '[{"messages_ready":0,"messages_unacknowledged":1}]' },
    { QUEUES: '[{"messages_ready":1,"messages_unacknowledged":0}]' },
  ])
    expect(run(bad).status).not.toBe(0);
});

// The Fly owner cutover moved to ocmgr-internal (test/fly-contract.test.ts).
