/**
 * Builds `export-modern.zip`, the adversarial Slack export fixture. Run it from
 * anywhere: `node packages/connectors/slack/test/fixtures/make-export-modern.mjs`.
 *
 * The archive is generated rather than committed as an extracted tree because
 * it deliberately contains a truncated JSON file, which the repo's formatter
 * refuses to parse. What it covers:
 *
 * - the newer layout: a wrapping folder whose name has spaces, `canvases/`,
 *   `lists/`, `integration_logs.json`, `huddle_transcripts.json`
 * - a renamed account, a deactivated one, a bot, an app user and Slackbot
 * - DM and group-DM folders, which the importer must not read by default
 * - malformed entries: null and scalar rows, an unparseable `ts`, a users.json
 *   full of junk, a truncated day file, a day file wrapped in an object
 * - a large day file, so nothing assumes one file is small
 * - a deep link to somebody else's repo, which must not become an `xref`
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ZIP = join(HERE, 'export-modern.zip');
const STAGE = mkdtempSync(join(tmpdir(), 'ocmgr-slack-fixture-'));
const ROOT = join(STAGE, 'Acme Slack export Jan 1 2026 - Sep 1 2026');

for (const d of ['', 'canvases', 'lists', 'general', 'D01ABCDEF', 'mpdm-alice--bob--carol-1']) {
  mkdirSync(join(ROOT, d), { recursive: true });
}

const write = (rel, value) =>
  writeFileSync(join(ROOT, rel), `${JSON.stringify(value, null, 2)}\n`, 'utf8');

// --- users.json ------------------------------------------------------------
// U100 was `alice_old` when she posted in January; the export shows her current
// handle. The identity is keyed on the Slack user id, so the rename is invisible.
write('users.json', [
  {
    id: 'U100',
    team_id: 'T9',
    name: 'arendell',
    real_name: 'Alice Rendell',
    deleted: false,
    is_bot: false,
    updated: 1767225600,
    profile: {
      real_name: 'Alice Rendell',
      display_name: 'arendell',
      title: 'Maintainer',
      email: 'alice@acme.io',
      image_512: 'https://avatars.slack-edge.com/alice_512.png',
      fields: {
        Xf10: { value: 'https://github.com/arendell/dotfiles', alt: '', label: 'GitHub' },
        Xf11: { value: '  ', alt: '', label: 'Twitter' },
        Xf12: { value: null, alt: '', label: 'LinkedIn' },
      },
    },
  },
  {
    id: 'U101',
    team_id: 'T9',
    name: 'bstone',
    real_name: 'Bea Stone',
    deleted: true,
    is_bot: false,
    updated: 1735689600,
    // Slack can write empty fields as `[]` rather than `{}`.
    profile: { real_name: 'Bea Stone', email: 'bea@acme.io', fields: [] },
  },
  {
    id: 'U102',
    team_id: 'T9',
    name: 'deploybot',
    real_name: 'Deploy Bot',
    is_bot: true,
    profile: { real_name: 'Deploy Bot' },
  },
  {
    id: 'U103',
    team_id: 'T9',
    name: 'appuser',
    is_app_user: true,
    profile: { real_name: 'App User' },
  },
  { id: 'USLACKBOT', team_id: 'T9', name: 'slackbot', profile: { real_name: 'Slackbot' } },
  // Rows that are not users at all.
  null,
  'not a user',
  { name: 'no id at all' },
]);

write('channels.json', [
  {
    id: 'C10',
    name: 'general',
    created: 1767000000,
    is_archived: false,
    members: ['U100', 'U101'],
  },
  // A row the importer must step over rather than crash on.
  { id: 'C11' },
]);
write('dms.json', [{ id: 'D01ABCDEF', members: ['U100', 'U101'] }]);

// --- files newer exports carry that mean nothing to us ---------------------
write('canvases/canvas_F01ABC.json', { id: 'F01ABC', title: 'Onboarding', blocks: [] });
write('lists/list_F02DEF.json', { id: 'F02DEF', title: 'Roadmap', rows: [] });
write('integration_logs.json', [{ service_type: 'GitHub', change_type: 'added' }]);
write('huddle_transcripts.json', []);

// --- general ---------------------------------------------------------------
write('general/2026-01-05.json', [
  {
    // A repository link should not create an account reference to its owner.
    type: 'message',
    user: 'U100',
    text: 'the trick is in <https://github.com/torvalds/linux/blob/master/README|linux/README>',
    ts: '1767610800.000100',
  },
  {
    // The profile page mentions an account; the tweet links to content.
    type: 'message',
    user: 'U100',
    text: 'mine is https://github.com/arendell and https://x.com/arendell/status/1234567890',
    ts: '1767610900.000200',
  },
  {
    type: 'message',
    subtype: 'huddle_thread',
    user: 'U101',
    text: 'in a huddle',
    ts: '1767611000.000300',
  },
  // Malformed: an unparseable ts must cost this message, not the file.
  { type: 'message', user: 'U100', text: 'when?', ts: 'not-a-timestamp' },
  // Malformed: not an object.
  42,
  null,
  // Not a person speaking.
  {
    type: 'message',
    subtype: 'bot_message',
    bot_id: 'B9',
    text: 'build green',
    ts: '1767611100.000400',
  },
  { type: 'message', user: 'USLACKBOT', text: 'reminder', ts: '1767611200.000500' },
  // Reactions with junk in them.
  {
    type: 'message',
    user: 'U101',
    text: null,
    ts: '1767611300.000600',
    reactions: [
      { name: 'tada', users: ['U100', null, 'USLACKBOT'] },
      { users: ['U100'] },
      'not a reaction',
    ],
  },
]);

// A truncated download: valid ZIP entry, invalid JSON.
writeFileSync(join(ROOT, 'general/2026-01-06.json'), '[{"type":"message","user":"U10', 'utf8');

// Some exports wrap the array in an object.
write('general/2026-01-07.json', {
  messages: [{ type: 'message', user: 'U100', text: 'wrapped', ts: '1767800000.000100' }],
});

// A large day file: one file must not be assumed small.
const big = [];
for (let i = 0; i < 1500; i += 1) {
  big.push({
    type: 'message',
    user: i % 2 === 0 ? 'U100' : 'U101',
    text: `message number ${i}`,
    ts: `${1767900000 + i}.000100`,
  });
}
write('general/2026-01-08.json', big);

// --- private correspondence: skipped by default ---------------------------
write('D01ABCDEF/2026-01-05.json', [
  {
    type: 'message',
    user: 'U100',
    text: 'between us: alice@personal.example',
    ts: '1767610800.000700',
  },
]);
write('mpdm-alice--bob--carol-1/2026-01-05.json', [
  { type: 'message', user: 'U101', text: 'group dm', ts: '1767610800.000800' },
]);

rmSync(ZIP, { force: true });
execFileSync('zip', ['-q', '-X', '-r', ZIP, '.'], { cwd: STAGE });
rmSync(STAGE, { recursive: true, force: true });
process.stdout.write(`wrote ${ZIP}\n`);
