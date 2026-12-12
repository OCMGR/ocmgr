import { createAuthPool } from './config.js';
import { createMailer, type MailerOptions } from './mailer.js';

/** Auth tables decide ownership; the restricted auth pool never reads the graph. */
export function createUsageNotifier(databaseUrl: string, options: MailerOptions) {
  const pool = createAuthPool(databaseUrl);
  const mailer = createMailer(options);
  return {
    async notify(input: {
      workspaceId: string;
      month: string;
      threshold: string;
      overage: number;
      cap: number;
    }) {
      const owners = await pool.query<{ email: string }>(
        `select distinct u.email from auth_member m join auth_user u on u.id=m.user_id where m.organization_id=$1 and m.role='owner'`,
        [input.workspaceId],
      );
      if (!owners.rows.length)
        options.log?.('ocmgr usage alert: no workspace owners', {
          workspace_id: input.workspaceId,
          month: input.month,
          threshold: input.threshold,
        });
      for (const owner of owners.rows)
        await mailer.sendUsageAlert({ ...input, email: owner.email });
    },
    async close() {
      await mailer.close();
      await pool.end();
    },
  };
}
