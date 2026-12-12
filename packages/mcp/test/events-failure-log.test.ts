import { McpEventError } from '@ocmgr/events';
import { afterEach, expect, it, vi } from 'vitest';
import { logEventsFailure } from '../src/events-protocol.js';

afterEach(() => vi.restoreAllMocks());

const capture = () => {
  const lines: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
};

it('logs the code and the draft reason of a failed subscribe, nothing else', () => {
  const lines = capture();
  logEventsFailure(
    'events/subscribe',
    new McpEventError(-32015, 'CallbackEndpointError https://cb.example/x?token=whsec_abc', {
      reason: 'timeout',
      url: 'https://cb.example/x',
    }),
  );
  expect(JSON.parse(lines[0] ?? '')).toEqual({
    event: 'mcp.events.failed',
    method: 'events/subscribe',
    code: -32015,
    reason: 'timeout',
  });
  expect(lines.join('')).not.toMatch(/cb\.example|whsec_|token/);
});

it('names the class and code of an unexpected error without its message', () => {
  const lines = capture();
  const err = Object.assign(new Error('connect to https://secret.example failed'), {
    code: 'ECONNREFUSED',
  });
  logEventsFailure('events/subscribe', err);
  expect(JSON.parse(lines[0] ?? '')).toEqual({
    event: 'mcp.events.failed',
    method: 'events/subscribe',
    code: -32603,
    errorClass: 'Error',
    errorCode: 'ECONNREFUSED',
  });
  expect(lines.join('')).not.toContain('secret.example');
});

it('names the failing step and the wrapped delivery error of an internal failure', () => {
  const lines = capture();
  const outpost = Object.assign(new Error('{"status":422,"message":"https://cb.example"}'), {
    name: 'APIErrorResponse',
    statusCode: 422,
    body: '{"secret":"whsec_abc"}',
  });
  logEventsFailure(
    'events/subscribe',
    new McpEventError(-32603, 'Event delivery service could not save the subscription').because(
      outpost,
    ),
  );
  expect(JSON.parse(lines[0] ?? '')).toEqual({
    event: 'mcp.events.failed',
    method: 'events/subscribe',
    code: -32603,
    message: 'Event delivery service could not save the subscription',
    cause: { errorClass: 'APIErrorResponse', status: 422 },
  });
  expect(lines.join('')).not.toMatch(/cb\.example|whsec_/);
});
