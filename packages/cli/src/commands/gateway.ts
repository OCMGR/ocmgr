import type { TenantTx } from '@ocmgr/db';
import {
  connectGatewayServer,
  createGatewayServer,
  deleteGatewayServer,
  GatewayCreateInput,
  GatewayIdInput,
  GatewayPageInput,
  GatewayPreviewInput,
  GatewayUpdateInput,
  getGatewayServer,
  listGatewayServers,
  listResolutions,
  parseGatewayPolicy,
  previewResolution,
  ResolutionPageInput,
  setGatewayPolicy,
  updateGatewayServer,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { gatewayCommands } from './operations.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

type Options = GlobalOptions & {
  kind?: string;
  connection?: string;
  mapping?: string;
  slug?: string;
  displayName?: string;
  url?: string;
  authMode?: string;
  credentials?: string;
  policy?: string;
  tool?: string;
  arguments?: string;
  draft?: string;
  limit?: string;
  cursor?: string;
  server?: string;
  member?: string;
  since?: string;
};
// JSON parser errors can quote secrets, so never relay the native error.
function json(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError('USAGE', 'Expected valid JSON.');
  }
}
const only = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
async function run<T extends object>(
  opts: Options,
  write: boolean,
  fn: (tx: TenantTx) => Promise<T>,
) {
  const ws = requireWorkspace(opts.workspace);
  const h = openHandles();
  try {
    try {
      return await h.db.tenant(ws, async (tx) => {
        const result = await fn(tx);
        if (write && opts.dryRun) throw new DryRunRollback(result);
        return result;
      });
    } catch (error) {
      if (!isDryRunRollback<T>(error)) throw error;
      return { ...error.result, dryRun: true };
    }
  } finally {
    await h.close();
  }
}
const publicUrl = () => process.env.OCMGR_PUBLIC_URL;
const page = (opts: Options) =>
  only({ limit: opts.limit === undefined ? undefined : Number(opts.limit), cursor: opts.cursor });
function configuration(opts: Options) {
  return only({
    kind: opts.kind,
    connection_id: opts.connection,
    mapping: opts.mapping,
    slug: opts.slug,
    display_name: opts.displayName,
    url: opts.url,
    auth_mode: opts.authMode,
    credentials: json(opts.credentials),
    policy: opts.policy === undefined ? undefined : parseGatewayPolicy(json(opts.policy)),
  });
}
export function registerGateway(program: Command) {
  const gateway = program
    .command('gateway')
    .description('Configure MCP gateway servers and preview reference resolution (ADR 0047)');
  gatewayCommands(gateway);
  for (const action of ['create', 'update'] as const) {
    const command = gateway
      .command(action === 'create' ? 'create' : 'update <id>')
      .description(
        action === 'create'
          ? 'Register a gateway; no fields resolve until policy allows them'
          : 'Update configuration; replacing credentials, URL or auth mode clears authorization',
      )
      .option('--kind <kind>', 'mcp (default) or piece')
      .option('--connection <id>', 'Vaulted piece connection UUID')
      .option('--mapping <name>', 'Reviewed action mapping name')
      .option('--slug <slug>', 'Lowercase URL segment, 1–40 letters, digits or hyphens')
      .option('--display-name <name>', 'Name shown to workspace admins')
      .option('--url <url>', 'Upstream HTTPS MCP URL')
      .option('--auth-mode <mode>', 'none, oauth2 or cimd')
      .option('--credentials <json>', 'Write-only OAuth clientId and optional clientSecret JSON')
      .option('--policy <json>', 'Complete gateway policy JSON');
    if (action === 'update')
      command.option('--expected <json>', 'Require these fields to still match before saving');
    command.action(
      withOutput(async (out, opts: Options, id?: string) => {
        const input = configuration(opts);
        if (action === 'create') {
          const parsed = GatewayCreateInput.parse(input);
          out.result(
            await run(opts, true, (tx) =>
              createGatewayServer(tx, parsed, terminalActor(opts.actor), publicUrl()),
            ),
          );
        } else {
          const parsed = GatewayUpdateInput.parse({ ...input, id, expected: opts.expectedFields });
          out.result(
            await run(opts, true, (tx) =>
              updateGatewayServer(tx, parsed, terminalActor(opts.actor), publicUrl()),
            ),
          );
        }
      }),
    );
  }
  gateway
    .command('delete <id>')
    .description('Soft-delete a gateway and clear credentials; retain config and audit')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        GatewayIdInput.parse({ id });
        out.result(
          await run(opts, true, (tx) => deleteGatewayServer(tx, id, terminalActor(opts.actor))),
        );
      }),
    );
  gateway
    .command('connect <id>')
    .description('Get the authorization URL to open in a signed-in admin browser')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        GatewayIdInput.parse({ id });
        out.result(await run(opts, true, (tx) => connectGatewayServer(tx, id, publicUrl())));
      }),
    );
  gateway
    .command('show <id>')
    .description('Show gateway policy and status, without credentials')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        GatewayIdInput.parse({ id });
        out.result(await run(opts, false, (tx) => getGatewayServer(tx, id, publicUrl())));
      }),
    );
  gateway
    .command('list')
    .description('List configured gateways, without credentials')
    .option('--limit <n>', 'Page size, at most 200')
    .option('--cursor <uuid>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options) => {
        const input = GatewayPageInput.parse(page(opts));
        out.result(await run(opts, false, (tx) => listGatewayServers(tx, input, publicUrl())));
      }),
    );
  gateway
    .command('policy <id>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Replace the complete policy; audit before/after field lists')
    .requiredOption('--policy <json>', 'Policy with fields, approved tools and member limits')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        GatewayIdInput.parse({ id });
        const policy = parseGatewayPolicy(json(opts.policy));
        out.result(
          await run(opts, true, (tx) =>
            setGatewayPolicy(
              tx,
              id,
              policy,
              terminalActor(opts.actor),
              publicUrl(),
              opts.expectedFields,
            ),
          ),
        );
      }),
    );
  gateway
    .command('preview <id>')
    .option('--draft <json>', 'Preview proposed protected rules without applying them')
    .description('Check reference policy and availability without values, upstream calls or audit')
    .requiredOption('--tool <name>', 'Upstream tool name')
    .requiredOption(
      '--arguments <json>',
      'Arguments containing datum references (embedded requires policy embed)',
    )
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        const input = GatewayPreviewInput.parse({
          server: id,
          tool: opts.tool,
          arguments: json(opts.arguments),
          ...(opts.draft ? { draft: json(opts.draft) } : {}),
        });
        out.result(await run(opts, false, (tx) => previewResolution(tx, input)));
      }),
    );
  gateway
    .command('resolutions')
    .description('Read resolution audit: members, fields, server, tool and actor; never values')
    .option('--server <id>', 'Gateway server UUID')
    .option('--member <id>', 'Member UUID')
    .option('--since <instant>', 'Only resolutions at or after this date or timestamp')
    .option('--limit <n>', 'Page size, at most 200')
    .option('--cursor <uuid>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options) => {
        const input = ResolutionPageInput.parse(
          only({
            ...page(opts),
            server: opts.server,
            member: opts.member,
            since: isoDate(opts.since, '--since'),
          }),
        );
        out.result(await run(opts, false, (tx) => listResolutions(tx, input)));
      }),
    );
}
