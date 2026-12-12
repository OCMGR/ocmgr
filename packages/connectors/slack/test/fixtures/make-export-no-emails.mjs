/**
 * Builds `export-no-emails.zip`: `export/` with every `profile.email` stripped,
 * which is what a standard Slack export looks like. Slack fills the field
 * only in a compliance/DLP export. Run it from anywhere:
 * `node packages/connectors/slack/test/fixtures/make-export-no-emails.mjs`.
 *
 * Derived from the committed `export/` tree rather than hand-written, so the
 * two fixtures cannot drift apart in anything except the emails.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ZIP = join(HERE, 'export-no-emails.zip');
const STAGE = mkdtempSync(join(tmpdir(), 'ocmgr-slack-no-emails-'));

cpSync(join(HERE, 'export'), STAGE, { recursive: true });

const usersPath = join(STAGE, 'users.json');
const users = JSON.parse(readFileSync(usersPath, 'utf8'));
for (const user of users) {
  if (user?.profile !== undefined && user.profile !== null) delete user.profile.email;
}
writeFileSync(usersPath, `${JSON.stringify(users, null, 2)}\n`, 'utf8');

rmSync(ZIP, { force: true });
execFileSync('zip', ['-q', '-X', '-r', ZIP, '.'], { cwd: STAGE });
rmSync(STAGE, { recursive: true, force: true });
process.stdout.write(`wrote ${ZIP}\n`);
