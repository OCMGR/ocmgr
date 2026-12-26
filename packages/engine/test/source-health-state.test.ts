import { expect, it } from 'vitest';
import { sourceHealth } from '../src/source-health.js';

const now = new Date('2026-10-20T12:00:00Z');
const base: Parameters<typeof sourceHealth>[0] = {
  kind: 'github',
  direction: 'source',
  oauthConfigured: true,
  status: 'active',
  missing: false,
  emailScopeMissing: false,
  verifyFailed: false,
  hasRun: true,
  lastSuccessAt: now,
  importComplete: false,
  newerImportStaged: false,
  now,
};
it.each([
  [{}, { state: 'healthy' }],
  [
    { gatewayRotation: { since: '2026-10-20T10:00:00.000Z', overdue: false } },
    {
      state: 'attention',
      reason: 'gateway_rotation_pending',
      fix: { action: 'finish_rotation' },
      since: '2026-10-20T10:00:00.000Z',
    },
  ],
  [
    { status: 'paused', gatewayRotation: { overdue: true } },
    { state: 'attention', reason: 'gateway_rotation_overdue', fix: { action: 'finish_rotation' } },
  ],
  [
    { status: 'needs_reauth', gatewayRotation: { overdue: true } },
    { state: 'attention', reason: 'reconnect_required', fix: { action: 'reconnect' } },
  ],
  [
    { verifyFailed: true, authenticationRejected: true },
    { state: 'attention', reason: 'reconnect_required', fix: { action: 'reconnect' } },
  ],
  [
    { verifyFailed: true, authenticationRejected: true, oauthConfigured: false },
    { state: 'attention', reason: 'reconnect_required', fix: { action: 'replace_token' } },
  ],
  [{ authenticationRejected: true }, { state: 'healthy' }],
  [{ status: 'paused', verifyFailed: true, authenticationRejected: true }, { state: 'paused' }],
  [
    { status: 'paused', missing: true, verifyFailed: true, runStatus: 'failed' },
    { state: 'paused' },
  ],
  [
    { status: 'needs_reauth' },
    { state: 'attention', reason: 'reconnect_required', fix: { action: 'reconnect' } },
  ],
  [
    { status: 'disconnected', oauthConfigured: false },
    { state: 'attention', reason: 'disconnected', fix: { action: 'replace_token' } },
  ],
  [{ status: 'error' }, { state: 'attention', reason: 'verify_failed', fix: { action: 'verify' } }],
  [
    { missing: true },
    { state: 'attention', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
  ],
  [
    { emailScopeMissing: true },
    {
      state: 'attention',
      reason: 'email_scope_missing',
      fix: { action: 'grant_scope', scopes: ['users:read.email'] },
    },
  ],
  [
    { emailScopeMissing: true, oauthConfigured: false },
    {
      state: 'attention',
      reason: 'email_scope_missing',
      fix: { action: 'replace_token', scopes: ['users:read.email'] },
    },
  ],
  [
    { verifyFailed: true, runStatus: 'running' },
    { state: 'attention', reason: 'verify_failed', fix: { action: 'verify' } },
  ],
  [
    { runStatus: 'failed' },
    { state: 'attention', reason: 'run_failed', fix: { action: 'verify' } },
  ],
  [
    { runStatus: 'succeeded', pollFailed: true },
    { state: 'attention', reason: 'run_failed', fix: { action: 'verify' } },
  ],
  [{ status: 'paused', pollFailed: true }, { state: 'paused' }],
  [{ runStatus: 'running' }, { state: 'ingesting' }],
  [{ hasRun: false, lastSuccessAt: null }, { state: 'never' }],
  // Unfinished sources keep a repair even before the first run.
  [
    { hasRun: false, lastSuccessAt: null, missing: true },
    { state: 'never', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
  ],
  [
    { hasRun: false, lastSuccessAt: null, missing: true, verifyFailed: true },
    { state: 'never', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
  ],
  [
    { hasRun: false, lastSuccessAt: null, status: 'disconnected', oauthConfigured: false },
    { state: 'never', reason: 'disconnected', fix: { action: 'replace_token' } },
  ],
  [
    { hasRun: false, lastSuccessAt: null, lastEventAt: now, missing: true },
    { state: 'attention', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
  ],
  [
    { hasRun: false, status: 'disconnected' },
    { state: 'attention', reason: 'disconnected', fix: { action: 'reconnect' } },
  ],
  [
    { lastSuccessAt: null, runStatus: 'failed', missing: true },
    { state: 'attention', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
  ],
  [
    { direction: 'sink', hasRun: false, lastSuccessAt: null, status: 'disconnected' },
    { state: 'attention', reason: 'disconnected', fix: { action: 'reconnect' } },
  ],
  [{ direction: 'sink', missing: true, verifyFailed: true }, { state: 'sink' }],
  [
    { direction: 'sink', status: 'needs_reauth' },
    { state: 'attention', reason: 'reconnect_required', fix: { action: 'reconnect' } },
  ],
  [{ lastSuccessAt: new Date('2026-10-13T11:59:59.999Z') }, { state: 'no_recent_data' }],
  [{ lastSuccessAt: new Date('2026-10-13T12:00:00Z') }, { state: 'healthy' }],
  [{ lastSuccessAt: null, lastEventAt: now }, { state: 'healthy' }],
  [{ kind: 'enrichment', lastSuccessAt: new Date('2020-01-01') }, { state: 'healthy' }],
  [{ kind: 'csv', importComplete: true }, { state: 'no_recent_data' }],
  [{ kind: 'slack-export', importComplete: true }, { state: 'no_recent_data' }],
  [{ kind: 'csv', importComplete: true, newerImportStaged: true }, { state: 'healthy' }],
] as const)('derives health from committed state: %j', (input, expected) => {
  expect(sourceHealth({ ...base, ...input })).toEqual(expected);
});

it.each([
  { status: 'error', missing: true },
  { status: 'needs_reauth', missing: true },
  { status: 'disconnected', emailScopeMissing: true },
  { status: 'disconnected', verifyFailed: true },
  { missing: true, verifyFailed: true, authenticationRejected: true },
  { missing: true, unresolvedDeliveryFailed: true },
  { missing: true, pollFailed: true },
  { missing: true, presenceFailingSince: now },
] as const)('keeps failures visible before the first run: %j', (input) => {
  expect(sourceHealth({ ...base, hasRun: false, lastSuccessAt: null, ...input }).state).toBe(
    'attention',
  );
});

it('directs unresolved delivery failures to the intake log', () => {
  expect(sourceHealth({ ...base, unresolvedDeliveryFailed: true })).toEqual({
    state: 'attention',
    reason: 'delivery_failed',
    fix: { action: 'open_log' },
  });
});

it('flags failing presence polls with when they began, below a paused source', () => {
  const since = new Date('2026-10-18T09:00:00Z');
  expect(sourceHealth({ ...base, presenceFailingSince: since })).toEqual({
    state: 'attention',
    reason: 'presence_failed',
    fix: { action: 'verify' },
    since: '2026-10-18T09:00:00.000Z',
  });
  expect(sourceHealth({ ...base, status: 'paused', presenceFailingSince: since })).toEqual({
    state: 'paused',
  });
  expect(sourceHealth({ ...base, presenceFailingSince: null })).toEqual({ state: 'healthy' });
});

it.each([
  [{ status: 'disconnected' }, 'disconnected'],
  [{ status: 'needs_reauth' }, 'reconnect_required'],
  [{ missing: true }, 'setup_incomplete'],
  [{ verifyFailed: true }, 'verify_failed'],
  [{ runStatus: 'failed' }, 'run_failed'],
  [{ unresolvedDeliveryFailed: true }, 'delivery_failed'],
  [{ status: 'error' }, 'presence_failed'],
  [{ runStatus: 'running' }, 'presence_failed'],
] as const)('orders presence failure below specific source failures: %j', (input, reason) => {
  expect(
    sourceHealth({ ...base, ...input, presenceFailingSince: new Date('2026-10-18T09:00:00Z') }),
  ).toMatchObject({ state: 'attention', reason });
});

it('offers verification instead of a replacement key for local MCP without authentication', () => {
  expect(
    sourceHealth({
      ...base,
      kind: 'enrichment',
      status: 'needs_reauth',
      oauthConfigured: false,
      credentialFree: true,
    }).fix?.action,
  ).toBe('verify');
});
