/**
 * Getting a magic link to a person.
 *
 * A magic link is the whole credential: whoever holds it is signed in. So the
 * one thing this file may never do is lose one quietly. There are three ways
 * out, in order:
 *
 * 1. an `onLink` hook, which is how `ocmgr admin user create` prints a
 *    link at a terminal and how the e2e suite reads one;
 * 2. SMTP, when `SMTP_URL` is set;
 * 3. the server log, under a banner nobody could mistake for ordinary output.
 *
 * Three is not a fallback for two's *absence* only — it is also what happens
 * when a send **fails**. Logging a live credential is a real cost and it is the
 * lesser one: the alternative is an instance whose operator cannot get in,
 * whose mail server is misconfigured, and whose logs say so without saying what
 * to do about it. The banner says the link is a credential.
 *
 * Invitations are the exception. Their link is not a credential on its own
 * (accepting needs a session for the invited address), and there is somebody
 * better placed than the log to receive it: the owner who sent it. So an
 * invitation that was not emailed is returned to them, and the log records
 * only that it was not sent.
 */
import { createTransport, type Transporter } from 'nodemailer';

export interface MagicLink {
  email: string;
  url: string;
}

export type LogFn = (message: string, fields?: Record<string, unknown>) => void;

export interface MailerOptions {
  /** `smtp://user:pass@host:587` or `smtps://…`. Without it, links are logged. */
  smtpUrl?: string | undefined;
  /** Envelope sender. Defaults to `ocmgr@<public url host>`. */
  from?: string | undefined;
  /** The instance's own address, for the sender default and the mail body. */
  publicUrl: string;
  log?: LogFn | undefined;
  /**
   * Called with every link before anything else happens, and its presence does
   * not suppress sending — an operator watching a terminal and a person waiting
   * for an email are not exclusive.
   */
  onLink?: ((link: MagicLink) => void) | undefined;
  onSsoLink?: ((link: MagicLink) => void) | undefined;
}

/** The string to grep for. Tests and docs both key off it, so it does not move. */
export const MAGIC_LINK_MARKER = 'ocmgr sign-in link';

export interface Mailer {
  sendNoteMention(input: { email: string; url: string; noteId: string }): Promise<void>;
  /**
   * Feedback an agent sent about Datum, to OCMGR
   * (`OCMGR_FEEDBACK_EMAIL`). The row is already stored, so a failed send is
   * logged without the message and reported as `emailed: false`. `replyTo`
   * is the signed-in sender's address, so a reply reaches them.
   */
  sendAgentFeedback(input: {
    to: string;
    subject: string;
    text: string;
    submissionId: string;
    replyTo?: string | undefined;
  }): Promise<{ emailed: boolean }>;
  sendUsageAlert(input: {
    email: string;
    workspaceId: string;
    month: string;
    threshold: string;
    overage: number;
    cap: number;
    /** False: the plan's included allowance is not known, so quote no overage. */
  }): Promise<void>;
  sendMagicLink(link: MagicLink): Promise<void>;
  sendSsoLink(link: MagicLink & { domain: string; label: string }): Promise<void>;
  /**
   * Resolves `emailed: false` when no mail went out (no SMTP, or the send
   * failed). The link is then **not** logged: the caller hands it to the owner
   * who sent the invitation, in that one response, and nowhere else.
   */
  sendInvitation(invite: {
    email: string;
    url: string;
    workspaceName: string;
    invitedBy: string;
  }): Promise<{ emailed: boolean }>;
  /** True when a real SMTP transport is configured. `doctor` reports it. */
  readonly smtp: boolean;
  close(): Promise<void>;
}

function defaultFrom(publicUrl: string): string {
  try {
    return `ocmgr@${new URL(publicUrl).hostname}`;
  } catch {
    return 'ocmgr@localhost';
  }
}

/**
 * The banner. Wide, quoted and explicit, because the reader is somebody who
 * ran `docker compose logs` looking for a way in and needs to find it in a
 * screenful of request lines.
 */
function banner(lines: string[]): string {
  const rule = '─'.repeat(72);
  return ['', rule, ...lines, rule, ''].join('\n');
}

export function createMailer(options: MailerOptions): Mailer {
  const log = options.log ?? ((message: string) => console.log(`[ocmgr] ${message}`));
  const from = options.from ?? defaultFrom(options.publicUrl);
  let transport: Transporter | null = null;
  if (options.smtpUrl !== undefined && options.smtpUrl !== '') {
    transport = createTransport(options.smtpUrl);
  }

  const printLink = (link: MagicLink, why: string): void => {
    log(
      banner([
        `  ${MAGIC_LINK_MARKER} for ${link.email}`,
        '',
        `  ${link.url}`,
        '',
        `  ${why}`,
        '  Anyone holding this link is signed in as that address. It expires.',
      ]),
      { email: link.email },
    );
  };

  const send = async (
    to: string,
    subject: string,
    text: string,
    onFailure: () => void,
    replyTo?: string,
    html?: string,
  ): Promise<void> => {
    if (transport === null) {
      onFailure();
      return;
    }
    try {
      await transport.sendMail({ from, to, subject, text, html, ...(replyTo ? { replyTo } : {}) });
    } catch (err) {
      // An SMTP rejection can quote the message it refused, including an invitation link.
      const status = (err as { responseCode?: unknown } | null)?.responseCode;
      const reason =
        typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
          ? ` (SMTP ${status})`
          : '';
      log(`could not send mail to ${to}${reason}`, { to });
      onFailure();
    }
  };

  return {
    smtp: transport !== null,
    async sendUsageAlert(input) {
      // A cap the instance cannot evaluate — no allowance read back from Polar —
      // pauses nothing and emails nobody; it writes an audit row for the operator.
      const measured = `${input.overage} overage events against a cap of ${input.cap}`;
      const text = `Workspace ${input.workspaceId} reached its ${input.threshold === 'cap' ? 'usage cap' : 'usage warning threshold'} for ${input.month}: ${measured}. Counts refresh twice daily. Reads and exports remain available. Manage the cap at ${options.publicUrl.replace(/\/$/, '')}/settings?section=billing`;
      await send(input.email, 'Datum usage alert', text, () =>
        log('ocmgr usage alert', {
          workspace_id: input.workspaceId,
          month: input.month,
          threshold: input.threshold,
          message: text,
        }),
      );
    },
    async sendAgentFeedback(input) {
      let emailed = true;
      await send(
        input.to,
        input.subject,
        input.text,
        () => {
          emailed = false;
          log(
            transport === null
              ? 'ocmgr agent feedback was stored but not emailed (no SMTP_URL is set)'
              : 'ocmgr agent feedback was stored but not emailed (sending failed)',
            { submission_id: input.submissionId },
          );
        },
        input.replyTo,
      );
      return { emailed };
    },
    async sendNoteMention(input) {
      await send(
        input.email,
        'You were mentioned in a Datum note',
        `A teammate mentioned you in a note. Read it in your workspace: ${input.url}`,
        () => {
          log(`ocmgr note mention for ${input.email}: ${input.url}`, { note_id: input.noteId });
        },
      );
    },
    async sendSsoLink(link) {
      options.onSsoLink?.({ email: link.email, url: link.url });
      const subject = `${link.domain} signs in with ${link.label}`;
      const escapeHtml = (value: string) =>
        value
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      await send(
        link.email,
        subject,
        `${subject}\n\nContinue: ${link.url}`,
        () => log(`${subject}\nContinue: ${link.url}`),
        undefined,
        `<p>${escapeHtml(subject)}</p><p><a href="${escapeHtml(link.url)}" style="display:inline-block;padding:12px 20px;background:#171717;color:#fff;border-radius:6px;text-decoration:none">Continue</a></p>`,
      );
    },
    async sendMagicLink(link) {
      options.onLink?.(link);
      await send(
        link.email,
        'Your Datum sign-in link',
        [
          'Somebody asked to sign in to Datum with this address.',
          '',
          link.url,
          '',
          'The link expires shortly and can be used once. If this was not you,',
          'nothing has happened and you can ignore this message.',
          '',
          options.publicUrl,
        ].join('\n'),
        () =>
          printLink(
            link,
            transport === null
              ? 'No SMTP_URL is set on this instance, so the link was printed here instead of sent.'
              : 'Sending failed, so the link was printed here instead of lost.',
          ),
      );
    },
    async sendInvitation(invite) {
      let emailed = true;
      await send(
        invite.email,
        `You have been invited to ${invite.workspaceName} on Datum`,
        [
          `${invite.invitedBy} invited you to the ${invite.workspaceName} workspace on Datum.`,
          '',
          invite.url,
          '',
          'Opening the link signs you in with this address and joins you to the',
          'workspace. If you were not expecting it, ignore this message.',
        ].join('\n'),
        () => {
          emailed = false;
          // No link and no workspace name here. The inviting owner is shown the
          // link in the response to their own request, which is a narrower
          // audience than everybody who can read this instance's logs.
          log(
            transport === null
              ? `ocmgr invitation for ${invite.email} was not emailed (no SMTP_URL is set); the inviting owner was shown its link`
              : `ocmgr invitation for ${invite.email} was not emailed (sending failed); the inviting owner was shown its link`,
            { email: invite.email },
          );
        },
      );
      return { emailed };
    },
    async close() {
      transport?.close();
      transport = null;
    },
  };
}
