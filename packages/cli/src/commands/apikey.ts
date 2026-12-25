/** API-key administration needs the database, not the HTTP server. */
import { publicUrlOriginProblem } from '@ocmgr/auth';
import {
  API_SCOPES,
  type ApiScope,
  createApiKey,
  isApiScope,
  listApiKeys,
  revokeApiKey,
} from '@ocmgr/db';
import { reconcileMcpSubscriptions } from '@ocmgr/events';
import { CreateApiKeyInput, RevokeApiKeyInput } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { type GlobalOptions, withOutput } from './shared.js';

function parseScopes(raw: string): ApiScope[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (parts.length === 0) {
    throw new CliError(
      'USAGE',
      '--scopes must name at least one scope',
      `One or more of: ${API_SCOPES.join(', ')}.`,
    );
  }
  const bad = parts.filter((p) => !isApiScope(p));
  if (bad.length > 0) {
    throw new CliError(
      'USAGE',
      `unknown scope${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}`,
      `Scopes are: ${API_SCOPES.join(', ')}. "admin" implies "write" implies "read".`,
    );
  }
  return [...new Set(parts as ApiScope[])];
}

export function registerApiKeys(program: Command): void {
  const apikey = program.command('apikey').description('API keys for the REST API and hosted MCP');

  apikey
    .command('create')
    .description('Issue an API key for this workspace; prints the secret once')
    .requiredOption('--name <name>', 'What this key is for: "zapier push", "ci"')
    .option('--purpose <purpose>', 'agent or integration; defaults from workspace agent privacy')
    .option(
      '--scopes <list>',
      `Comma-separated: ${API_SCOPES.join(', ')} or report by itself`,
      'read',
    )
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { name: string; scopes: string; purpose?: string }) => {
          const ws = requireWorkspace(opts.workspace);
          const { name, scopes, purpose } = CreateApiKeyInput.parse({
            purpose: opts.purpose,
            name: opts.name,
            scopes: opts.scopes === 'report' ? ['report'] : parseScopes(opts.scopes),
          });
          if (opts.dryRun === true) {
            out.result({ dryRun: true, name: opts.name, scopes, purpose, workspaceId: ws });
            return;
          }
          const h = openHandles();
          try {
            const key = await h.db.tenant(ws, (tx) =>
              createApiKey(tx, {
                name,
                scopes,
                ...(purpose === undefined ? {} : { purpose }),
                createdBy: terminalActor(),
              }),
            );
            const publicUrl = process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000';
            // The one time this string exists outside the caller's memory. It is
            // on stdout with the rest of the result rather than shouted on
            // stderr, so `--json | jq -r .token` works, which is what an agent
            // setting this up will actually do.
            out.note('This is the only time the token is shown. Store it now.');
            out.result({
              id: key.id,
              name: key.name,
              scopes: key.scopes,
              purpose: key.purpose,
              prefix: key.prefix,
              token: key.token,
              createdAt: key.createdAt.toISOString(),
              workspaceId: ws,
              ...(publicUrlOriginProblem(publicUrl) === null
                ? {
                    tryIt: `curl -H "Authorization: Bearer $OCMGR_API_KEY" ${new URL(publicUrl).origin}/v1/members`,
                  }
                : {}),
            });
          } finally {
            await h.close();
          }
        },
      ),
    );

  apikey
    .command('list')
    .description('List this workspace’s API keys (prefixes and scopes; never secrets)')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const keys = await h.db.tenant(ws, (tx) => listApiKeys(tx));
          const { apiKeyCreatorEmails } = await import('../system/auth.js');
          const emails = await apiKeyCreatorEmails(
            h.pool,
            keys.flatMap((key) => (key.createdByUserId ? [key.createdByUserId] : [])),
          );
          out.result({
            workspaceId: ws,
            keys: keys.map((k) => ({
              id: k.id,
              name: k.name,
              prefix: k.prefix,
              scopes: k.scopes,
              purpose: k.purpose,
              createdBy: k.createdByUserId
                ? { type: 'user', label: emails.get(k.createdByUserId) ?? k.createdByUserId }
                : { type: 'terminal', label: 'created at a terminal' },
              createdAt: k.createdAt.toISOString(),
              lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
              revokedAt: k.revokedAt?.toISOString() ?? null,
            })),
          });
        } finally {
          await h.close();
        }
      }),
    );

  apikey
    .command('revoke <keyId>')
    .description('Revoke an API key; the row stays, so who issued what is still on the record')
    .action(
      withOutput(async (out, opts: GlobalOptions, keyId: string) => {
        const ws = requireWorkspace(opts.workspace);
        // The tool's own input: a key id is a uuid, and anything else is the
        // caller's typo rather than a Postgres cast error (DATABASE, exit 4).
        const parsed = RevokeApiKeyInput.safeParse({ id: keyId });
        if (!parsed.success) {
          // Never echo a pasted token: revoking a leaked key by pasting the
          // key is the likely mistake, and the error would print its secret.
          const token = keyId.startsWith('ocmgr_');
          throw new CliError(
            'USAGE',
            token
              ? 'That is an API key token, not its id; revoke a key by its id.'
              : `API key id must be a uuid, got ${keyId}`,
            'List the ids with `ocmgr apikey list --json`.',
          );
        }
        // Compared with the listed ids, which Postgres prints in lowercase: a
        // valid uuid typed in uppercase is still that key, not NOT_FOUND.
        const id = parsed.data.id.toLowerCase();
        const h = openHandles();
        try {
          const result = await h.db.tenant(ws, async (tx) => {
            /*
             * The same answer `revoke_api_key` gives: an id this workspace never
             * issued is NOT_FOUND (exit 3), not `revoked: false` and exit 0 —
             * which would read as success for a typo, or for a key in another
             * workspace that is therefore still live.
             */
            const key = (await listApiKeys(tx)).find((k) => k.id === id);
            if (key === undefined) {
              throw new CliError(
                'NOT_FOUND',
                'No API key in this workspace has that ID.',
                'List the ids with `ocmgr apikey list --json`; check --workspace.',
              );
            }
            if (opts.dryRun === true)
              return {
                revoked: key.revokedAt === null,
                alreadyRevoked: key.revokedAt !== null,
                dryRun: true,
              };
            const result = await revokeApiKey(tx, id, new Date(), terminalActor());
            return { ...result, alreadyRevoked: !result.revoked };
          });
          try {
            const client = opts.dryRun ? null : eventsClientFromEnv();
            if (client?.deleteMcpDestination)
              await reconcileMcpSubscriptions((fn) => h.db.tenant(ws, fn), ws, client);
          } catch {
            console.warn(
              'MCP subscription cleanup failed after key revocation; the sweep will retry',
            );
          }
          // Revoking twice is a no-op rather than an error: a retried call from
          // an agent that lost its answer must not look like a failure.
          out.result({ id, ...result, workspaceId: ws });
        } finally {
          await h.close();
        }
      }),
    );
}
