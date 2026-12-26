import { TOOLS } from '@ocmgr/mcp';
import { expect, it } from 'vitest';
import { exemptFromGate } from '../src/hosting-gate.js';
import { RateLimiter } from '../src/rate-limit.js';
import { boundRoutes } from '../src/v1/bindings.js';

it('keeps all SCIM protocol and management operations available when a hosted subscription lapses', () => {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of [
      '/auth/scim/v2/Users',
      '/auth/scim/v2/Groups',
      '/v1/sso/scim',
      '/v1/sso/scim/rotate',
      '/v1/sso/scim/revoke',
    ])
      expect(exemptFromGate(method, path)).toBe(true);
  }
});
it('limits each connection to 600 requests per minute independently', () => {
  const limiter = new RateLimiter({ limit: 600, intervalSeconds: 60 }, () => 0);
  for (let i = 0; i < 600; i++) expect(limiter.take('scim-a').allowed).toBe(true);
  expect(limiter.take('scim-a').allowed).toBe(false);
  expect(limiter.take('scim-b').allowed).toBe(true);
});

it('mounts each SCIM tool as exactly one admin REST route from its shared schema', () => {
  const routes = boundRoutes();
  const tools = TOOLS.filter((tool) => tool.name.includes('scim'));
  expect(tools).toHaveLength(5);
  for (const tool of tools) {
    const bindings = routes.filter((route) => route.tool === tool.name && !route.alias);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.route).toBe(tool.route);
    expect(bindings[0]?.scope).toBe('admin');
    expect(bindings[0]?.definition.input).toBe(tool.input);
  }
});
