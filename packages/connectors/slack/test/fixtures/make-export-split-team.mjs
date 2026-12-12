/**
 * Builds `export-split-team.zip`: `export/` whose people are split three to one
 * between two workspaces, which is what an Enterprise Grid export — or an
 * archive dominated by another workspace's guests who were never flagged
 * `is_stranger` — looks like from the outside. No `team_id` holds
 * `TEAM_ID_MAJORITY` of it, so it names no workspace and `verify` reports the
 * tally instead of a winner. Run it from anywhere:
 * `node packages/connectors/slack/test/fixtures/make-export-split-team.mjs`.
 *
 * Derived from the committed `export/` tree rather than hand-written, so the
 * two fixtures cannot drift apart in anything except who is in which workspace.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ZIP = join(HERE, 'export-split-team.zip');
const STAGE = mkdtempSync(join(tmpdir(), 'ocmgr-slack-split-team-'));

cpSync(join(HERE, 'export'), STAGE, { recursive: true });

const usersPath = join(STAGE, 'users.json');
const users = JSON.parse(readFileSync(usersPath, 'utf8'));
const template = users.find((u) => u.id === 'U1');
// Two more people, so the vote is 3–1 for T1: below the required 90% share.
// Neither is a bot and neither is flagged `is_stranger`, which is the
// whole point — an archive can hold another workspace's members with nothing on
// the row to say so.
users.push(
  { ...template, id: 'U4', name: 'dana', team_id: 'T1' },
  { ...template, id: 'U5', name: 'eli', team_id: 'T2' },
);
writeFileSync(usersPath, `${JSON.stringify(users, null, 2)}\n`, 'utf8');

rmSync(ZIP, { force: true });
execFileSync('zip', ['-q', '-X', '-r', ZIP, '.'], { cwd: STAGE });
rmSync(STAGE, { recursive: true, force: true });
process.stdout.write(`wrote ${ZIP}\n`);
