import { createMailer } from '@ocmgr/auth';
import { feedbackNotifyOption } from '@ocmgr/mcp';

/**
 * `submit_feedback`'s email to OCMGR, at a terminal or a stdio
 * MCP server: `OCMGR_FEEDBACK_EMAIL` over `SMTP_URL`. With no address it
 * opens nothing and the feedback is stored only.
 */
export function feedbackNotifyFromEnv(
  log: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
) {
  const to = env.OCMGR_FEEDBACK_EMAIL?.trim();
  if (!to) return { option: {}, close: async () => {} };
  const publicUrl = env.OCMGR_PUBLIC_URL || 'http://localhost:3000';
  const mailer = createMailer({
    publicUrl,
    smtpUrl: env.SMTP_URL,
    from: env.OCMGR_MAIL_FROM,
    log,
  });
  return {
    option: feedbackNotifyOption(mailer, { to, publicUrl }),
    close: () => mailer.close(),
  };
}
