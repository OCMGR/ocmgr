import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ActivityEvent, BackfillPage, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import StreamZip from 'node-stream-zip';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  classify,
  createSlackExportConnector,
  dominantTeamId,
  findRoot,
  isDirectMessageDir,
  NO_EMAILS_WARNING,
  openExport,
  SlackExportConfig,
  SlackExportCursor,
  type SlackUser,
  TEAM_ID_MAJORITY,
  teamIdTally,
  tsToIso,
  tsToIsoOrNull,
  unwrapSlackLinks,
} from '../src/index.js';
import { parseMessages, textReferences, userFragments } from '../src/parse.js';
import { type ExportArchive, MAX_EXPORT_ENTRY_BYTES } from '../src/zip.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const ZIP = join(FIXTURES, 'export.zip');
const NESTED = join(FIXTURES, 'export-nested.zip');
const MODERN = join(FIXTURES, 'export-modern.zip');
const NO_EMAILS = join(FIXTURES, 'export-no-emails.zip');
const NO_TEAM = join(FIXTURES, 'export-no-team.zip');
const SPLIT_TEAM = join(FIXTURES, 'export-split-team.zip');
const NOW = '2026-09-06T12:00:00.000Z';

it('extracts email tokens and preserves arbitrary URL substring suppression', () => {
  const refs = textReferences(
    ctxFor(),
    'U1',
    '+ada@example.org bad@bad@grace.example.org <mailto:lin@example.org|Lin> ' +
      'https://example.org/?ref=github.com/ada github.com/ada',
    NOW,
  ).map((fragment) => fragment.value);
  expect(refs).toContain('mailto:ada@example.org');
  expect(refs).toContain('mailto:bad@grace.example.org');
  expect(refs).toContain('mailto:lin@example.org');
  expect(refs).not.toContain('github:ada');
});

it('keeps Slack destinations separate from markup, neighbouring links and their labels', () => {
  const refs = textReferences(
    ctxFor(),
    'U1',
    '*<https://github.com/ada|River>*,<https://github.com/lin|https://github.com/other>👋 ' +
      '<mailto:ada@example.org|Ada><mailto:lin@example.org|Lin>',
    NOW,
  );
  expect(refs.map((f) => f.value)).toEqual([
    'github:ada',
    'github:lin',
    'mailto:ada@example.org',
    'mailto:lin@example.org',
  ]);
  expect(refs.every((f) => f.field === 'xref_mention')).toBe(true);
});

it('uses the alternative profile field name only when the label is blank', () => {
  const fragments = userFragments(ctxFor(), {
    id: 'U1',
    profile: {
      fields: {
        first: { label: '  ', alt: 'GitHub', value: 'ada' },
        second: { label: 'Twitter', alt: 'GitHub', value: 'lin' },
      },
    },
  });
  expect(fragments.map((f) => f.value)).toEqual(['github:ada', 'twitter:lin']);
});

it('counts only unrecognised day shapes as malformed when there are no rows', () => {
  const count = (day: unknown) =>
    parseMessages(ctxFor(), 'C1', day, { storeMessageText: false }).stats.malformed;
  expect([count([]), count({ messages: [] }), count({}), count({ messages: null })]).toEqual([
    0, 0, 1, 1,
  ]);
});

it('bounds optional references without inventing truncated URLs or addresses', () => {
  const refs = (text: string) => textReferences(ctxFor(), 'U1', text, NOW).map((f) => f.value);
  expect(refs(`${' '.repeat(65530)}ada@example.org`)).toEqual([]);
  expect(refs(`https://github.com/ada/${'x'.repeat(2048)} lin@example.org`)).toEqual([
    'mailto:lin@example.org',
  ]);
  const urls = Array.from({ length: 257 }, (_, i) => `github.com/user${i}`).join(' ');
  expect(refs(urls)).toEqual([]);
  expect(refs('github.com/ada github.com/grace')).toEqual(['github:ada', 'github:grace']);
});

function ctxFor(config: Partial<SlackExportConfig> = {}): ConnectorContext<SlackExportConfig> {
  return {
    connectionId: 'conn-slack',
    ingestRunId: 'run-1',
    config: SlackExportConfig.parse({ path: ZIP, ...config }),
    credentials: {},
    now: () => NOW,
  };
}

const byId = (fragments: IdentityFragment[], externalId: string) =>
  fragments.filter((f) => f.externalId === externalId);
const field = (
  fragments: IdentityFragment[],
  externalId: string,
  name: IdentityFragment['field'],
) =>
  byId(fragments, externalId)
    .filter((f) => f.field === name)
    .map((f) => f.value);

describe('archive', () => {
  it('keeps malformed entry contents out of parser errors and import logs', async () => {
    const file = 'general/2026-01-05.json';
    const privateText = 'PRIVATE-SLACK-MESSAGE';
    const original = StreamZip.async.prototype.stream;
    const read = vi.spyOn(StreamZip.async.prototype, 'stream').mockImplementation(function (
      this: InstanceType<typeof StreamZip.async>,
      entry,
    ) {
      return entry === file
        ? Promise.resolve(Readable.from([Buffer.from(privateText)]))
        : original.call(this, entry);
    });
    const log = vi.fn();
    try {
      const archive = await openExport(ZIP);
      try {
        await expect(archive.readJson(file)).rejects.toThrow(`${file} is not valid JSON`);
      } finally {
        await archive.close();
      }
      const page = await createSlackExportConnector().backfill({ ...ctxFor(), log }, null);
      expect(page.stats.unreadableFiles).toBe(1);
      expect(log).toHaveBeenCalledWith('slack-export: skipping unreadable file', {
        file,
        error: `${file} is not valid JSON`,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(privateText);
    } finally {
      read.mockRestore();
    }
  });

  it('sorts users, channel lists, then day files by channel and day', async () => {
    const a = await openExport(ZIP);
    try {
      expect(a.root).toBe('');
      expect(a.files.map((f) => f.name)).toEqual([
        'users.json',
        'channels.json',
        'general/2026-01-05.json',
        'general/2026-01-06.json',
        'random/2026-01-05.json',
      ]);
      expect(a.files[2]).toMatchObject({ kind: 'messages', channel: 'general', day: '2026-01-05' });
    } finally {
      await a.close();
    }
  });

  it('finds the root when the export is wrapped in a folder', async () => {
    const a = await openExport(NESTED);
    try {
      expect(a.root).toBe('export/');
      expect(a.files).toHaveLength(5);
      expect(a.files[0]?.name).toBe('export/users.json');
    } finally {
      await a.close();
    }
    expect(findRoot(['a/b/users.json', 'a/users.json'])).toBe('a/');
    expect(findRoot(['nope.json'])).toBeNull();
    expect(classify('', 'general/2026-01-05.json')).toMatchObject({ channel: 'general' });
    expect(classify('', 'general/notes.txt')).toBeNull();
  });

  it('rejects a zip that is not an export', async () => {
    const connector = createSlackExportConnector();
    const v = await connector.verify(ctxFor({ path: join(FIXTURES, 'export', 'users.json') }));
    expect(v.ok).toBe(false);
  });
});

describe('discover', () => {
  it('counts people and channels with their day files', async () => {
    const connector = createSlackExportConnector();
    const d = await connector.discover(ctxFor());
    expect(d.users).toBe(4);
    expect(d.people).toBe(2);
    expect(d.peopleWithEmail).toBe(2);
    expect(d.files).toBe(5);
    expect(d.channels).toEqual([
      { id: 'C1', name: 'general', isArchived: false, members: 2, days: 2 },
      { id: 'C2', name: 'random', isArchived: false, members: 1, days: 1 },
    ]);
    const v = await connector.verify(ctxFor());
    expect(v.ok).toBe(true);
    expect(v.details.people).toBe(2);
    expect(v.details.emails).toBe(true);
    expect(v.message).not.toContain('WARNING');
    expect(v.details.warning).toBeUndefined();
  });

  /**
   * The case every real export is: Slack omits `profile.email` outside a
   * compliance export, so the deterministic tier this source could feed is
   * simply not there. The archive is fine and `ok` stays true; what the
   * operator needs is to be told before they blame the matcher.
   */
  it('warns when no user in the export carries an email address', async () => {
    const connector = createSlackExportConnector();
    const ctx = ctxFor({ path: NO_EMAILS });
    const d = await connector.discover(ctx);
    expect(d.people).toBe(2);
    expect(d.peopleWithEmail).toBe(0);

    const v = await connector.verify(ctx);
    expect(v.ok).toBe(true);
    expect(v.message).toContain(NO_EMAILS_WARNING);
    expect(v.details).toMatchObject({
      people: 2,
      peopleWithEmail: 0,
      emails: false,
      warning: NO_EMAILS_WARNING,
    });
    // The warning has to say what to do about it, not just what is missing.
    expect(NO_EMAILS_WARNING).toContain('Connect the Slack app');
    expect(NO_EMAILS_WARNING).toContain('addresses for matching');

    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    expect(page.fragments.filter((f) => f.field === 'email')).toEqual([]);
  });

  /**
   * The export and the `slack` API connection of one workspace are
   * one place read twice, and `teamId` is what says so. The archive names it,
   * so `verify` is where the operator learns it — and what they are handed is
   * the command that sets it, with the ids already filled in (ADR 0019).
   */
  describe('the workspace the archive is an export of', () => {
    const connector = createSlackExportConnector();

    it('reads the team id off users.json and prints the pin', async () => {
      const d = await connector.discover(ctxFor());
      expect(d.team).toMatchObject({ teamId: 'T1', votes: 2, total: 2 });

      const v = await connector.verify(ctxFor());
      expect(v.ok).toBe(true);
      expect(v.details).toMatchObject({
        teamId: 'T1',
        configuredTeamId: null,
        teamIdMatches: null,
      });
      expect(v.message).toContain(`ocmgr connection update conn-slack --config '{"teamId":"T1"}'`);
      // *Check* the `slack` connection, never "copy this id onto it": a
      // `teamId` there that is not the token's own marks every member of the
      // workspace external and their addresses unverified.
      expect(v.message).toContain('check the `slack` connection');
      expect(v.message).not.toContain('set the same id on');
    });

    it('says nothing once the connection is pinned to that workspace', async () => {
      const v = await connector.verify(ctxFor({ teamId: 'T1' }));
      expect(v.details).toMatchObject({
        teamId: 'T1',
        configuredTeamId: 'T1',
        teamIdMatches: true,
      });
      expect(v.message).not.toContain('connection update');
      expect(v.message).not.toContain('WARNING');
    });

    /**
     * There is no configuration in which a stored id the archive
     * contradicts is the right one: the archive says it is an export of T1 and
     * the connection says T9. It costs a wrong population — the same-source
     * penalty applied where it does not belong, the email cap counted jointly
     * with another workspace — so it fails rather than warning under an
     * `ok: true`, and it fails with the command that fixes it.
     */
    it('fails when the connection is pinned to a different workspace', async () => {
      const v = await connector.verify(ctxFor({ teamId: 'T9' }));
      expect(v.ok).toBe(false);
      expect(v.details.teamIdMatches).toBe(false);
      expect(v.message).toContain("this connection's teamId is T9");
      expect(v.message).toContain('T1');
      expect(v.message).toContain(`ocmgr connection update conn-slack --config '{"teamId":"T1"}'`);
    });

    /**
     * An archive whose people name no workspace needs a manual pin; without one,
     * this connection and the `slack` one stay two populations. That
     * is the ordinary state of an export old enough to predate `team_id` and it
     * is not an error — but it is invisible, and a `verify` that said nothing
     * would read as "nothing to do here".
     */
    it('says so when the archive names no workspace at all', async () => {
      const v = await connector.verify(ctxFor({ path: NO_TEAM }));
      expect(v.ok).toBe(true);
      expect(v.details).toMatchObject({
        teamId: null,
        configuredTeamId: null,
        teamIdMatches: null,
      });
      expect(v.message).toContain('carry no team_id');
      expect(v.message).toContain('cross-population waiver');
      expect(v.message).not.toContain('connection update');
    });

    /**
     * The vote, not the first row: a workspace with shared channels lists other
     * workspaces' members in the same file, and an export old enough to predate
     * `team_id` names no workspace at all.
     */
    it('votes, ignoring bots and Slack Connect members', () => {
      expect(
        dominantTeamId([
          { id: 'U1', team_id: 'T1' },
          { id: 'U2', team_id: 'T1' },
          { id: 'U3', team_id: 'T2', is_stranger: true },
          { id: 'B1', team_id: 'T2', is_bot: true },
          { id: 'U4' },
        ]),
      ).toBe('T1');
      expect(dominantTeamId([{ id: 'U1' }])).toBeNull();
      expect(dominantTeamId([])).toBeNull();
    });

    /**
     * A plurality is not an answer. An Enterprise Grid export, or an archive
     * dominated by unflagged guests, can have a winner below the required share.
     * Reporting it as "this archive is an export of T…" would tell the operator
     * to pin a population the archive cannot establish.
     */
    it('reports no team when the winner is under the majority, with the tally', () => {
      const grid: SlackUser[] = [
        ...Array.from({ length: 6 }, (_, n) => ({ id: `U${n}`, team_id: 'T1' })),
        ...Array.from({ length: 4 }, (_, n) => ({ id: `V${n}`, team_id: 'T2' })),
      ];
      const tally = teamIdTally(grid);
      expect(tally.teamId).toBeNull();
      expect(tally.votes).toBe(6);
      expect(tally.total).toBe(10);
      expect(tally.candidates).toEqual([
        { teamId: 'T1', votes: 6 },
        { teamId: 'T2', votes: 4 },
      ]);
      expect(dominantTeamId(grid)).toBeNull();
    });

    it.each(['T1', 'T9'])(
      'acknowledges an inconclusive manual pin to %s without verifying it',
      async (teamId) => {
        const v = await connector.verify(ctxFor({ path: SPLIT_TEAM, teamId }));
        expect(v.ok).toBe(true);
        expect(v.details).toMatchObject({
          teamId: null,
          configuredTeamId: teamId,
          teamIdMatches: null,
          teamIdVoters: 4,
          teamIdMajority: 0.9,
          teamIdVotes: [
            { teamId: 'T1', votes: 3 },
            { teamId: 'T2', votes: 1 },
          ],
        });
        expect(v.message).toContain('no team_id holds 90%');
        expect(v.message).toContain('T1 3/4');
        expect(v.message).toContain('T2 1/4');
        expect(v.message).toContain(
          `configured teamId ${teamId} is retained but cannot be verified from this archive`,
        );
        expect(v.message).not.toContain('Pin it by hand');
        expect(v.message).not.toContain('leave it unpinned');
        expect(v.message).not.toContain('connection update');
        expect(v.message).not.toContain('this archive is an export of');
      },
    );

    it('acknowledges a manual pin when there are no team_id observations', async () => {
      const v = await connector.verify(ctxFor({ path: NO_TEAM, teamId: 'T9' }));
      expect(v.ok).toBe(true);
      expect(v.details).toMatchObject({
        teamId: null,
        configuredTeamId: 'T9',
        teamIdMatches: null,
        teamIdVotes: [],
        teamIdVoters: 0,
        teamIdMajority: 0.9,
      });
      expect(v.message).toContain('carry no team_id');
      expect(v.message).toContain(
        'configured teamId T9 is retained but cannot be verified from this archive',
      );
      expect(v.message).not.toContain('stays its own population');
      expect(v.message).not.toContain('cross-population waiver');
      expect(v.message).not.toContain('connection update');
    });

    it('accepts exactly 90% of eligible voters, excluding people without a team_id', () => {
      expect(
        teamIdTally([
          ...Array.from({ length: 9 }, (_, n) => ({ id: `U${n}`, team_id: 'T1' })),
          { id: 'V1', team_id: 'T2' },
          { id: 'U10' },
          { id: 'B1', team_id: 'T2', is_bot: true },
          { id: 'V2', team_id: 'T2', is_stranger: true },
        ]),
      ).toMatchObject({ teamId: 'T1', votes: 9, total: 10 });
    });

    /** A handful of Slack Connect guests who were never flagged does not. */
    it('answers when the winner clears the majority', () => {
      const workspace: SlackUser[] = [
        ...Array.from({ length: 19 }, (_, n) => ({ id: `U${n}`, team_id: 'T1' })),
        { id: 'V1', team_id: 'T2' },
      ];
      expect(teamIdTally(workspace)).toMatchObject({ teamId: 'T1', votes: 19, total: 20 });
      expect(TEAM_ID_MAJORITY).toBe(0.9);
    });

    /** And an inconclusive archive says so, with the runners-up, in `verify`. */
    it('says the vote was inconclusive rather than naming a winner', async () => {
      const v = await createSlackExportConnector().verify(ctxFor({ path: SPLIT_TEAM }));
      expect(v.ok).toBe(true);
      expect(v.details).toMatchObject({ teamId: null, teamIdVoters: 4 });
      expect(v.details.teamIdVotes).toEqual([
        { teamId: 'T1', votes: 3 },
        { teamId: 'T2', votes: 1 },
      ]);
      expect(v.message).toContain('no team_id holds 90%');
      expect(v.message).toContain('T1 3/4');
      expect(v.message).not.toContain('this archive is an export of');
    });
  });

  /**
   * An archive with no people at all is an empty or wrong ZIP, not an
   * emailless workspace; saying "no emails" there would point at the wrong fix.
   */
  it.each([undefined, 'T9'])(
    'does not warn about emails when the export holds no people (pin %s)',
    async (teamId) => {
      const connector = createSlackExportConnector({
        openArchive: async () => ({
          binding: 'fixture',
          assertUnchanged: async () => undefined,
          root: '',
          files: [{ name: 'users.json', kind: 'users' as const }],
          readJson: async <T>() => [] as T,
          close: async () => undefined,
        }),
      });
      const v = await connector.verify(ctxFor({ teamId }));
      expect(v.ok).toBe(true);
      expect(v.details).toMatchObject({
        people: 0,
        teamId: null,
        configuredTeamId: teamId ?? null,
        teamIdMatches: null,
        teamIdVotes: [],
        teamIdVoters: 0,
      });
      expect(v.message).not.toContain('WARNING');
      if (teamId !== undefined) {
        expect(v.message).toContain(
          `configured teamId ${teamId} is retained but cannot be verified from this archive`,
        );
      } else {
        expect(v.message).not.toContain('configured teamId');
      }
    },
  );
});

describe('backfill', () => {
  /**
   * A compliance export carries addresses, and its users.json lists Slack
   * Connect members of other workspaces and unaccepted invitations beside the
   * workspace's own people. Only the last may arrive `verified: true` — the
   * same decision the API path makes (`emailVerification`).
   */
  it.each([undefined, 'T1'])(
    'verifies only this workspace’s own signed-in addresses (pin %s)',
    async (teamId) => {
      const users: SlackUser[] = [
        { id: 'U1', team_id: 'T1', profile: { email: 'ada@acme.io' } },
        { id: 'U2', team_id: 'T1', profile: { email: 'lin@acme.io' } },
        ...Array.from({ length: 10 }, (_, i) => ({ id: `UX${i}`, team_id: 'T1' })),
        { id: 'U3', team_id: 'T2', is_stranger: true, profile: { email: 'guest@other.io' } },
        { id: 'U4', team_id: 'T2', profile: { email: 'grid@other.io' } },
        { id: 'U5', team_id: 'T1', is_invited_user: true, profile: { email: 'typo@acme.io' } },
        { id: 'U6', team_id: 'T1', profile: { email: 'support@acme.io' } },
      ];
      const connector = createSlackExportConnector({
        openArchive: async () => ({
          binding: 'fixture',
          assertUnchanged: async () => undefined,
          root: '',
          files: [{ name: 'users.json', kind: 'users' as const }],
          readJson: async <T>() => users as T,
          close: async () => undefined,
        }),
      });
      const page = await connector.backfill(ctxFor({ teamId }), null);
      const verified = Object.fromEntries(
        page.fragments.filter((f) => f.field === 'email').map((f) => [f.value, f.verified]),
      );
      expect(verified).toEqual({
        'ada@acme.io': true,
        'lin@acme.io': true,
        'guest@other.io': false,
        'grid@other.io': false,
        'typo@acme.io': false,
        'support@acme.io': false,
      });
    },
  );

  it('pages over files, emitting identities then activity without message text', async () => {
    const connector = createSlackExportConnector();
    const ctx = ctxFor({ filesPerPage: 2 });

    const p1 = await connector.backfill(ctx, null);
    assertTransientPrivacy(p1);
    expect(p1.nextCursor).toEqual({ fileIndex: 2, total: 5, scope: expect.any(String) });
    expect(p1.stats).toMatchObject({ files: 2, users: 2, skippedUsers: 2, deactivatedUsers: 1 });
    // The only activity from users.json is the deactivation of Bob's account,
    // which is how a deleted user is flagged without a status observation field.
    expect(p1.activities).toEqual([
      expect.objectContaining({ type: 'deactivated', identityExternalId: 'U2' }),
    ]);
    const f1 = p1.fragments;
    expect(field(f1, 'U1', 'handle')).toEqual(['alice']);
    expect(field(f1, 'U1', 'name')).toEqual(['Alice Example']);
    const email = f1.find((f) => f.externalId === 'U1' && f.field === 'email');
    expect(email).toMatchObject({ value: 'alice@acme.io', verified: true, source: 'slack' });
    expect(field(f1, 'U1', 'title')).toEqual(['Maintainer']);
    expect(field(f1, 'U1', 'avatar_url')).toEqual(['https://avatars.slack-edge.com/alice_512.png']);
    // Custom fields: a URL and a labelled bare handle become references; "Office" is ignored.
    expect(field(f1, 'U1', 'xref').sort()).toEqual(['github:alice', 'twitter:alice_ex']);
    expect(field(f1, 'U1', 'url')).toEqual([]);
    expect(field(f1, 'U2', 'name')).toEqual(['Bob Builder']);
    expect(field(f1, 'U2', 'avatar_url')).toEqual(['https://avatars.slack-edge.com/bob_192.png']);
    expect(f1.some((f) => f.externalId === 'U3' || f.externalId === 'USLACKBOT')).toBe(false);
    expect(f1.every((f) => f.ingestRunId === 'run-1')).toBe(true);
    // Profile observations are stamped with Slack's own `updated`, not ingest
    // time, so a years-old export cannot outrank a fresh observation.
    expect(new Set(byId(f1, 'U1').map((f) => f.observedAt))).toEqual(
      new Set(['2025-12-29T09:20:00.000Z']),
    );
    // Bob's row carries no `updated`; only then does ingest time stand in.
    expect(new Set(byId(f1, 'U2').map((f) => f.observedAt))).toEqual(new Set([NOW]));

    const cursor = SlackExportCursor.parse(JSON.parse(JSON.stringify(p1.nextCursor)));
    const p2 = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(p2);
    expect(p2.nextCursor).toEqual({ fileIndex: 4, total: 5, scope: p1.nextCursor?.scope });
    expect(p2.stats).toMatchObject({ messages: 3, joins: 1, reactions: 1, skippedMessages: 2 });
    const types = p2.activities.map((a) => `${a.type}:${a.identityExternalId}`);
    expect(types).toEqual(['message:U1', 'reaction:U2', 'join:U2', 'message:U2', 'message:U1']);
    const first = p2.activities[0];
    // Keyed on the channel id from channels.json, which a rename does not
    // change; the folder-name key lets ingest recognise a row imported under
    // it. The timeline reads the name.
    expect(first).toMatchObject({
      externalId: 'msg:C1:1767610800.000100',
      previousExternalIds: ['msg:general:1767610800.000100'],
      occurredAt: '2026-01-05T11:00:00.000100Z',
      ref: '#general',
      source: 'slack',
    });
    expect(first?.payload).toEqual({
      channel: 'C1',
      length: expect.any(Number),
      networkVisibility: 'public',
    });
    expect(JSON.stringify(p2.activities.map((a) => a.payload))).not.toContain('my github is');
    expect(p2.activities.find((a) => a.type === 'reaction')).toMatchObject({
      externalId: 'reaction:C1:1767610800.000100:wave:U2',
      previousExternalIds: ['reaction:general:1767610800.000100:wave:U2'],
      payload: { channel: 'C1', name: 'wave', message_ts: '1767610800.000100' },
    });
    expect(p2.activities[4]?.payload).toMatchObject({ thread_ts: '1767610800.000100' });
    // Weak references from message text, stamped with the message time. They
    // are `xref_mention`, never `xref`/`url`: the connector cannot know whose
    // account a message is talking about, and the canonical ref
    // is what meets a profile-sourced one on the `url` blocking key.
    expect(field(p2.fragments, 'U1', 'xref')).toEqual([]);
    expect(field(p2.fragments, 'U1', 'xref_mention').sort()).toEqual([
      'github:alice',
      'mailto:alice@acme.io',
    ]);
    expect(field(p2.fragments, 'U2', 'xref')).toEqual([]);
    expect(field(p2.fragments, 'U2', 'url')).toEqual([]);
    expect(field(p2.fragments, 'U2', 'xref_mention').sort()).toEqual([
      'site:bob.builder.dev/blog',
      'twitter:bob_b',
    ]);
    expect(p2.fragments.every((f) => f.observedAt.startsWith('2026-01-05'))).toBe(true);

    const p3 = await connector.backfill(ctx, p2.nextCursor);
    assertTransientPrivacy(p3);
    expect(p3.nextCursor).toBeNull();
    expect(p3.activities).toHaveLength(1);
    expect(p3.activities[0]?.payload).not.toHaveProperty('text');
  });

  it('carries transient words even when the legacy flag is on', async () => {
    const connector = createSlackExportConnector();
    const page = await connector.backfill(ctxFor({ storeMessageText: true }), null);
    assertTransientPrivacy(page);
    const random = page.activities.find((a) => a.externalId === 'msg:C2:1767620000.000100');
    expect(random?.payload.text).toBeUndefined();
    expect(random?.body === 'secret text that must not be stored').toBe(true);
  });

  it('can drop deactivated accounts', async () => {
    const connector = createSlackExportConnector();
    const page = await connector.backfill(ctxFor({ includeDeleted: false, filesPerPage: 1 }), null);
    assertTransientPrivacy(page);
    expect(page.fragments.some((f) => f.externalId === 'U2')).toBe(false);
    expect(page.stats.users).toBe(1);
  });
});

/**
 * A newer-layout export: wrapped in a folder whose name has spaces, with
 * `canvases/`, `lists/`, huddle and integration-log files beside the channels,
 * DM and group-DM folders, a renamed account, a deactivated one, bots, and a
 * set of entries that are simply broken.
 */
describe('accounts users.json says are bots', () => {
  const contents: Record<string, unknown> = {
    'users.json': [
      { id: 'U1', name: 'person', is_bot: false },
      { id: 'UBOT', name: 'robot', is_bot: true },
      { id: 'UAPP', name: 'app', is_app_user: true },
    ],
    'channels.json': [{ id: 'C1', name: 'general' }],
    'general/2026-01-01.json': [
      { type: 'message', subtype: 'channel_join', user: 'UBOT', ts: '1700000000.000001' },
      { type: 'message', subtype: 'channel_join', user: 'UAPP', ts: '1700000001.000001' },
      { type: 'message', subtype: 'channel_join', user: 'U1', ts: '1700000002.000001' },
      { type: 'message', user: 'UBOT', text: 'no bot_id here', ts: '1700000003.000001' },
      {
        type: 'message',
        user: 'U1',
        text: 'hello',
        ts: '1700000004.000001',
        reactions: [{ name: 'wave', users: ['UBOT', 'U1', 'UAPP'], count: 3 }],
      },
    ],
  };
  const openArchive = async (): Promise<ExportArchive> => ({
    root: '',
    binding: 'bots',
    assertUnchanged: async () => {},
    files: Object.keys(contents).flatMap((name) => classify('', name) ?? []),
    readJson: async <T>(name: string) => contents[name] as T,
    close: async () => {},
  });

  it.each([
    ['one page', 50],
    ['a page without users.json', 1],
  ])(
    'creates no identity for their joins, messages or reactions read in %s',
    async (_, filesPerPage) => {
      const connector = createSlackExportConnector({ openArchive });
      const ctx = ctxFor({ filesPerPage });
      const fragments: IdentityFragment[] = [];
      const activities: ActivityEvent[] = [];
      const skipped: number[] = [];
      let cursor: SlackExportCursor | null = null;
      do {
        const page: BackfillPage<SlackExportCursor> = await connector.backfill(ctx, cursor);
        fragments.push(...page.fragments);
        activities.push(...page.activities);
        skipped.push(page.stats.skippedMessages ?? 0);
        cursor = page.nextCursor;
      } while (cursor);
      const actors = new Set([
        ...fragments.map((f) => f.externalId),
        ...activities.map((a) => a.identityExternalId),
      ]);
      // UAPP authorised an app, which says nothing against it being a person.
      expect([...actors].sort()).toEqual(['U1', 'UAPP']);
      expect(activities.map((a) => a.type).sort()).toEqual([
        'join',
        'join',
        'message',
        'reaction',
        'reaction',
      ]);
      expect(skipped.reduce((sum, n) => sum + n, 0)).toBe(2);
    },
  );
});

it('credits reactions on stripped browser rows and skips change notifications', () => {
  const row = {
    type: 'message',
    ts: '1767225603.100000',
    reactions: [{ name: 'wave', users: ['U1'] }],
  };
  const { activities, stats } = parseMessages(
    ctxFor(),
    'C1',
    [row, { ...row, subtype: 'message_changed', ts: '1767225604.100000' }],
    { storeMessageText: true },
  );
  expect(activities.map((a) => a.externalId)).toEqual(['reaction:C1:1767225603.100000:wave:U1']);
  expect(stats).toMatchObject({ messages: 0, reactions: 1, skipped: 2 });
});

it.each([1, 50])(
  'credits app authors and human reactions independently across %i-file pages',
  async (filesPerPage) => {
    const contents: Record<string, unknown> = {
      'users.json': [{ id: 'U1', is_bot: false }, { id: 'UBOT', is_bot: true }, { id: 'U2' }],
      'channels.json': [{ id: 'C1', name: 'general' }],
      'general/2026-01-01.json': [
        { user: 'U1', bot_id: 'B1', ts: 1767225600.123456, text: 'App note' },
        { user: 'U2', bot_id: 'B1', ts: '1767225601.100000', text: 'Unconfirmed' },
        { user: 'U3', bot_id: 'B1', ts: '1767225602.100000', text: 'Unknown' },
        {
          user: 'UBOT',
          ts: '1767225603.100000',
          text: 'github.com/botpost',
          reactions: [{ name: 'wave', users: ['UBOT', 'U1'] }],
        },
        {
          subtype: 'bot_message',
          bot_id: 'B1',
          ts: '1767225604.100000',
          reactions: [{ name: 'heart', users: ['U1'] }],
        },
        { user: 'U1', ts: '1767225605.100000', text: 'Original precision' },
        {
          user: 'U1',
          ts: '1767225606.100000',
          subtype: 'channel_join',
          text: '<@U1> has joined the channel',
        },
      ],
    };
    const connector = createSlackExportConnector({
      openArchive: async () => ({
        root: '',
        binding: 'app',
        files: Object.keys(contents).flatMap((name) => classify('', name) ?? []),
        readJson: async <T>(name: string) => contents[name] as T,
        assertUnchanged: async () => {},
        close: async () => {},
      }),
    });
    const ctx = ctxFor({ filesPerPage });
    const activities: ActivityEvent[] = [];
    let cursor: SlackExportCursor | null = null;
    do {
      const page: BackfillPage<SlackExportCursor> = await connector.backfill(ctx, cursor);
      expect(page.fragments.some((f) => f.field === 'xref_mention')).toBe(false);
      activities.push(...page.activities);
      cursor = page.nextCursor;
    } while (cursor);
    expect(activities.map((e) => e.externalId)).toEqual([
      'msg:C1:1767225600.123456',
      'reaction:C1:1767225603.100000:wave:U1',
      'reaction:C1:1767225604.100000:heart:U1',
      'msg:C1:1767225605.100000',
      'join:C1:1767225606.100000',
    ]);
    expect(activities.every((e) => e.identityExternalId === 'U1')).toBe(true);
    const bodies = await connector.readActivityBodies?.(ctx, activities);
    expect([...(bodies ?? [])]).toEqual([
      ['msg:C1:1767225600.123456', 'App note'],
      ['msg:C1:1767225605.100000', 'Original precision'],
    ]);
  },
);

describe('a day file with no usable users.json', () => {
  const channels = [{ id: 'C1', name: 'general' }];
  const day = [{ type: 'message', subtype: 'channel_join', user: 'UBOT', ts: '1700000000.000001' }];
  const fake = (contents: Record<string, unknown>) => async (): Promise<ExportArchive> => ({
    root: '',
    binding: 'users',
    assertUnchanged: async () => {},
    files: Object.keys(contents).flatMap((name) => classify('', name) ?? []),
    readJson: async <T>(name: string) => contents[name] as T,
    close: async () => {},
  });
  const usersFirst = (users: unknown) => ({
    'users.json': users,
    'channels.json': channels,
    'general/2026-01-01.json': day,
  });

  it('refuses an object-shaped users.json, on the first page and on a resumed one', async () => {
    const shape = { members: [{ id: 'UBOT', is_bot: true }] };
    await expect(
      createSlackExportConnector({ openArchive: fake(usersFirst(shape)) }).backfill(
        ctxFor({ filesPerPage: 50 }),
        null,
      ),
    ).rejects.toThrow('not an array of users');

    const contents = usersFirst([{ id: 'U1', name: 'person' }]);
    const connector = createSlackExportConnector({ openArchive: fake(contents) });
    const ctx = ctxFor({ filesPerPage: 1 });
    const first = await connector.backfill(ctx, null);
    contents['users.json'] = shape;
    let cursor = first.nextCursor;
    await expect(
      (async () => {
        while (cursor) cursor = (await connector.backfill(ctx, cursor)).nextCursor;
      })(),
    ).rejects.toThrow('not an array of users');
  });
  it('refuses an archive that lists day files but no users.json', async () => {
    await expect(
      createSlackExportConnector({
        openArchive: fake({ 'channels.json': channels, 'general/2026-01-01.json': day }),
      }).backfill(ctxFor({ filesPerPage: 50 }), null),
    ).rejects.toThrow('no users.json');
  });
  it('still reads a real export, wrapped or not, whose users.json holds junk rows', async () => {
    for (const path of [ZIP, NESTED, MODERN]) {
      const ctx = { ...ctxFor(), config: SlackExportConfig.parse({ path, filesPerPage: 50 }) };
      let cursor: SlackExportCursor | null = null;
      do {
        const page: BackfillPage<SlackExportCursor> = await createSlackExportConnector().backfill(
          ctx,
          cursor,
        );
        cursor = page.nextCursor;
      } while (cursor);
    }
  });
});

describe('a modern export with adversarial entries', () => {
  const modernCtx = (config: Partial<SlackExportConfig> = {}) => ({
    ...ctxFor(),
    config: SlackExportConfig.parse({ path: MODERN, filesPerPage: 50, ...config }),
  });

  it('classifies everything the archive holds, DMs included', async () => {
    const a = await openExport(MODERN);
    try {
      expect(a.root).toBe('Acme Slack export Jan 1 2026 - Sep 1 2026/');
      const kinds = a.files.reduce<Record<string, number>>((acc, f) => {
        acc[f.kind] = (acc[f.kind] ?? 0) + 1;
        return acc;
      }, {});
      // canvases, lists, integration_logs and huddle_transcripts are `other`:
      // recognised, never read, never a crash.
      expect(kinds).toEqual({ users: 1, channels: 2, messages: 4, dm: 2, other: 4 });
    } finally {
      await a.close();
    }
    expect(isDirectMessageDir('D01ABCDEF')).toBe(true);
    expect(isDirectMessageDir('mpdm-alice--bob--carol-1')).toBe(true);
    expect(isDirectMessageDir('general')).toBe(false);
    expect(isDirectMessageDir('design-D01')).toBe(false);
  });

  it('reports the DM files it will not read', async () => {
    const connector = createSlackExportConnector();
    const d = await connector.discover(modernCtx());
    expect(d.dmFiles).toBe(2);
    // A channel row without a name and a users.json full of junk are stepped over.
    expect(d.channels.map((c) => c.name)).toEqual(['general']);
    expect(d.people).toBe(3);
    const v = await connector.verify(modernCtx());
    expect(v.ok).toBe(true);
    expect(v.message).toContain('2 DM day files will be skipped');
  });

  it('survives every malformed entry and skips private correspondence', async () => {
    const connector = createSlackExportConnector();
    const page = await connector.backfill(modernCtx(), null);
    assertTransientPrivacy(page);
    expect(page.nextCursor).toBeNull();
    expect(page.stats).toMatchObject({
      users: 3,
      // bot, app user, Slackbot, a null row, a string row and a row with no id.
      skippedUsers: 5,
      deactivatedUsers: 1,
      // 4 in the first day file, 1 in the object-wrapped one, 1500 in the large one.
      messages: 1505,
      reactions: 1,
      // A bad `ts`, a bare number and a null, none of which end the file.
      malformedMessages: 3,
      // A truncated download is one lost file, not a stranded import.
      unreadableFiles: 1,
      skippedDmFiles: 2,
    });
    const ids = new Set(page.fragments.map((f) => f.externalId));
    expect(ids).toEqual(new Set(['U100', 'U101', 'U103']));

    // The renamed account keeps its Slack id, so the handle simply moves on.
    expect(field(page.fragments, 'U100', 'handle')).toEqual(['arendell']);
    // Deactivated accounts are kept and flagged, with Slack's own timestamp.
    expect(page.activities.find((a) => a.type === 'deactivated')).toMatchObject({
      identityExternalId: 'U101',
      occurredAt: '2025-01-01T00:00:00.000Z',
    });
    expect(field(page.fragments, 'U100', 'email')).toEqual(['alice@acme.io']);
    expect(new Set(byId(page.fragments, 'U100').map((f) => f.observedAt))).toContain(
      '2026-01-01T00:00:00.000Z',
    );

    expect(page.activities.some((a) => a.ref?.startsWith('#D01'))).toBe(false);
    expect(page.activities.some((a) => a.ref?.startsWith('#mpdm'))).toBe(false);
    expect(JSON.stringify(page.fragments)).not.toContain('alice@personal.example');
  });

  it('does not read a colleague-linking message as a claim of identity', async () => {
    const connector = createSlackExportConnector();
    const page = await connector.backfill(modernCtx(), null);
    assertTransientPrivacy(page);
    const xrefs = field(page.fragments, 'U100', 'xref');
    const mentions = field(page.fragments, 'U100', 'xref_mention');
    // The profile field links to a repository. Keep the URL for display.
    expect(field(page.fragments, 'U100', 'url')).toContain('https://github.com/arendell/dotfiles');
    expect(xrefs).toEqual([]);
    // Everything her messages said is a mention, her own profile page
    // included: provenance is where a reference was found, not who it names.
    expect(new Set(mentions)).toEqual(new Set(['github:arendell']));
    expect(mentions).not.toContain('github:torvalds');
    expect(mentions).not.toContain('twitter:arendell');
  });

  it('reads DM folders only when asked', async () => {
    const connector = createSlackExportConnector();
    const page = await connector.backfill(modernCtx({ includeDms: true }), null);
    assertTransientPrivacy(page);
    expect(page.stats.skippedDmFiles).toBe(0);
    expect(page.activities.some((a) => a.ref === '#D01ABCDEF')).toBe(true);
  });

  it('refuses to resume against an archive that changed underneath it', async () => {
    const connector = createSlackExportConnector();
    await expect(
      connector.backfill(modernCtx({ filesPerPage: 2 }), { fileIndex: 2, total: 99 }),
    ).rejects.toThrow(/archive changed under a running backfill/);
  });
});

describe('helpers', () => {
  it('converts ts and unwraps Slack link mark-up', () => {
    expect(tsToIso('1767610800.000100')).toBe('2026-01-05T11:00:00.000Z');
    // The throwing form stays for callers that want it; row parsing uses the
    // other one so a single bad `ts` cannot end a file.
    expect(() => tsToIso('nope')).toThrow();
    for (const bad of ['nope', '', '-1', null, undefined, {}]) {
      expect(tsToIsoOrNull(bad)).toBeNull();
    }
    expect(
      unwrapSlackLinks(
        'see <https://x.io/a|x.io/a> and <mailto:a@b.co|a@b.co> <@U1> <#C1|general>',
      ),
    ).toBe('see https://x.io/a and a@b.co    ');
    expect(unwrapSlackLinks('<https://unfinished <https://x.io/a|valid>')).toBe(
      '<https://unfinished https://x.io/a',
    );
    expect(unwrapSlackLinks('<mailto:unfinished <mailto:a@b.co|valid>')).toBe(
      '<mailto:unfinished a@b.co',
    );
    expect(unwrapSlackLinks('<@U1|unfinished <@U2> <#C1|unfinished <#C2>')).toBe(
      '<@U1|unfinished   <#C1|unfinished  ',
    );
  });
});

it('refuses actual decompressed ZIP bombs and destroys the entry stream', async () => {
  const archive = await openExport(ZIP);
  const body = Readable.from([Buffer.alloc(MAX_EXPORT_ENTRY_BYTES + 1)]);
  const stream = vi.spyOn(StreamZip.async.prototype, 'stream').mockResolvedValue(body);
  try {
    await expect(archive.readJson('users.json')).rejects.toThrow('byte limit');
    expect(body.destroyed).toBe(true);
  } finally {
    stream.mockRestore();
    await archive.close();
  }
});

it('rejects excessive declared ZIP entry size before opening its data', async () => {
  const original = StreamZip.async.prototype.entries;
  const entries = vi.spyOn(StreamZip.async.prototype, 'entries').mockImplementation(async function (
    this: InstanceType<typeof StreamZip.async>,
  ) {
    const values = await original.call(this);
    const users = values['users.json'];
    if (!users) throw new Error('Missing users fixture');
    users.size = MAX_EXPORT_ENTRY_BYTES + 1;
    return values;
  });
  const stream = vi.spyOn(StreamZip.async.prototype, 'stream');
  const archive = await openExport(ZIP);
  try {
    await expect(archive.readJson('users.json')).rejects.toThrow('byte limit');
    expect(stream).not.toHaveBeenCalled();
  } finally {
    entries.mockRestore();
    stream.mockRestore();
    await archive.close();
  }
});

it('bounds ZIP central directory metadata before materialising entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slack-zip-bounds-'));
  const file = join(dir, 'export.zip');
  const entries = vi.spyOn(StreamZip.async.prototype, 'entries');
  try {
    const bytes = await readFile(ZIP);
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) throw new Error('Missing fixture ZIP directory');
    bytes.writeUInt32LE(33 * 1024 * 1024, end + 12);
    await writeFile(file, bytes);
    await expect(openExport(file)).rejects.toThrow('directory exceeds');
    expect(entries).not.toHaveBeenCalled();
  } finally {
    entries.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['volume-count', 'directory-size', 'entry-count', 'entry-length', 'zip64-offset'])(
  'refuses inconsistent ZIP %s before handing entries to the parser',
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), 'slack-zip-framing-'));
    const file = join(dir, 'export.zip');
    const entries = vi.spyOn(StreamZip.async.prototype, 'entries');
    try {
      const bytes = await readFile(ZIP);
      const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const count = bytes.readUInt16LE(end + 10);
      if (kind === 'volume-count') bytes.writeUInt16LE(count + 1, end + 8);
      if (kind === 'directory-size') bytes.writeUInt32LE(0, end + 12);
      if (kind === 'entry-count') {
        bytes.writeUInt16LE(count - 1, end + 8);
        bytes.writeUInt16LE(count - 1, end + 10);
      }
      if (kind === 'entry-length') bytes.writeUInt16LE(65535, bytes.readUInt32LE(end + 16) + 28);
      if (kind === 'zip64-offset') bytes.writeUInt32LE(0xffffffff, end + 16);
      await writeFile(file, bytes);
      await expect(openExport(file)).rejects.toThrow(/Invalid Slack export ZIP/);
      expect(entries).not.toHaveBeenCalled();
    } finally {
      entries.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  'validates offset-triggered ZIP64 framing (mismatched count: %s)',
  async (mismatch) => {
    const dir = await mkdtemp(join(tmpdir(), 'slack-zip64-framing-'));
    const file = join(dir, 'export.zip');
    try {
      const bytes = await readFile(ZIP);
      const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const count = BigInt(bytes.readUInt16LE(end + 10));
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(count + (mismatch ? 1n : 0n), 24);
      record.writeBigUInt64LE(count, 32);
      record.writeBigUInt64LE(BigInt(bytes.readUInt32LE(end + 12)), 40);
      record.writeBigUInt64LE(BigInt(bytes.readUInt32LE(end + 16)), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50);
      locator.writeBigUInt64LE(BigInt(end), 8);
      locator.writeUInt32LE(1, 16);
      bytes.writeUInt32LE(0xffffffff, end + 16);
      await writeFile(
        file,
        Buffer.concat([bytes.subarray(0, end), record, locator, bytes.subarray(end)]),
      );
      if (mismatch) await expect(openExport(file)).rejects.toThrow('Invalid Slack export ZIP64');
      else {
        const archive = await openExport(file);
        try {
          expect(await archive.readJson('users.json')).toBeInstanceOf(Array);
        } finally {
          await archive.close();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
