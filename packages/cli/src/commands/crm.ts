import { ListCrmAssertionsInput, listCrmAssertions } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';
export function registerCrm(program: Command) {
  program
    .command('crm')
    .description('Read imported CRM source assertions')
    .command('list')
    .description('Imported CRM contact and company assertions')
    .option('--connection <id>')
    .option('--member <id>')
    .option('--type <contact|company>')
    .option('--external-id <id>')
    .option('--domain <domain>')
    .option('--include-data')
    .option('--unmask <emails>', 'Explicitly reveal addresses in source facts')
    .option('--limit <n>', 'Page size', '25')
    .option('--cursor <cursor>')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection?: string;
            member?: string;
            type?: string;
            externalId?: string;
            domain?: string;
            includeData?: boolean;
            unmask?: string;
            limit: string;
            cursor?: string;
          },
        ) => {
          const input = ListCrmAssertionsInput.parse({
            connectionId: opts.connection,
            memberId: opts.member,
            objectType: opts.type,
            externalId: opts.externalId,
            domain: opts.domain,
            includeData: opts.includeData,
            unmask: opts.unmask,
            limit: Number(opts.limit),
            cursor: opts.cursor,
          });
          const h = openHandles();
          try {
            out.result(
              await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
                listCrmAssertions(tx, input),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
}
