/**
 * Builds `export-no-team.zip`: `export/` with `team_id` stripped from every
 * user. Such an export cannot identify its workspace; an operator must supply
 * the id to pin it to the API connection's population, and `verify` has to
 * say so. Run it from anywhere:
 * `node packages/connectors/slack/test/fixtures/make-export-no-team.mjs`.
 *
 * Derived from the committed `export/` tree rather than hand-written, so the
 * two fixtures cannot drift apart in anything except the workspace id.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ZIP = join(HERE, 'export-no-team.zip');
const STAGE = mkdtempSync(join(tmpdir(), 'ocmgr-slack-no-team-'));

cpSync(join(HERE, 'export'), STAGE, { recursive: true });

const usersPath = join(STAGE, 'users.json');
const users = JSON.parse(readFileSync(usersPath, 'utf8'));
for (const user of users) delete user.team_id;
writeFileSync(usersPath, `${JSON.stringify(users, null, 2)}\n`, 'utf8');

rmSync(ZIP, { force: true });
execFileSync('zip', ['-q', '-X', '-r', ZIP, '.'], { cwd: STAGE });
rmSync(STAGE, { recursive: true, force: true });
process.stdout.write(`wrote ${ZIP}\n`);
