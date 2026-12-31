/**
 * The one promise this file makes: a magic link is never lost.
 *
 * Every branch below ends with the link somewhere a human can reach it — the
 * hook, the mail, or the log. There is no fourth branch, and the test that
 * would catch one appearing is the last of these.
 */
import Mail from 'nodemailer/lib/mailer';
import { describe, expect, it, vi } from 'vitest';
import { createMailer, MAGIC_LINK_MARKER } from '../src/mailer.js';

const LINK = { email: 'ada@example.com', url: 'https://ocmgr.test/auth/verify?token=abc123' };

function capture() {
  const lines: string[] = [];
  return {
    lines,
    log: (message: string, fields?: Record<string, unknown>) =>
      lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
  };
}

describe('a magic link with no SMTP configured', () => {
  it('goes to the log, under a marker somebody can grep for', async () => {
    const { lines, log } = capture();
    const mailer = createMailer({ publicUrl: 'https://ocmgr.test', log });
    expect(mailer.smtp).toBe(false);
    await mailer.sendMagicLink(LINK);
    const printed = lines.join('\n');
    expect(printed).toContain(MAGIC_LINK_MARKER);
    expect(printed).toContain(LINK.url);
    expect(printed).toContain(LINK.email);
    // The reader is somebody scrolling `docker compose logs` for a way in, so
    // the line has to say why it is there and what the link is.
    expect(printed).toMatch(/No SMTP_URL is set/);
    expect(printed).toMatch(/signed in as that address/);
    await mailer.close();
  });

  it('still hands it to the hook, which is how the CLI prints one', async () => {
    const seen: { email: string; url: string }[] = [];
    const mailer = createMailer({
      publicUrl: 'https://ocmgr.test',
      log: () => undefined,
      onLink: (link) => seen.push(link),
    });
    await mailer.sendMagicLink(LINK);
    expect(seen).toEqual([LINK]);
    await mailer.close();
  });
});

describe('a magic link whose send fails', () => {
  it('is logged rather than lost, and says the send failed', async () => {
    const { lines, log } = capture();
    // Nothing is listening on this port, so `sendMail` rejects. An instance
    // with a misconfigured mail server is the case this branch exists for.
    const mailer = createMailer({
      smtpUrl: 'smtp://127.0.0.1:1',
      publicUrl: 'https://ocmgr.test',
      log,
    });
    expect(mailer.smtp).toBe(true);
    await mailer.sendMagicLink(LINK);
    const printed = lines.join('\n');
    expect(printed).toMatch(/could not send mail to ada@example\.com/);
    expect(printed).toContain(LINK.url);
    expect(printed).toMatch(/Sending failed/);
    await mailer.close();
  });

  it('does not log an invitation link it could not send, and says it was not emailed', async () => {
    const { lines, log } = capture();
    // Nodemailer includes the provider's rejection text in its Error.message.
    using rejection = vi.spyOn(Mail.prototype, 'sendMail').mockRejectedValueOnce(
      Object.assign(
        new Error('Rejected Acme Community link https://ocmgr.test/invitations/inv-2'),
        {
          responseCode: 554,
        },
      ),
    );
    const mailer = createMailer({
      smtpUrl: 'smtp://127.0.0.1:1',
      publicUrl: 'https://ocmgr.test',
      log,
    });
    const result = await mailer.sendInvitation({
      email: 'grace@example.com',
      url: 'https://ocmgr.test/invitations/inv-2',
      workspaceName: 'Acme Community',
      invitedBy: 'ada@example.com',
    });
    // The inviting owner gets the link in their own response; the
    // log names an address and a reason, never the link or the workspace.
    expect(result).toEqual({ emailed: false });
    const printed = lines.join('\n');
    expect(rejection).toHaveBeenCalledOnce();
    expect(printed).toContain('could not send mail to grace@example.com (SMTP 554)');
    expect(printed).toMatch(/not emailed \(sending failed\)/);
    expect(printed).not.toContain('inv-2');
    expect(printed).not.toContain('Acme Community');
    await mailer.close();
  });
});

it('reports an invitation as not emailed without SMTP, and keeps its link out of the log', async () => {
  const { lines, log } = capture();
  const mailer = createMailer({ publicUrl: 'https://ocmgr.test', log });
  const result = await mailer.sendInvitation({
    email: 'grace@example.com',
    url: 'https://ocmgr.test/invitations/inv-3',
    workspaceName: 'Acme Community',
    invitedBy: 'ada@example.com',
  });
  expect(result).toEqual({ emailed: false });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/not emailed \(no SMTP_URL is set\)/);
  expect(lines[0]).not.toContain('inv-3');
  await mailer.close();
});

it('logs one note mention when SMTP is absent, without copying the note body', async () => {
  const { lines, log } = capture();
  const mailer = createMailer({ publicUrl: 'https://ocmgr.test', log });
  await mailer.sendNoteMention({
    email: 'teammate@example.org',
    url: 'https://ocmgr.test/members/1#note-2',
    noteId: '2',
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('ocmgr note mention for teammate@example.org');
  expect(lines[0]).toContain('#note-2');
  await mailer.close();
});

it('identifies the configured workspace and sends a single direct sign-in link', async () => {
  using send = vi.spyOn(Mail.prototype, 'sendMail').mockResolvedValue(undefined);
  const url = 'https://team.example.org/auth/verify?token=sample&callbackURL=%2Fhome';
  const mailer = createMailer({
    publicUrl: 'https://team.example.org/',
    smtpUrl: 'smtp://127.0.0.1:1',
  });
  try {
    await mailer.sendMagicLink({ email: LINK.email, url });
    const message = send.mock.calls[0]?.[0];
    expect(message?.subject).toBe('Sign in to Datum at team.example.org');
    expect(message?.html).toBeUndefined();
    expect(String(message?.text).match(/https?:\/\/\S+/g)).toEqual([url]);
    expect(message?.text).toContain('team.example.org');
    expect(message?.text).toContain('works once and expires in 15 minutes');
    expect(message?.text).toContain('ignore this email');
  } finally {
    await mailer.close();
  }
});

it('sends a credential-free SSO invitation with an escaped Continue button', async () => {
  const send = vi.spyOn(Mail.prototype, 'sendMail').mockResolvedValueOnce(undefined);
  const onLink = vi.fn();
  const mailer = createMailer({
    publicUrl: 'https://ocmgr.test',
    smtpUrl: 'smtp://127.0.0.1:1',
    onLink,
  });
  try {
    await mailer.sendSsoLink({
      email: 'person@example.com',
      domain: 'example.com',
      label: 'Acme <Login>',
      url: 'https://ocmgr.test/auth/sso/start?providerId=p',
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        subject: 'example.com signs in with Acme <Login>',
        text: expect.stringContaining('Continue: https://ocmgr.test/auth/sso/start?providerId=p'),
        html: '<p>example.com signs in with Acme &lt;Login&gt;</p><p><a href="https://ocmgr.test/auth/sso/start?providerId=p" style="display:inline-block;padding:12px 20px;background:#171717;color:#fff;border-radius:6px;text-decoration:none">Continue</a></p>',
      }),
    );
    expect(onLink).not.toHaveBeenCalled();
  } finally {
    send.mockRestore();
    await mailer.close();
  }
});
it('logs the SSO invitation without SMTP, without treating it as a credential', async () => {
  const { lines, log } = capture();
  const mailer = createMailer({ publicUrl: 'https://ocmgr.test', log });
  await mailer.sendSsoLink({
    email: 'person@example.com',
    domain: 'example.com',
    label: 'Acme Login',
    url: 'https://ocmgr.test/auth/sso/start?providerId=p',
  });
  expect(lines.join('')).toContain('example.com signs in with Acme Login');
  expect(lines.join('')).toContain('Continue: https://ocmgr.test/auth/sso/start?providerId=p');
  expect(lines.join('')).not.toContain('person@example.com');
  expect(lines.join('')).not.toContain(MAGIC_LINK_MARKER);
  await mailer.close();
});
