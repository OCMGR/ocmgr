import { schema } from '@ocmgr/db';
import { RequestRefusedError } from '@ocmgr/engine';
import { ToolAccessError, type ToolContext } from '../context.js';
import {
  DbStatementsInput,
  DbStatementsOutput,
  ResetDbStatementsInput,
  ResetDbStatementsOutput,
} from '../db-statements.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, requireOpsAdmin, WRITE } from './shared.js';

function access(ctx: ToolContext, name: string) {
  requireOpsAdmin(ctx, name);
  if (ctx.instanceOperator !== true)
    throw new ToolAccessError(
      'FORBIDDEN',
      `${name} is available only to the instance operator through the terminal CLI; workspace roles never grant access to shared database query statistics.`,
    );
  if (!ctx.dbStatements)
    throw new RequestRefusedError('CONFIG', 'Instance query statistics access is not configured.');
  return ctx.dbStatements;
}
export const get_db_statements = defineTool({
  name: 'get_db_statements',
  title: 'Read database query statistics',
  description:
    'Available only through the instance-operator CLI; served REST and MCP refuse workspace principals, including admins. Instance-scoped pg_stat_statements report for the current database, ranked by total time, mean time or calls. The tool also requires admin scope, which stdio does not hold. Stored normalised SQL can contain inlined literals, so agent channels refuse this tool in masked and pseudonymous modes. No bound parameters are read. statsSince and dealloc are cluster-wide extension metadata.',
  input: DbStatementsInput,
  output: DbStatementsOutput,
  privacy: TOOL_PRIVACY.get_db_statements,
  annotations: READ('Read database query statistics'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr db statements',
  route: 'GET /v1/ops/statements',
  handler: async (ctx, input) => access(ctx, 'get_db_statements').get(input),
});
export const reset_db_statements = defineTool({
  name: 'reset_db_statements',
  title: 'Reset database query statistics',
  description:
    'Available only through the instance-operator CLI; served REST and MCP refuse workspace principals, including admins. Clear query statistics for the current database only; no community data is changed. Requires admin scope and confirm: true. Record the diagnostic report first. Audited in the initiating workspace. Separate from the read tool; stdio has no admin scope.',
  input: ResetDbStatementsInput,
  output: ResetDbStatementsOutput,
  privacy: TOOL_PRIVACY.reset_db_statements,
  annotations: WRITE('Reset database query statistics', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr db statements reset',
  route: 'POST /v1/ops/statements/reset',
  handler: async (ctx, input) => {
    const service = access(ctx, 'reset_db_statements');
    ResetDbStatementsInput.parse(input);
    // As with SSO administration, attribute the operation to the caller's workspace.
    // Statistics reset is not transactional: persist intent before calling Postgres.
    const audit = (action: string, after?: Record<string, unknown>) =>
      ctx.run((tx) =>
        tx.insert(schema.auditEvents).values({
          actorType: ctx.actor.type,
          actorId: ctx.actor.id ?? null,
          action,
          subjects: { workspaceId: ctx.workspaceId },
          ...(after ? { after } : {}),
        }),
      );
    await audit('db.statements.reset_requested');
    const result = await service.reset();
    await audit('db.statements.reset', result);
    return result;
  },
});
