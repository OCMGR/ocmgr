import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initEnvFile, parseEnvFile } from '../src/doctor/init.js';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ocmgr-init-failure-'));
  directories.push(directory);
  const path = join(directory, '.env');
  const contents = 'OCMGR_MASTER_KEYS=k1:original-key-material\nCUSTOM=keep\n';
  writeFileSync(path, contents, { mode: 0o600 });
  return { directory, path, contents };
}
afterEach(() => {
  vi.clearAllMocks();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('doctor init preserves existing master keys on failure', () => {
  it.each([
    { user: 'ocmgr', database: 'ocmgr', password: 'p@ss:/?#%$ word' },
    { user: 'chosen-user', database: 'chosen-db', password: 'chosen-password' },
    { user: 'chosen user', database: 'team/archive', password: 'chosen-password' },
    { user: 'chosen:user', database: 'team:@$&+,;= archive', password: 'chosen-password' },
    { user: 'ocmgr', database: 'ocmgr', password: '$LITERAL_PASSWORD' },
    { user: "user'name", database: "team$archive'", password: "p'ass" },
  ])('rebuilds the database URL from the saved PostgreSQL settings: $user', async (settings) => {
    const { path } = fixture();
    const contents = [
      `POSTGRES_USER='${settings.user.replaceAll("'", "\\'")}'`,
      `POSTGRES_DB='${settings.database.replaceAll("'", "\\'")}'`,
      `POSTGRES_PASSWORD='${settings.password.replaceAll("'", "\\'")}'`,
    ];
    writeFileSync(path, `${contents.join('\n')}\n`, { mode: 0o600 });
    const result = await initEnvFile(path);
    expect(result.added).toContain('DATABASE_URL');
    const written = readFileSync(path, 'utf8');
    expect(written).toMatch(/^DATABASE_URL='.*'$/m);
    for (const assignment of contents) expect(written).toContain(`${assignment}\n`);
    const connection = new URL(parseEnvFile(written).get('DATABASE_URL') as string);
    expect(connection.hostname).toBe('db');
    expect(connection.port).toBe('5432');
    expect(decodeURIComponent(connection.username)).toBe(settings.user);
    expect(decodeURIComponent(connection.password)).toBe(settings.password);
    expect(decodeURI(connection.pathname.slice(1))).toBe(settings.database);
    expect(connection.search).toBe('');
    expect(connection.hash).toBe('');
    const pg = new Client({ connectionString: connection.href });
    expect(pg).toMatchObject({
      host: 'db',
      user: settings.user,
      password: settings.password,
      database: settings.database,
    });
  });

  // Keep raw Compose assignments while deriving the URL from their values.
  it.each([
    { raw: String.raw`'p\'ass'`, value: "p'ass" },
    { raw: String.raw`'p\\ass'`, value: String.raw`p\\ass` },
    { raw: String.raw`'p\ass'`, value: String.raw`p\ass` },
    { raw: String.raw`"p\\ass"`, value: String.raw`p\ass` },
    { raw: String.raw`"p\qass"`, value: String.raw`p\qass` },
    { raw: String.raw`"p\a\b\f\v\t\n\r\q\""`, value: 'p\x07\b\f\v\t\n\r\\q"' },
  ])('decodes Compose password escapes before URL encoding: $raw', async ({ raw, value }) => {
    const { path } = fixture();
    const assignment = `POSTGRES_PASSWORD=${raw}\n`;
    writeFileSync(path, assignment, { mode: 0o600 });
    await initEnvFile(path);
    const contents = readFileSync(path, 'utf8');
    expect(contents).toContain(assignment);
    const parsed = parseEnvFile(contents);
    expect(parsed.get('POSTGRES_PASSWORD')).toBe(value);
    const pg = new Client({ connectionString: parsed.get('DATABASE_URL') });
    expect(pg).toMatchObject({ host: 'db', user: 'ocmgr', database: 'ocmgr', password: value });
  });

  it.each([
    `POSTGRES_PASSWORD=\${EXTERNAL_PASSWORD}`,
    'POSTGRES_USER="$DB_USER"',
    `POSTGRES_DB=\${DB_NAME:-community}`,
    `POSTGRES_PASSWORD="\${EXTERNAL_PASSWORD}"`,
    'POSTGRES_PASSWORD=$EXTERNAL_PASSWORD',
    'POSTGRES_PASSWORD=$$escaped',
    'POSTGRES_PASSWORD="\\$escaped"',
  ])('refuses to guess a URL from unresolved Compose input: %s', async (assignment) => {
    const { path } = fixture();
    const contents = `${assignment}\nOCMGR_MASTER_KEYS=k1:original-key-material\n`;
    writeFileSync(path, contents, { mode: 0o600 });
    await expect(initEnvFile(path)).rejects.toThrow('Set DATABASE_URL explicitly');
    expect(readFileSync(path, 'utf8')).toBe(contents);
    expect(rename).not.toHaveBeenCalled();
  });

  it('retains explicit database URLs and interpolated settings without reconstructing them', async () => {
    const { path } = fixture();
    const lines = [
      `POSTGRES_PASSWORD=\${EXTERNAL_PASSWORD}`,
      `DATABASE_URL=\${EXPLICIT_DATABASE_URL}`,
    ];
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
    await initEnvFile(path);
    for (const line of lines) expect(readFileSync(path, 'utf8')).toContain(`${line}\n`);
  });

  it.each(['team?archive', 'team#archive', '..', 'team/../archive'])(
    'refuses a database name the connection parser cannot preserve: %s',
    async (database) => {
      const { path } = fixture();
      const contents = `POSTGRES_DB='${database}'\n`;
      writeFileSync(path, contents, { mode: 0o600 });
      await expect(initEnvFile(path)).rejects.toThrow('Set DATABASE_URL explicitly');
      expect(readFileSync(path, 'utf8')).toBe(contents);
      expect(rename).not.toHaveBeenCalled();
    },
  );

  it.each(['notaurl', 'https://datum.example.com/path', 'https://$HOST'])(
    'treats an address it cannot use as a mistake in the call: %s',
    async (publicUrl) => {
      const { path, contents } = fixture();
      await expect(initEnvFile(path, { publicUrl })).rejects.toMatchObject({ code: 'USAGE' });
      expect(readFileSync(path, 'utf8')).toBe(contents);
    },
  );

  it('refuses an unreadable existing file instead of treating it as a fresh install', async () => {
    const { path, contents } = fixture();
    vi.mocked(readFile).mockRejectedValueOnce(
      Object.assign(new Error('cannot read'), { code: 'EACCES' }),
    );
    await expect(initEnvFile(path)).rejects.toMatchObject({ code: 'EACCES' });
    expect(readFileSync(path, 'utf8')).toBe(contents);
    expect(rename).not.toHaveBeenCalled();
  });

  it('preserves the old file and removes the temporary file if replacement fails', async () => {
    const { directory, path, contents } = fixture();
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error('disk failure'), { code: 'EIO' }),
    );
    await expect(initEnvFile(path)).rejects.toMatchObject({ code: 'EIO' });
    expect(readFileSync(path, 'utf8')).toBe(contents);
    expect(readdirSync(directory)).toEqual(['.env']);
  });

  /*
   * Compose gives quotes a meaning in a `.env`: single quotes stop `$`
   * interpolation and either kind keeps ` #` from starting a comment. Stripping
   * quotes from a retained value would change what Compose reads.
   */
  it('writes kept and unknown values back exactly as they were written, quotes included', async () => {
    const { path } = fixture();
    const lines = [
      "SMTP_URL='smtp://ops:pa$$word@mail.example:587'",
      'OCMGR_MAIL_FROM="Community #ops <ops@example.com>"',
      "MY_OWN_SECRET='a$b'",
    ];
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
    const result = await initEnvFile(path);
    expect(result.kept).toEqual(expect.arrayContaining(['SMTP_URL', 'OCMGR_MAIL_FROM']));
    const after = readFileSync(path, 'utf8').split('\n');
    for (const line of lines) expect(after).toContain(line);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('SMTP_URL')).toBe(
      'smtp://ops:pa$$word@mail.example:587',
    );
  });

  /*
   * Compose accepts an `export ` prefix, inline comments after unquoted
   * values, and quoted values spanning several lines. The parser must agree:
   * misreading a password would put the wrong value in DATABASE_URL, while
   * cutting a multiline value would leave a quote unterminated.
   */
  it('reads export prefixes, inline comments and multi-line values as compose does', async () => {
    const { path } = fixture();
    const pem = 'MY_PEM="-----BEGIN KEY-----\nabc=\n-----END KEY-----"';
    writeFileSync(
      path,
      [
        'export POSTGRES_PASSWORD=chosen-pw',
        'OCMGR_PUBLIC_URL=http://localhost:3000 # written by hand',
        'OCMGR_MAIL_FROM="ops <ops@example.com>" # quoted, then a comment',
        pem,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const result = await initEnvFile(path, { publicUrl: 'https://community.example' });
    expect(result.kept).toContain('POSTGRES_PASSWORD');
    expect(result.added).not.toContain('POSTGRES_PASSWORD');
    expect(result.replaced).toContain('OCMGR_PUBLIC_URL');
    expect(result.unknown).toEqual(['MY_PEM']);
    const text = readFileSync(path, 'utf8');
    const after = parseEnvFile(text);
    expect(after.get('POSTGRES_PASSWORD')).toBe('chosen-pw');
    expect(after.get('DATABASE_URL')).toContain(':chosen-pw@');
    expect(after.get('OCMGR_PUBLIC_URL')).toBe('https://community.example');
    expect(after.get('OCMGR_MAIL_FROM')).toBe('ops <ops@example.com>');
    expect(after.get('MY_PEM')).toBe('-----BEGIN KEY-----\nabc=\n-----END KEY-----');
    expect(after.has('abc')).toBe(false);
    // Written back as they were written; `export` dropped, which compose
    // reads the same and the installer's `^POSTGRES_PASSWORD=` check needs.
    expect(text).toContain('\nPOSTGRES_PASSWORD=chosen-pw\n');
    expect(text).toContain('\nOCMGR_MAIL_FROM="ops <ops@example.com>" # quoted, then a comment\n');
    expect(text).toContain(`\n${pem}\n`);
    expect(text.match(/^(export )?POSTGRES_PASSWORD=/gm)).toEqual(['POSTGRES_PASSWORD=']);
  });

  it('preserves an existing secret-file symlink and locks down its replacement target', async () => {
    const { directory, path } = fixture();
    const link = join(directory, 'linked-env');
    symlinkSync(path, link);
    await initEnvFile(link);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_MASTER_KEYS')).toBe(
      'k1:original-key-material',
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(link, 'utf8')).toBe(readFileSync(path, 'utf8'));
    expect(readdirSync(directory).sort()).toEqual(['.env', 'linked-env']);
  });
});
