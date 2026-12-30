import { directContext, TOOL_DEFINITIONS, type ToolDefinition } from '@ocmgr/mcp';
import type { Command } from 'commander';
import type { z } from 'zod';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { DryRunRollback, type GlobalOptions, withOutput } from './shared.js';

function register<I extends z.ZodObject, O extends z.ZodType>(
  root: Command,
  name: string,
  title: string,
  tool: ToolDefinition<I, O>,
  idFlag = '--id <uuid>',
) {
  const command = root
    .command(name)
    .description(title)
    .option('--input <json>', 'JSON object matching the REST or MCP input');
  // Only the shorthands this input takes; the others would be refused after being advertised.
  const fields = tool.input.shape;
  if ('expected' in fields)
    command.option('--expected <json>', 'Require these fields to still match before saving');
  if ('id' in fields) command.option(idFlag, 'Record identifier');
  if ('limit' in fields) command.option('--limit <n>', 'Page size');
  if ('cursor' in fields) command.option('--cursor <cursor>', 'Next page');
  command.action(
    withOutput(
      async (
        out,
        opts: GlobalOptions & { input?: string; limit?: string; cursor?: string; id?: string },
      ) => {
        let body: unknown = {};
        try {
          body = JSON.parse(opts.input ?? '{}');
        } catch {
          throw new CliError('USAGE', 'Provide a JSON object with --input.');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new CliError('USAGE', 'Provide a JSON object with --input.');
        // An explicit flag overrides --input even when a shell variable
        // expands to an empty string. Never fall back to another record.
        // A paging loop starts with an empty cursor, which is the first page.
        const input = {
          ...body,
          ...(opts.expectedFields ? { expected: opts.expectedFields } : {}),
          ...(opts.limit === undefined ? {} : { limit: Number(opts.limit) }),
          ...(Object.hasOwn(opts, 'cursor') ? { cursor: opts.cursor } : {}),
          ...(opts.id === undefined ? {} : { id: opts.id }),
        };
        // Subscription IDs and some cursors accept opaque strings.
        if (typeof input.id === 'string' && !input.id.trim())
          throw new CliError('USAGE', 'Provide a non-empty record ID in --id or --input.');
        const q = tool.input.parse(input);
        if (opts.dryRun && tool.write && !('expected' in q && q.expected)) {
          out.result({ dryRun: true, action: tool.name });
          return;
        }
        const h = openHandles();
        try {
          const ctx = directContext({
            db: h.db,
            workspaceId: requireWorkspace(opts.workspace),
            actor: terminalActor(),
            adminEnabled: true,
            eventsClient: () => eventsClientFromEnv(),
            writeEnabled: true,
            surface: 'cli',
          });
          if (opts.dryRun && tool.write) {
            const run = ctx.run;
            ctx.run = (operation) =>
              run(async (tx) => {
                throw new DryRunRollback(await operation(tx));
              });
            try {
              await tool.handler(ctx, q);
            } catch (error) {
              if (!(error instanceof DryRunRollback)) throw error;
            }
            out.result({ dryRun: true, action: tool.name });
          } else out.result(await tool.handler(ctx, q));
        } finally {
          await h.close();
        }
      },
    ),
  );
}
export function gatewayCommands(root: Command) {
  register(
    root,
    'actions',
    'Discover protected actions and suggested inputs',
    TOOL_DEFINITIONS.list_gateway_actions,
  );
  register(
    root,
    'request',
    'Request a protected field mapping for owner review',
    TOOL_DEFINITIONS.propose_gateway_policy,
  );
  register(
    root,
    'request-status',
    'Check a protected connection request',
    TOOL_DEFINITIONS.get_gateway_request,
  );
  register(
    root,
    'decision',
    'Record a protected connection decision in an owner session',
    TOOL_DEFINITIONS.decide_gateway_request,
  );
}
export function eventsCommands(root: Command) {
  const run = root.command('run').description('Report workflow execution and read progress');
  register(
    root,
    'reporting',
    'Configure opt-in progress reporting for an event subscription',
    TOOL_DEFINITIONS.configure_workflow_reporting,
    '--id <subscriptionId>',
  );
  register(
    run,
    'start',
    'Start a workflow using the complete received event identifier',
    TOOL_DEFINITIONS.start_workflow_run,
  );
  register(
    run,
    'report',
    'Report an ordered batch of workflow outcomes',
    TOOL_DEFINITIONS.report_workflow_progress,
  );
  register(
    run,
    'link',
    'Allow or stop links to the address an agent reported',
    TOOL_DEFINITIONS.decide_run_link,
  );
  register(
    run,
    'addresses',
    'List the agent addresses an owner allowed or declined for run links',
    TOOL_DEFINITIONS.list_run_link_addresses,
  );
  register(
    run,
    'address',
    'Withdraw or restore run links to an agent address',
    TOOL_DEFINITIONS.update_run_link_address,
  );
  register(
    run,
    'show',
    'Inspect observed and reported workflow steps',
    TOOL_DEFINITIONS.get_workflow_run,
  );
}
export function actionsCommands(root: Command) {
  register(
    root,
    'timeline',
    'Read contributions and actions in chronological order',
    TOOL_DEFINITIONS.list_member_timeline,
  );
  register(
    root,
    'list',
    'List reported outreach and decisions separately from contributions',
    TOOL_DEFINITIONS.list_community_actions,
  );
  register(
    root,
    'show',
    'Inspect action evidence and outcome',
    TOOL_DEFINITIONS.get_community_action,
  );
  register(
    root,
    'report',
    'Report a community action without asserting verified contact',
    TOOL_DEFINITIONS.report_community_action,
  );
}
export function attentionCommands(root: Command) {
  register(root, 'list', 'List visible issues and requests', TOOL_DEFINITIONS.list_attention_items);
  register(
    root,
    'summary',
    'Count active work and surface assigned items',
    TOOL_DEFINITIONS.get_attention_summary,
  );
  register(
    root,
    'show',
    'Inspect an issue or request and related operations',
    TOOL_DEFINITIONS.get_attention_item,
  );
  register(
    root,
    'triage',
    'Claim, discuss or resolve an issue as a teammate',
    TOOL_DEFINITIONS.triage_issue,
  );
  register(
    root,
    'preferences',
    'Read private or workspace notification preferences',
    TOOL_DEFINITIONS.get_attention_preferences,
  );
  register(
    root,
    'notify',
    'Save private or workspace notifications',
    TOOL_DEFINITIONS.set_attention_preferences,
  );
}
export function registerOperations(program: Command) {
  const outcomes = program.command('outcomes').description('Measure community outcomes');
  const webhooks = program
    .command('webhooks')
    .description('Manage scoped analytics and issue webhooks');
  register(
    outcomes,
    'list',
    'List outcome plans and available tracking options',
    TOOL_DEFINITIONS.list_outcomes,
  );
  register(
    outcomes,
    'preview',
    'Estimate matches without enrolling members or sending messages',
    TOOL_DEFINITIONS.preview_outcome,
  );
  register(
    outcomes,
    'save',
    'Save an outcome plan for future matches',
    TOOL_DEFINITIONS.save_outcome,
  );
  register(
    outcomes,
    'report',
    'Review outcome evidence, pending cases and prior results',
    TOOL_DEFINITIONS.get_outcome_report,
  );
  register(
    webhooks,
    'list',
    'Discover webhook topics, subscriptions and delivery status',
    TOOL_DEFINITIONS.list_signal_webhooks,
  );
  register(
    webhooks,
    'create',
    'Create a disabled webhook and return its signing secret once',
    TOOL_DEFINITIONS.create_signal_webhook,
  );
  register(
    webhooks,
    'manage',
    'Test, enable or disable a webhook, or retry a failed delivery by its delivery ID',
    TOOL_DEFINITIONS.manage_signal_webhook,
  );

  const automations = program.command('automations').description('Inspect automation runs');
  register(
    automations,
    'callback',
    'Pair and report a Datum-triggered automation',
    TOOL_DEFINITIONS.automation_callback,
  );
  register(
    automations,
    'list',
    'List automation runs and pending reports',
    TOOL_DEFINITIONS.list_automations,
  );
  actionsCommands(
    program.command('actions').description('Review community outreach and decisions'),
  );
  attentionCommands(program.command('attention').description('Manage issues and requests'));
}
