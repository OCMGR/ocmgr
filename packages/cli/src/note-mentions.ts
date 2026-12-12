import { createNoteMentions } from '@ocmgr/auth';
import { databaseUrl } from './context.js';
export function noteMentionsFor(workspaceId: string) {
  return createNoteMentions(databaseUrl(), workspaceId, {
    publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
    smtpUrl: process.env.SMTP_URL,
    from: process.env.OCMGR_MAIL_FROM,
    log: (message) => {
      process.stderr.write(`${message}\n`);
    },
  });
}
