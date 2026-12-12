import { failureSummary } from '@ocmgr/engine';
import { expect, it, vi } from 'vitest';
import { mcpRequestLogger } from '../src/commands/serve.js';

it('writes only protocol metadata to the app log, excluding HTTP principal IDs and arbitrary fields', () => {
  const note = vi.fn();
  const log = mcpRequestLogger({ note });
  log('request', { user_id: 'person-id', key_id: 'key-id', client_id: 'client-id' });
  expect(note).not.toHaveBeenCalled();
  const metadata = {
    level: 'info',
    method: 'server/discover',
    protocol_version: '2026-07-28',
    client_name: 'ChatGPT',
    trace_id: '1'.repeat(32),
  };
  log('mcp request', {
    ...metadata,
    params: { secret: 'credential' },
    user_id: 'person-id',
    id: 'rpc-id',
    authorization: 'Bearer token',
  });
  expect(note).toHaveBeenCalledExactlyOnceWith('mcp request', metadata);
});

it('adds how the request ended: status, response bytes and milliseconds, numbers only', () => {
  const note = vi.fn();
  const metadata = { level: 'info', method: 'tools/list', protocol_version: '2026-07-28' };
  mcpRequestLogger({ note })('mcp request', {
    ...metadata,
    status: 200,
    bytes: 587112,
    ms: 41,
    body: '{"result":"never logged"}',
  });
  expect(note).toHaveBeenCalledExactlyOnceWith('mcp request', {
    ...metadata,
    status: 200,
    bytes: 587112,
    ms: 41,
  });
  note.mockClear();
  mcpRequestLogger({ note })('mcp request', { ...metadata, status: '200', bytes: 'x' });
  expect(note).toHaveBeenCalledExactlyOnceWith('mcp request', metadata);
});

it('keeps INTERNAL stack frames while discarding messages, arguments and identities', () => {
  const note = vi.fn();
  const summary = failureSummary(new Error('credential-sentinel\n    at credential-sentinel'));
  mcpRequestLogger({ note })('mcp tool failed', {
    tool: 'create_connection',
    ...summary,
    args: { token: 'credential-sentinel' },
    user_id: 'person-id',
  });
  expect(note.mock.calls[0]?.[1]).toMatchObject({ code: 'INTERNAL', tool: 'create_connection' });
  expect(note.mock.calls[0]?.[1].frames.length).toBeGreaterThan(0);
  expect(JSON.stringify(note.mock.calls)).not.toMatch(/credential-sentinel|person-id/);
});

it('logs only the route template and timing for traced HTTP requests', () => {
  const note = vi.fn();
  const log = mcpRequestLogger({ note });
  const summary = {
    trace_id: 'a'.repeat(32),
    method: 'GET',
    route: '/v1/members/:id',
    status: 200,
    ms: 3,
  };
  log('request', { ...summary, path: '/v1/members/private', ws_id: 'private' });
  log('request', { ...summary, trace_id: 'invalid' });
  expect(note).toHaveBeenCalledExactlyOnceWith('request', summary);
});

it('logs an unhandled HTTP failure with its class, codes, route and frames, never its message', () => {
  const note = vi.fn();
  const summary = failureSummary(new Error('credential-sentinel\n    at credential-sentinel'));
  const { message: _message, ...rest } = summary;
  mcpRequestLogger({ note })('unhandled', {
    trace_id: 'b'.repeat(32),
    req_id: 'req-1',
    method: 'GET',
    route: '/v1/members/:id',
    ...rest,
    message: 'credential-sentinel',
    path: '/v1/members/person-id',
    user_id: 'person-id',
  });
  expect(note).toHaveBeenCalledOnce();
  expect(note.mock.calls[0]?.[0]).toBe('unhandled');
  expect(note.mock.calls[0]?.[1]).toMatchObject({
    trace_id: 'b'.repeat(32),
    req_id: 'req-1',
    method: 'GET',
    route: '/v1/members/:id',
    code: 'INTERNAL',
    error_class: 'Error',
  });
  expect(note.mock.calls[0]?.[1].frames.length).toBeGreaterThan(0);
  expect(JSON.stringify(note.mock.calls)).not.toMatch(/credential-sentinel|person-id/);
});

it('logs why /healthz answered 503', () => {
  const note = vi.fn();
  mcpRequestLogger({ note })('healthz database unreachable', {
    req_id: 'req-2',
    error: 'connect ECONNREFUSED',
    extra: 'dropped',
  });
  expect(note).toHaveBeenCalledExactlyOnceWith('healthz database unreachable', {
    req_id: 'req-2',
    error: 'connect ECONNREFUSED',
  });
});
