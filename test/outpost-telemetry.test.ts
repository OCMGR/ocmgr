import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { read } from './workspace.js';

it('maps Outpost-only secrets to metrics-only OTLP after migrations without logging them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-telemetry-'));
  try {
    const upstream = join(dir, 'upstream.sh');
    const wrapper = join(dir, 'wrapper.sh');
    // Inspect only this child, with synthetic credentials; never inherit operator secrets.
    writeFileSync(
      upstream,
      `#!/bin/sh
"${process.execPath}" -e 'console.log(JSON.stringify({args: process.argv.slice(1), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("OTEL_")))}))' -- "$@"
`,
    );
    writeFileSync(
      wrapper,
      read('deploy/events/outpost-entrypoint.sh').replace(
        'UPSTREAM=/usr/local/bin/entrypoint.sh',
        `UPSTREAM='${upstream}'`,
      ),
    );
    const endpoint = 'https://collector.invalid/otlp';
    const headers = 'Authorization=Basic%20test-only';
    const enabled = {
      OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OUTPOST_OTEL_EXPORTER_OTLP_HEADERS: headers,
      OCMGR_OUTPOST_CELL: 'example-cell',
    };
    const run = (extra: Record<string, string>, args = ['serve']) =>
      spawnSync('/bin/sh', [wrapper, ...args], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, OCMGR_EGRESS_PRIVATE: 'allow', ...extra },
      });
    for (const extra of [
      {},
      { OCMGR_OUTPOST_CELL: 'example-cell' },
      { OUTPOST_OTEL_EXPORTER_OTLP_HEADERS: headers },
    ]) {
      const result = run(extra);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).env).toEqual({});
    }
    const result = run({ ...enabled, OCMGR_OUTPOST_MIGRATE_ON_START: '1' });
    expect(result.status).toBe(0);
    const [migration, delivery] = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(migration).toEqual({ args: ['migrate', 'apply', '--yes'], env: {} });
    expect(delivery.env).toEqual({
      OTEL_SERVICE_NAME: 'ocmgr-outpost',
      OTEL_RESOURCE_ATTRIBUTES: 'ocmgr.cell=example-cell',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_HEADERS: headers,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
    });
    expect(result.stderr).not.toContain(headers);
    expect(result.stderr).not.toContain(endpoint);
    for (const args of [['migrate', 'apply', '--yes'], ['--help'], ['--version']]) {
      const result = run(enabled, args);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).env).toEqual({});
    }
    const incomplete = run({ OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    expect(incomplete.status).toBe(2);
    expect(incomplete.stdout).toBe('');
    expect(incomplete.stderr).not.toContain(endpoint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
