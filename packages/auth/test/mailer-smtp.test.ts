import { createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import { createMailer } from '../src/mailer.js';

/** A bounded loopback SMTP peer: record the actual envelope and transmitted DATA. */
async function smtpPeer() {
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const messages: string[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(3_000, () => socket.destroy());
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    socket.write('220 localhost test SMTP\r\n');
    let buffer = '';
    let data: string[] | undefined;
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 32_768) return socket.destroy();
      for (;;) {
        const end = buffer.indexOf('\r\n');
        if (end === -1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== undefined) {
          if (line !== '.') {
            data.push(line);
            if (data.length > 500) return socket.destroy();
            continue;
          }
          messages.push(data.join('\r\n'));
          data = undefined;
          socket.write('250 accepted\r\n');
          continue;
        }
        commands.push(line);
        if (/^(EHLO|HELO) /i.test(line)) socket.write('250 localhost\r\n');
        else if (/^(MAIL FROM:|RCPT TO:|RSET)/i.test(line)) socket.write('250 ok\r\n');
        else if (line === 'DATA') {
          data = [];
          socket.write('354 send message\r\n');
        } else if (line === 'QUIT') socket.end('221 goodbye\r\n');
        else socket.write('500 unsupported\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing SMTP listener');
  return {
    url: `smtp://127.0.0.1:${address.port}`,
    commands,
    messages,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

it.each([
  'person+workspace@example.test',
  'person+workspace@example.test (outer (inner), hidden@example.test)',
  'Team: "Display; hidden@example.test" <person+workspace@example.test>;',
])('sends a magic link only to the mailbox named by %s', async (email) => {
  const smtp = await smtpPeer();
  const logs: string[] = [];
  const mailer = createMailer({
    smtpUrl: smtp.url,
    publicUrl: 'https://ocmgr.test',
    from: '"OCMGR, Test" <sender@example.test>',
    log: (line) => logs.push(line),
  });
  try {
    await mailer.sendMagicLink({
      email,
      url: 'https://ocmgr.test/auth/verify?token=synthetic-token',
    });
    expect(smtp.commands.filter((line) => line.startsWith('MAIL FROM:'))).toEqual([
      'MAIL FROM:<sender@example.test>',
    ]);
    expect(smtp.commands.filter((line) => line.startsWith('RCPT TO:'))).toEqual([
      'RCPT TO:<person+workspace@example.test>',
    ]);
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('person+workspace@example.test');
    // Quoted-printable wrapping is permitted; the short synthetic token remains intact.
    expect(smtp.messages[0]).toContain('synthetic-token');
    expect(logs).toEqual([]);
  } finally {
    await mailer.close();
    await smtp.close();
  }
});

it('keeps an invitation workspace name from adding mail headers or recipients', async () => {
  const smtp = await smtpPeer();
  const logs: string[] = [];
  const mailer = createMailer({
    smtpUrl: smtp.url,
    publicUrl: 'https://ocmgr.test',
    log: (line) => logs.push(line),
  });
  try {
    await mailer.sendInvitation({
      email: 'invitee@example.test',
      url: 'https://ocmgr.test/invitations/synthetic',
      workspaceName: 'Team\r\nBcc: hidden@example.test',
      invitedBy: 'owner@example.test',
    });
    expect(smtp.commands.filter((line) => line.startsWith('RCPT TO:'))).toEqual([
      'RCPT TO:<invitee@example.test>',
    ]);
    expect(smtp.messages).toHaveLength(1);
    const headers = smtp.messages[0]?.split('\r\n\r\n')[0] ?? '';
    expect(headers).toContain('Subject:');
    expect(headers).not.toMatch(/(?:^|\r\n)Bcc:/i);
    expect(logs).toEqual([]);
  } finally {
    await mailer.close();
    await smtp.close();
  }
});
