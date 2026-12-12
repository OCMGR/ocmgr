import { screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { HttpResponse, http, server } from './failing.js';
import { mountAt } from './render.js';
import { reset } from './server.js';

beforeEach(reset);
it('shows the person and the actor chain in the order the request travelled', async () => {
  server.use(
    http.get('/v1/audit', () =>
      HttpResponse.json({
        total: 1,
        events: [
          {
            id: 'enterprise-audit',
            action: 'tag.created',
            actor: {
              type: 'user',
              id: 'ada',
              via: {
                sub: 'kong-service',
                iss: 'https://okta.example.com',
                act: { sub: 'prior-service' },
              },
            },
            subjects: {},
            createdAt: '2026-12-02T12:00:00Z',
          },
        ],
      }),
    ),
  );
  mountAt('/history');
  expect(await screen.findByText(/A teammate, via prior-service → kong-service/)).toBeVisible();
});

it('names a client actor and never prints a client-id URL', async () => {
  server.use(
    http.get('/v1/audit', () =>
      HttpResponse.json({
        total: 2,
        events: [
          {
            id: 'named-client',
            action: 'tag.created',
            actor: {
              type: 'user',
              id: 'ada',
              via: {
                sub: 'https://gateway.example/client.json',
                client: true,
                name: 'agentgateway',
                act: { sub: 'https://claude.ai/oauth/claude-code-client-metadata' },
              },
            },
            subjects: {},
            createdAt: '2026-12-02T12:00:00Z',
          },
        ],
      }),
    ),
  );
  mountAt('/history');
  expect(await screen.findByText(/A teammate, via claude\.ai → agentgateway/)).toBeVisible();
  expect(screen.queryByText(/client\.json/)).not.toBeInTheDocument();
});

it.each([
  { name: 'Cloudflare MCP Portal', via: undefined },
  { name: 'Claude', via: { sub: 'opaque-idp-actor' }, chain: 'opaque-idp-actor' },
  {
    name: 'Gateway',
    via: { sub: 'gateway', act: { sub: 'assistant' } },
    chain: 'assistant → gateway',
  },
])('shows $name beside the person on a delegated note', async ({ name, via, chain }) => {
  server.use(
    http.get('/v1/audit', () =>
      HttpResponse.json({
        total: 1,
        events: [
          {
            id: 'delegated-note',
            action: 'note.added',
            actor: {
              type: 'user',
              id: 'ada',
              clientId: 'oauth:fixture',
              clientName: name,
              via,
            },
            subjects: {},
            createdAt: '2026-12-02T12:00:00Z',
          },
        ],
      }),
    ),
  );
  mountAt('/history');
  expect(await screen.findByText(`A teammate, via ${name}, added a note`)).toBeVisible();
  if (chain) expect(screen.getByText(`Delegated through ${chain}`)).toBeVisible();
});
