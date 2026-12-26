import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertPublicDestination } from '@ocmgr/egress';
import { classifyError } from '@ocmgr/engine';
import { publicError, renderError } from '@ocmgr/mcp';
import { expect, it } from 'vitest';
import { ssoAccess } from '../../../packages/auth/src/sso.js';
import {
  discoverPublicJwks,
  discoverTrustedIssuer,
} from '../../../packages/auth/src/trusted-issuers.js';
import { toCliError } from '../../../packages/cli/src/errors.js';
import { accessRefusal } from '../../../packages/mcp/src/tools/shared.js';
import { toApiError } from '../src/errors.js';

const issuer = 'https://idp.example.com';
const keys = 'https://keys.example.com/private-path';

async function refusal(call: Promise<unknown>, status: 400 | 502) {
  const error = await call.catch(accessRefusal);
  const code = status === 502 ? 'CONNECTOR' : 'USAGE';
  expect(toApiError(error)).toMatchObject({ status, code });
  expect(toCliError(error)).toMatchObject({ code, exitCode: status === 502 ? 5 : 2 });
  if (status === 502) expect(classifyError(error).kind).toBe('connector_failed');
  for (const render of [publicError, renderError, toCliError, toApiError]) {
    const result = render(error);
    expect(result.code).toBe(code);
    expect(result.message + (result.hint ?? '')).not.toMatch(/private|https?:/);
  }
}

it.each(['ETIMEOUT', 'ESERVFAIL', 'ENOTFOUND', 'ENODATA'])(
  'classifies TXT lookup %s',
  async (code) => {
    const domain = 'acme.example';
    const db = { select: () => ({ from: () => ({ where: () => [{ domain }] }) }) };
    const service = ssoAccess({ db } as never, {
      workspaceId: 'workspace',
      operator: true,
      resolveTxt: async () => {
        throw Object.assign(new Error('private'), { code });
      },
    });
    await refusal(
      service.verifyDomain(domain),
      code === 'ENOTFOUND' || code === 'ENODATA' ? 400 : 502,
    );
  },
);

it.each(['unreachable', '503', '404', 'bad json', 'wrong issuer'])(
  'classifies discovery and key reads for %s',
  async (failure) => {
    const status = failure === '503' || failure === 'unreachable' ? 502 : 400;
    const fetcher: typeof fetch = async () => {
      if (failure === 'unreachable') throw new Error(`private ${issuer}`);
      if (failure === 'wrong issuer') return Response.json({ issuer: keys, jwks_uri: keys });
      return new Response('private', { status: Number(failure) || 200 });
    };
    await refusal(discoverTrustedIssuer(issuer, fetcher), status);
    await refusal(discoverPublicJwks(keys, fetcher), status);
    await refusal(
      discoverTrustedIssuer(issuer, async (url) =>
        String(url) === keys ? fetcher(url) : Response.json({ issuer, jwks_uri: keys }),
      ),
      status,
    );

    const rows = [[], [{ domain: 'acme.example' }], { limit: () => [{ issuer }] }];
    const db = { select: () => ({ from: () => ({ where: () => rows.shift() }) }) };
    const service = ssoAccess({ db, fetchOidc: fetcher } as never, {
      workspaceId: 'workspace',
      operator: true,
    });
    await refusal(service.setProvider({ issuer, clientId: 'id', clientSecret: 'private' }), status);
    if (failure !== 'wrong issuer') await refusal(service.testProvider(), status);
  },
);

it('leaves a host that does not resolve, or redirects, for the caller to fix', async () => {
  const unresolved: typeof fetch = async (url) => {
    await assertPublicDestination(String(url), 'deny', async () => []);
    return new Response();
  };
  await refusal(discoverTrustedIssuer(issuer, unresolved), 400);
  const lookup = (code: string) => async () => {
    await assertPublicDestination(issuer, 'deny', async () => {
      throw Object.assign(new Error('private'), { code });
    });
    return new Response();
  };
  await refusal(discoverTrustedIssuer(issuer, lookup('ENOTFOUND')), 400);
  await refusal(discoverTrustedIssuer(issuer, lookup('ETIMEOUT')), 502);

  const server = createServer((_, response) => {
    response.writeHead(302, { location: '/elsewhere' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const redirected: typeof fetch = () =>
      fetch(`http://127.0.0.1:${port}/`, { redirect: 'error' });
    await refusal(discoverTrustedIssuer(issuer, redirected), 400);
  } finally {
    server.close();
  }
});
