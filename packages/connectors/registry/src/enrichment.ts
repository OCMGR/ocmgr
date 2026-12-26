import type { Connector } from '@ocmgr/core';
import { verificationFailure, verificationGuidance } from '@ocmgr/core';
import { createApollo } from '@ocmgr/enrichment-apollo';
import { EnrichmentError } from '@ocmgr/enrichment-core';
import { createMcp, enrichmentMapping, McpConfig } from '@ocmgr/enrichment-mcp';
import { createPdl } from '@ocmgr/enrichment-pdl';
import { z } from 'zod';
/*
 * Discriminated on `provider` rather than a plain union: a plain union of two
 * strict objects reports "PDL" as "(root): Invalid input". The discriminator makes
 * the same mistake read "provider: Invalid option: expected one of …".
 */
export const EnrichmentConfig = z.discriminatedUnion('provider', [
  z.strictObject({
    connector: z.literal('enrichment').optional(),
    provider: z.enum(['pdl', 'apollo']),
  }),
  McpConfig.safeExtend({
    connector: z.literal('enrichment').optional(),
    provider: z.literal('mcp'),
  }),
]);
const adapterFor = (config: z.infer<typeof EnrichmentConfig>) =>
  config.provider === 'mcp'
    ? createMcp((({ provider: _p, connector: _c, ...mcp }) => mcp)(config))
    : config.provider === 'pdl'
      ? createPdl()
      : createApollo();
export const enrichmentConnector: Connector<z.infer<typeof EnrichmentConfig>, null> = {
  name: 'enrichment',
  source: 'enrichment',
  configSchema: EnrichmentConfig,
  cursorSchema: z.null(),
  async prepareConfig(config, previous, patch) {
    // Validate installed mappings on writes only. Stored configs must remain
    // readable and editable if a downgrade removes their mapping. A merge
    // leaving that field untouched may change unrelated fields; create, replace
    // and every explicit selection must name an installed catalogue entry.
    if (
      config.provider === 'mcp' &&
      !(
        previous?.provider === 'mcp' &&
        previous.mapping === config.mapping &&
        patch !== undefined &&
        !Object.hasOwn(patch, 'mapping')
      )
    ) {
      try {
        enrichmentMapping(config.mapping);
      } catch (error) {
        throw new z.ZodError([
          {
            code: 'custom',
            path: ['mapping'],
            message: error instanceof Error ? error.message : 'Invalid enrichment mapping.',
          },
        ]);
      }
    }
    return config;
  },
  setup: {
    auth: { kind: 'secret' },
    inputs: [
      {
        name: 'provider',
        label: 'Provider',
        kind: 'string',
        required: true,
        options: ['pdl', 'apollo', 'mcp'],
      },
      {
        name: 'apiKey',
        label: 'Provider API key or MCP bearer token',
        kind: 'secret',
        required: false,
      },
      { name: 'clientId', label: 'Customer OAuth client ID', kind: 'secret', required: false },
      {
        name: 'clientSecret',
        label: 'Customer OAuth client secret (if confidential)',
        kind: 'secret',
        required: false,
      },
      { name: 'url', label: 'MCP server URL', kind: 'url', required: false },
      { name: 'tool', label: 'MCP tool name', kind: 'string', required: false },
      {
        name: 'argument',
        label: 'Tool argument that takes the lookup value',
        kind: 'string',
        required: false,
      },
      { name: 'mapping', label: 'Reviewed mapping name', kind: 'string', required: false },
      { name: 'keyKinds', label: 'Lookup keys the tool accepts', kind: 'json', required: false },
      {
        name: 'costRank',
        label: 'Cost rank (the lowest runs first)',
        kind: 'json',
        required: false,
      },
      {
        name: 'auth',
        label: 'MCP authentication',
        kind: 'string',
        required: false,
        options: ['secret', 'oauth2', 'cimd', 'none'],
      },
    ],
    humanSteps: [
      {
        human_url: 'https://ocmgr.com/docs/sources/enrichment',
        what_to_say:
          'Use your own provider key. Enrichment remains off until an owner sets a monthly call cap.',
      },
    ],
    verify: {
      description:
        'Check authentication without a lookup; MCP lists tools and checks the configured tool and argument.',
    },
  },
  async verify(ctx) {
    try {
      const adapter = adapterFor(ctx.config);
      const ok = await adapter.verify(ctx.credentials.apiKey ?? '');
      return {
        ok,
        message:
          ctx.config.provider === 'mcp'
            ? ok
              ? 'MCP tool and argument verified; the monthly cap controls lookups.'
              : verificationGuidance.enrichment.tool
            : ok
              ? 'Provider key accepted; the monthly cap controls lookups.'
              : verificationGuidance.enrichment.key,
        details:
          ok && ctx.config.provider === 'mcp'
            ? {
                server: new URL(ctx.config.url).hostname,
                tool: ctx.config.tool,
                argument: ctx.config.argument,
              }
            : {},
      };
    } catch (error) {
      const kind = error instanceof EnrichmentError ? error.kind : undefined;
      return {
        ok: false,
        message: verificationFailure(
          'enrichment',
          error,
          kind === 'network'
            ? 'network'
            : kind === 'rate_limit'
              ? 'limit'
              : kind === 'invalid_response'
                ? 'response'
                : undefined,
        ),
        details: {},
      };
    }
  },
  async discover(ctx) {
    if (ctx.config.provider === 'mcp') {
      const { provider: _p, connector: _c, ...config } = ctx.config;
      return createMcp(config).discover(ctx.credentials.apiKey ?? '');
    }
    return { streams: [] };
  },
  async backfill() {
    throw new Error(
      'Use enrich <member>, or enrich --all --limit N; enrichment is never a source backfill.',
    );
  },
};
