import { readFile } from 'node:fs/promises';
import { ListFeedbackInput, SubmitFeedbackInput, submitFeedback } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { feedbackNotifyFromEnv } from '../feedback-mailer.js';
import { collectOption } from '../option-parsers.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

type SendOptions = GlobalOptions & {
  type?: string;
  impact?: string;
  task?: string;
  expected?: string;
  actual?: string;
  tool: string[];
  agentName?: string;
  agentModel?: string;
  inputJson?: string;
};

async function readJson(path: string): Promise<Record<string, unknown>> {
  const text =
    path === '-'
      ? await new Promise<string>((resolve, reject) => {
          let data = '';
          process.stdin.setEncoding('utf8');
          process.stdin.on('data', (chunk) => {
            data += chunk;
          });
          process.stdin.on('end', () => resolve(data));
          process.stdin.on('error', reject);
        })
      : await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError('USAGE', '--input-json must be a JSON object.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new CliError('USAGE', '--input-json must be a JSON object.');
  return parsed as Record<string, unknown>;
}

export function registerFeedback(program: Command) {
  const feedback = program
    .command('feedback')
    .description('Send feedback about Datum to OCMGR, the team that builds it');
  feedback
    .command('send')
    .description(
      'Report a bug, friction, a missing capability or unclear docs. Prints a submission id',
    )
    .argument('[message]', 'What happened (or give message in --input-json)')
    .option('--type <type>', 'bug, friction, feature_request, docs or other')
    .option('--impact <impact>', 'blocked, worked_around, minor or none')
    .option('--task <text>', 'What you were trying to do')
    .option('--expected <text>', 'What you expected to happen')
    .option('--actual <text>', 'What happened instead, and any workaround')
    .option('--tool <name>', 'A tool, route or command involved (repeatable)', collectOption, [])
    .option('--agent-name <name>', 'The agent client, such as claude-code')
    .option('--agent-model <model>', 'The agent model')
    .option('--input-json <path>', 'Read the fields from a JSON file, or - for stdin; flags win')
    .action(
      withOutput(async (out, opts: SendOptions, message?: string) => {
        const base = opts.inputJson === undefined ? {} : await readJson(opts.inputJson);
        const baseAgent =
          base.agent && typeof base.agent === 'object'
            ? (base.agent as Record<string, unknown>)
            : {};
        const agent = {
          ...baseAgent,
          ...(opts.agentName === undefined ? {} : { name: opts.agentName }),
          ...(opts.agentModel === undefined ? {} : { model: opts.agentModel }),
        };
        const parsed = SubmitFeedbackInput.safeParse({
          ...base,
          ...(message === undefined ? {} : { message }),
          ...(opts.type === undefined ? {} : { type: opts.type }),
          ...(opts.impact === undefined ? {} : { impact: opts.impact }),
          ...(opts.task === undefined ? {} : { task: opts.task }),
          ...(opts.expected === undefined ? {} : { expected: opts.expected }),
          ...(opts.actual === undefined ? {} : { actual: opts.actual }),
          ...(opts.tool.length === 0 ? {} : { tools: opts.tool }),
          ...(Object.keys(agent).length === 0 ? {} : { agent }),
        });
        if (!parsed.success)
          throw new CliError(
            'USAGE',
            `Feedback needs a message, --type and --impact: ${parsed.error.issues
              .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
              .join('; ')}`,
          );
        if (opts.dryRun) {
          const preview = openHandles();
          try {
            await preview.db.tenant(requireWorkspace(opts.workspace), async (tx) => {
              await submitFeedback(tx, parsed.data, { actor: terminalActor(), surface: 'cli' });
              throw new DryRunRollback(undefined);
            });
          } catch (error) {
            if (!isDryRunRollback(error)) throw error;
          } finally {
            await preview.close();
          }
          out.result({ dryRun: true, wouldSend: parsed.data });
          return;
        }
        const notify = feedbackNotifyFromEnv((m) => out.note(m));
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.submit_feedback.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                actor: terminalActor(),
                surface: 'cli',
                ...notify.option,
              }),
              parsed.data,
            ),
          );
        } finally {
          await h.close();
          await notify.close();
        }
      }),
    );
  feedback
    .command('list')
    .description('Feedback sent from this workspace, newest first')
    .option('--limit <n>', 'Rows per page (1-200)')
    .option('--cursor <cursor>', 'The nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: GlobalOptions & { limit?: string; cursor?: string }) => {
        const input = ListFeedbackInput.parse({
          ...(opts.limit === undefined ? {} : { limit: Number(opts.limit) }),
          ...(opts.cursor === undefined ? {} : { cursor: opts.cursor }),
        });
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.list_feedback.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                actor: terminalActor(),
                surface: 'cli',
              }),
              input,
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
