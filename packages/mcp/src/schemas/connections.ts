import { ConnectionAuthScopes, ConnectionHealth, expectedFields } from '@ocmgr/core';

import { CredentialPatch, ProviderId } from '@ocmgr/engine';

import { z } from 'zod';

const UpdateConnectionInputFields = z.strictObject({
  status: z
    .enum(['active', 'paused'])
    .optional()
    .describe('Pause or resume ingestion without removing history or credentials.'),
  credentials: CredentialPatch.optional().describe(
    'Named credential values to merge into the encrypted vault record; null removes one stored input, leaving other inputs intact. Values are never returned.',
  ),
  id: z
    .uuid()
    .describe('The connection to change, as `connection list` and `connection verify` report it.'),
  config: z
    .record(z.string(), z.unknown())
    .default({})
    .describe(
      'The settings to change, as an object. For CSV uploads set browserUpload:true and columns to the reviewed propose_csv_mapping columns array. Merged into the stored config by default, so send only the keys you are changing — {"teamId": "T0123"} sets the workspace id and leaves the channel list alone. A null value removes a key. Never put a token or any other credential in here: pass them in credentials for encrypted vault storage. A config carrying one is refused rather than quietly dropped.',
    ),
  replace: z
    .boolean()
    .optional()
    .describe(
      'Store this config instead of merging it, dropping every key you did not send. Use it to reset a connection to a known state; the default merge is what "change one setting" means.',
    ),
  expectedConfig: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Apply the update only if the stored config still equals this complete config from get_connection. On conflict, read it again before retrying.',
    ),
});
export const UpdateConnectionInput = UpdateConnectionInputFields.extend({
  expected: expectedFields(
    {
      status: z.string(),
      config: UpdateConnectionInputFields.shape.config
        .removeDefault()
        .refine((v) => Object.keys(v).length > 0),
    },
    'status',
    'config',
  ),
});

export const UpdateConnectionOutput = z.object({
  changedCredentials: z
    .array(z.string())
    .optional()
    .describe('Credential names added, replaced or removed; never their values.'),
  status: z.string().describe('Connection status after the update.'),
  credentials: z
    .array(z.string())
    .optional()
    .describe('Stored credential names when credentials changed; no values.'),
  id: z.string().describe('The connection id.'),
  kind: z.string().describe('The source kind: github, slack, csv, ….'),
  connector: z
    .string()
    .describe('Which connector reads it — `slack` and `slack-export` are both `slack` sources.'),
  name: z.string().describe('The connection’s display name.'),
  config: z
    .record(z.string(), z.unknown())
    .describe(
      'The stored config now, after the connector’s own schema parsed it — so it shows the defaults the connector filled in as well as what you sent.',
    ),
  previousConfig: z
    .record(z.string(), z.unknown())
    .describe('What it was before, so a caller can say what it changed, or put it back.'),
  changed: z
    .array(z.string())
    .describe(
      'The config keys that actually differ. See changedCredentials for credential changes and status for pause/resume.',
    ),
});

export const ListConnectionsInput = z.strictObject({});

export const ConnectionView = ConnectionHealth.extend({
  issues: z.array(z.object({ id: z.uuid(), reason: z.string(), assigned: z.boolean() })).optional(),
  provider: ProviderId.optional().describe(
    'Read-only provider for enrichment credential connections only.',
  ),
  providerName: z
    .string()
    .optional()
    .describe('Catalogue mapping title for MCP enrichment connections; absent otherwise.'),
  internal: z
    .boolean()
    .describe(
      'Internal fragment provenance connection; retained in API and CLI reads, hidden from the Sources table.',
    ),
  authKind: z
    .enum(['secret', 'oauth2'])
    .optional()
    .describe('Whether the source supports browser OAuth authorization.'),
  id: z.string().describe('The connection id; pass it to update_connection.'),
  kind: z.string().describe('Connector kind (e.g. commonroom, slack-export, piece:hubspot).'),
  source: z.string().optional().describe('Identity source (e.g. csv, slack, generic).'),
  connector: z
    .string()
    .optional()
    .describe('Connector kind; slack and teams can post messages. slack-export imports ZIPs.'),
  name: z.string().describe('The connection’s display name.'),
  status: z.string().describe('`active`, `paused` or `error`.'),
  hasCredentials: z
    .boolean()
    .describe('Whether a credential is stored. The credential itself is never returned.'),
  lastEventAt: z.iso
    .datetime()
    .optional()
    .describe('The newest activity this connection has ever carried.'),
  lastSuccessAt: z.iso.datetime().optional().describe('The last run that finished without error.'),
  createdAt: z.iso.datetime().describe('When the connection was created.'),
  identityCount: z
    .int()
    .describe(
      'Accounts this connection has produced; enrichment credentials summarize their matching provider provenance connection.',
    ),
});

export const ListConnectionsOutput = z.object({
  connections: z.array(ConnectionView).describe('Every connection in the workspace.'),
});

import { Credentials } from '@ocmgr/engine';
export const CreateConnectionInput = z.strictObject({
  kind: z.string().min(1).describe('Registered connector name.'),
  name: z.string().min(1).optional().describe('Connection display name.'),
  config: z
    .record(z.string(), z.unknown())
    .default({})
    .describe(
      'Non-secret connector configuration. For CSV uploads use {browserUpload:true, columns:[{file,mapping,stream,assignments:[{header,field,how,score}]}]}; propose_csv_mapping returns the editable plan. describe_connector supplies the inputs and config schema.',
    ),
  credentials: Credentials.optional().describe(
    'Credential values to encrypt in the workspace vault; never returned.',
  ),
});
export const CreateConnectionOutput = z.object({
  id: z.string(),
  kind: z.string(),
  source: z.string(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  credentials: z.array(z.string()),
  workspaceId: z.string(),
});
export const ConnectConnectionInput = z.strictObject({
  id: z.uuid().describe('The connection to authorize in a browser.'),
  scopes: ConnectionAuthScopes.optional().describe(
    'Use sinks to request write scopes before creating a sink.',
  ),
});
export const ConnectConnectionOutput = z.object({
  human_url: z.string().url().describe('The owner opens this in their signed-in browser.'),
  what_to_say: z.string().describe('Instructions for the human approval step.'),
});
export const GetConnectionInput = z.strictObject({
  id: z.uuid().describe('The connection whose settings and authentication summary to read.'),
});
export const GetConnectionOutput = z.object({
  createdAt: z.iso.datetime(),
  lastVerify: z
    .object({
      checkedAt: z.iso.datetime(),
      ok: z.boolean(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()),
    })
    .nullable(),
  health: ConnectionHealth.shape.health,
  inbound: z.object({
    last24h: z.number(),
    failed: z.number(),
    lastReceivedAt: z.string().nullable(),
    lastProcessedAt: z.string().nullable(),
  }),
  id: z.string(),
  kind: z.string(),
  source: z.string().optional(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  status: z.string(),
  credentials: z.array(z.string()).describe('Names only; no credential values.'),
  warnings: z
    .array(z.string())
    .describe(
      'Problems the stored state shows without running verify, such as a webhook secret too short for the gateway to accept. Read from lengths, never values.',
    ),
  auth: z.union([
    z.object({ kind: z.literal('secret') }),
    z.object({
      kind: z.literal('oauth2'),
      scope: z.string(),
      expiresAt: z.string().nullable(),
      status: z.string(),
    }),
  ]),
});
export const RotateWorkspaceKeyInput = z.strictObject({
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Check every encrypted value and return its count and current master key ID without writing.',
    ),
});
export const RotateWorkspaceKeyOutput = z.object({
  dryRun: z.boolean().optional(),
  current: z.string().nullable().optional(),
  workspaceId: z.string(),
  active: z.string(),
  values: z.number().int(),
});
