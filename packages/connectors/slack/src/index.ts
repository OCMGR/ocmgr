/**
 * @ocmgr/connector-slack — the export-ZIP importer. The Web API connector
 * lives in `api.ts`.
 *
 * `backfill` walks the archive's sorted file list `filesPerPage` files at a time:
 * `users.json` → identities, channel lists → stable channel ids and visibility,
 * `<channel>/<day>.json` → activity plus weak references. The cursor is the
 * file index, bound to archive metadata and import settings so
 * a swapped archive is refused instead of silently skipping files.
 *
 * DM and group-DM folders are skipped unless `includeDms` is set, and anything
 * the archive does not classify (`canvases/`, `lists/`, huddle transcripts, the
 * `integration_logs.json` newer exports carry) is simply not read. One
 * unreadable day file is counted and stepped over: with a cursor that resumes
 * at the same index, throwing would strand the import there forever.
 */

import { createHash } from 'node:crypto';
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
  VerifyResult,
} from '@ocmgr/core';
import { ConnectorCheckpointError, transientBody } from '@ocmgr/core';
import { apiUserFragments } from './api-parse.js';
import { SlackExportConfig, SlackExportCursor } from './config.js';
import {
  botAndPersonIds,
  deactivationActivity,
  isPerson,
  nonPersonIds,
  parseMessages,
  type SlackMessage,
  type SlackUser,
  TEAM_ID_MAJORITY,
  type TeamIdTally,
  teamIdTally,
} from './parse.js';
import { type ExportArchive, openExport } from './zip.js';

export * from './api.js';
export * from './api-client.js';
export * from './api-config.js';
export * from './api-parse.js';
export * from './chat.js';
export * from './config.js';
export * from './instance-app.js';
export * from './manifest.js';
export * from './parse.js';
export * from './webhook.js';
export * from './zip.js';

export interface SlackChannelInfo {
  id: string;
  name: string;
  isArchived: boolean;
  members: number;
  /** Day files present for this channel in the archive. */
  days: number;
}

export interface SlackExportDiscovery {
  path: string;
  /**
   * The vote over the archive's `team_id`s (`teamIdTally`): the workspace it is
   * an export of, with the tally behind the answer. `team.teamId` is `null`
   * when `users.json` names none, and also when no id reached
   * `TEAM_ID_MAJORITY` — a plurality is not an answer.
   */
  team: TeamIdTally;
  users: number;
  people: number;
  /**
   * People in `users.json` carrying a `profile.email`. A standard export carries
   * none — see `NO_EMAILS_WARNING` — so this is almost always 0.
   */
  peopleWithEmail: number;
  channels: SlackChannelInfo[];
  files: number;
  /** DM and group-DM day files present, which the importer skips by default. */
  dmFiles: number;
}

export interface SlackExportConnectorOptions {
  /** Injectable archive opener (tests). */
  openArchive?: (path: string) => Promise<ExportArchive>;
}

/** Only warn when the inspected archive actually omits email addresses. */
export const NO_EMAILS_WARNING =
  'No user in this export carries an email address. Connect the Slack app alongside it to supply addresses for matching.';

export const setup: ConnectorSetup = {
  inputs: [
    {
      name: 'path',
      label: 'Export ZIP path',
      kind: 'path',
      required: false,
      description:
        "For CLI/server imports only. Path to the Slack export ZIP (users.json, channels.json, <channel>/<day>.json) on the server, inside this workspace's import directory (`$OCMGR_IMPORT_DIR/<workspaceId>`, by default `/data/imports/<workspaceId>`), such as `/data/imports/<workspaceId>/slack-export.zip`. Queued and served imports read nothing outside it.",
    },
    {
      name: 'browserUpload',
      label: 'Browser or agent upload',
      kind: 'boolean',
      required: false,
      description:
        'Set true to upload a ZIP in the browser or send import_slack_export_batch records without a server path.',
    },
    {
      name: 'teamId',
      label: 'Workspace id',
      kind: 'string',
      required: false,
      description:
        'The `T…` id of the workspace this archive is an export of. `connection verify` reads it out of users.json and prints the `connection update` that sets it. Setting the same id here and on the `slack` API connection tells the matcher the two are one workspace read twice, so two people who share a name across them still pay the same-source penalty.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://slack.com/services/export',
      what_to_say:
        'Export your workspace history from Slack, then choose the ZIP in Datum. If the Slack app is already connected, end the export date range on the day its messages start, because messages that both read count twice. See https://ocmgr.com/docs/sources/slack/#import-a-slack-export for limits and CLI instructions.',
    },
  ],
  verify: {
    description:
      'Opens the ZIP, checks users.json is present, counts users, channels and day files, reads the workspace id its people carry, and warns when no user carries an email address.',
  },
};

interface ChannelRow {
  id: string;
  name: string;
  is_archived?: boolean;
  members?: string[];
}

/**
 * Folder name → channel id, from the archive's channel lists.
 *
 * An export's day files live in folders named after the channel *name*, which
 * a rename changes; the id in `channels.json` (and `groups.json`, `mpims.json`)
 * does not. A folder the lists do not name — an archive missing them, or a DM
 * folder that is already an id — keeps its folder name.
 */
async function channelIds(archive: ExportArchive): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of archive.files.filter((f) => f.kind === 'channels')) {
    let rows: unknown;
    try {
      rows = await archive.readJson<unknown>(f.name);
    } catch {
      continue;
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      const c = row as Partial<ChannelRow> | null;
      if (typeof c?.name === 'string' && typeof c.id === 'string' && /^[A-Z][A-Z0-9]+$/.test(c.id))
        out.set(c.name, c.id);
    }
  }
  return out;
}

function archiveRoster(rows: unknown[], people = botAndPersonIds(rows).people) {
  return { excludedUsers: nonPersonIds(rows), knownPeople: new Set(people) };
}

function exportPath(config: SlackExportConfig): string {
  if (!config.path)
    throw new Error('Choose a Slack export ZIP in the browser to import more history.');
  return config.path;
}

export function createSlackExportConnector(
  options: SlackExportConnectorOptions = {},
): Connector<SlackExportConfig, SlackExportCursor, SlackExportDiscovery> {
  const open = options.openArchive ?? openExport;

  const discover = async (
    ctx: ConnectorContext<SlackExportConfig>,
  ): Promise<SlackExportDiscovery> => {
    const archive = await open(exportPath(ctx.config));
    try {
      const usersFile = archive.files.find((f) => f.kind === 'users');
      const raw = usersFile === undefined ? [] : await archive.readJson<unknown>(usersFile.name);
      const users: SlackUser[] = (Array.isArray(raw) ? raw : []).filter(
        (u): u is SlackUser => typeof u === 'object' && u !== null,
      );
      const days = new Map<string, number>();
      for (const f of archive.files) {
        if (f.kind !== 'messages') continue;
        days.set(f.channel as string, (days.get(f.channel as string) ?? 0) + 1);
      }
      const channels: SlackChannelInfo[] = [];
      for (const f of archive.files.filter((f) => f.kind === 'channels')) {
        const rows = await archive.readJson<unknown>(f.name);
        for (const row of Array.isArray(rows) ? rows : []) {
          const c = row as ChannelRow;
          if (typeof c?.name !== 'string') continue;
          channels.push({
            id: typeof c.id === 'string' ? c.id : c.name,
            name: c.name,
            isArchived: c.is_archived === true,
            members: Array.isArray(c.members) ? c.members.length : 0,
            days: days.get(c.name) ?? 0,
          });
        }
      }
      channels.sort((a, b) => a.name.localeCompare(b.name));
      const people = users.filter(isPerson);
      return {
        path: exportPath(ctx.config),
        team: teamIdTally(users),
        users: users.length,
        people: people.length,
        peopleWithEmail: people.filter((u) => {
          const email = u.profile?.email;
          return typeof email === 'string' && email.trim().length > 0;
        }).length,
        channels,
        files: archive.files.length,
        dmFiles: archive.files.filter((f) => f.kind === 'dm').length,
      };
    } finally {
      await archive.close();
    }
  };

  return {
    name: 'slack-export',
    source: 'slack',
    // A ZIP read once, not an API paged forever: `ingest_runs.kind = 'import'`.
    runKind: 'import',
    setup,
    configSchema: SlackExportConfig,
    cursorSchema: SlackExportCursor,

    async readActivityBodies(ctx, events) {
      if (ctx.config.browserUpload) return new Map<string, string>();
      const archive = await open(exportPath(ctx.config));
      const bodies = new Map<string, string>();
      try {
        const cache = new Map<string, unknown[]>();
        // Resolve channel ids and legacy folder-name keys to the same day-file
        // folders, so either form can locate its source message.
        const folders = new Map([...(await channelIds(archive))].map(([name, id]) => [id, name]));
        for (const event of events) {
          // Join notices also end in a message timestamp, but have no authored body.
          if (!event.externalId.startsWith('msg:')) continue;
          const channel =
            typeof event.payload.channel === 'string'
              ? (folders.get(event.payload.channel) ?? event.payload.channel)
              : event.payload.channel;
          const instant = Date.parse(event.occurredAt);
          if (!Number.isFinite(instant)) continue;
          // Export day boundaries can differ from UTC. Prefer the UTC day,
          // then look one day either side, always matching the exact Slack ts.
          for (const offset of [0, -1, 1]) {
            const day = new Date(instant + offset * 86400000).toISOString().slice(0, 10);
            const file = archive.files.find(
              (f) =>
                f.channel === channel &&
                f.day === day &&
                (f.kind === 'messages' || (ctx.config.includeDms && f.kind === 'dm')),
            );
            if (!file) continue;
            let rows = cache.get(file.name);
            if (!rows) {
              const raw = await archive.readJson<unknown>(file.name);
              rows = Array.isArray(raw)
                ? raw
                : Array.isArray((raw as { messages?: unknown })?.messages)
                  ? (raw as { messages: unknown[] }).messages
                  : [];
              cache.set(file.name, rows);
            }
            const ts = event.externalId.split(':').at(-1);
            const message = rows.find(
              (m): m is { text?: unknown } =>
                m !== null &&
                typeof m === 'object' &&
                'ts' in m &&
                (typeof m.ts === 'string' || typeof m.ts === 'number') &&
                String(m.ts) === ts,
            );
            if (!message) continue;
            const body = transientBody(message.text).body;
            if (body) bodies.set(event.externalId, body);
            break;
          }
        }
      } finally {
        await archive.close();
      }
      return bodies;
    },
    async verify(ctx): Promise<VerifyResult> {
      if (ctx.config.browserUpload)
        return {
          ok: true,
          message: 'Ready for a Slack ZIP upload.',
          details: { browserUpload: true, configuredTeamId: ctx.config.teamId ?? null },
        };
      try {
        const d = await discover(ctx);
        // Zero emails is the normal case, not a broken archive, so this stays
        // `ok: true` — the same posture as the API connector's missing-scope
        // warning. The message shouts because the consequence is silent: a
        // review queue that never empties, blamed on the matcher's weights.
        const noEmails = d.people > 0 && d.peopleWithEmail === 0;
        // The pin, as the API connector does it: the hint is the command, with
        // this connection and this workspace id already in it (ADR 0019), not a
        // description of one. Unpinned, this export and the `slack` connection
        // of the same workspace read as two populations and a same-name pair
        // across them takes the cross-population waiver.
        //
        // It says *check* the `slack` connection rather than "set this id on
        // it". A `teamId` on the API connection is not only a population name:
        // `isExternalAccount` reads it, and an id that is not the token's own
        // marks every member of the workspace external and their addresses
        // unverified, which is the deterministic tier gone. That connection's
        // own `verify` reads the id off `auth.test`, which cannot be wrong; a
        // plurality vote over an archive can be, on an Enterprise Grid export
        // or one dominated by a shared channel's guests.
        //
        // And an archive that names no workspace says so. It is the ordinary
        // state of an export old enough to predate `team_id`, but the
        // consequence without a manual pin — this connection and the API one
        // stay two populations — is invisible. A stored pin must be acknowledged
        // without claiming the archive verified it.
        //
        // A vote nobody won says *that*, with the runners-up: the archive holds
        // two populations, and the operator is the only one who
        // can say which of them this connection is meant to be.
        const team = d.team;
        const runnersUp = team.candidates
          .slice(0, 3)
          .map((c) => `${c.teamId} ${c.votes}/${team.total}`)
          .join(', ');
        const unverifiedPin = `configured teamId ${ctx.config.teamId} is retained but cannot be verified from this archive`;
        const inconclusive =
          `; no team_id holds ${Math.round(TEAM_ID_MAJORITY * 100)}% of this archive's people ` +
          `who name a team (${runnersUp}), so it cannot be pinned from the archive alone: it may be an ` +
          "Enterprise Grid export or an archive dominated by another workspace's guests. " +
          (ctx.config.teamId === undefined
            ? 'Pin it by hand if you know which workspace it is, and leave it unpinned if you do not'
            : unverifiedPin);
        // A stored id the archive contradicts has no reading in which it is
        // right: the archive says it is an export of Y, and the
        // connection says X. It costs a wrong population — the same-source
        // penalty applied where it does not belong, the email cap counted
        // jointly with somebody else's workspace — so `verify` fails on it and
        // names the command that fixes it, rather than printing a warning under
        // an `ok: true` nobody reads twice.
        const contradiction =
          team.teamId !== null &&
          ctx.config.teamId !== undefined &&
          ctx.config.teamId !== team.teamId
            ? `this connection's teamId is ${ctx.config.teamId} but the archive's people belong ` +
              `to ${team.teamId}: one of the two is wrong, and until it is fixed this connection ` +
              'names a population it is not in. Fix the pin — run: ocmgr connection update ' +
              `${ctx.connectionId} --config '{"teamId":"${team.teamId}"}' — or point this ` +
              'connection at the export of ' +
              `${ctx.config.teamId}`
            : null;
        const pin =
          team.teamId === null
            ? team.candidates.length > 0
              ? inconclusive
              : ctx.config.teamId !== undefined
                ? `; the people in this archive carry no team_id; ${unverifiedPin}`
                : d.people > 0
                  ? '; the people in this archive carry no team_id, so it cannot be pinned from the archive alone: without a manual pin it stays its own population, and a same-name pair across it and the `slack` connection takes the cross-population waiver instead of paying the same-source penalty'
                  : ''
            : ctx.config.teamId === undefined
              ? `; this archive is an export of ${team.teamId} — run: ocmgr connection update ${ctx.connectionId} --config '{"teamId":"${team.teamId}"}' (then check the \`slack\` connection for this workspace reports the same id, and the matcher treats the two as one workspace read twice rather than two)`
              : '';
        const details = {
          teamId: team.teamId,
          configuredTeamId: ctx.config.teamId ?? null,
          teamIdMatches:
            ctx.config.teamId === undefined || team.teamId === null
              ? null
              : ctx.config.teamId === team.teamId,
          /** The vote behind `teamId`, winner first. */
          teamIdVotes: team.candidates,
          /** People who named any team: the denominator of the winner's share. */
          teamIdVoters: team.total,
          teamIdMajority: TEAM_ID_MAJORITY,
          users: d.users,
          people: d.people,
          peopleWithEmail: d.peopleWithEmail,
          emails: d.peopleWithEmail > 0,
          channels: d.channels.length,
          files: d.files,
          dmFiles: d.dmFiles,
          ...(noEmails ? { warning: NO_EMAILS_WARNING } : {}),
        };
        if (contradiction !== null) return { ok: false, message: contradiction, details };
        return {
          ok: true,
          message:
            `${d.people} people, ${d.channels.length} channels, ${d.files} files` +
            (d.dmFiles > 0 && !ctx.config.includeDms
              ? `; ${d.dmFiles} DM day files will be skipped`
              : '') +
            pin +
            (noEmails ? `; ${NO_EMAILS_WARNING}` : ''),
          details,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          details: {},
        };
      }
    },

    discover,

    async backfill(ctx, cursor): Promise<BackfillPage<SlackExportCursor>> {
      const archive = await open(exportPath(ctx.config));
      try {
        const files = archive.files;
        if (cursor?.total !== undefined && cursor.total !== files.length) {
          throw new ConnectorCheckpointError(
            `The archive has ${files.length} files but the cursor was minted against ` +
              `${cursor.total}: the archive changed under a running backfill. Restart the run ` +
              '(`--cursor null`) rather than resuming, which would skip or repeat files.',
          );
        }
        const start = Math.min(cursor?.fileIndex ?? 0, files.length);
        const scope = createHash('sha256')
          .update(
            JSON.stringify({
              archive: archive.binding,
              files,
              includeDeleted: ctx.config.includeDeleted,
              includeDms: ctx.config.includeDms,
              teamId: ctx.config.teamId ?? null,
            }),
          )
          .digest('hex');
        if (
          cursor &&
          ((cursor.scope === undefined && cursor.fileIndex > 0) ||
            (cursor.scope !== undefined && cursor.scope !== scope))
        )
          throw new ConnectorCheckpointError(
            'Slack export archive or import settings changed, or checkpoint is unscoped; restart with --cursor null',
          );
        const end = Math.min(start + ctx.config.filesPerPage, files.length);
        const fragments: IdentityFragment[] = [];
        const activities: ActivityEvent[] = [];
        const stats: Record<string, number> = {
          files: end - start,
          users: 0,
          skippedUsers: 0,
          deactivatedUsers: 0,
          messages: 0,
          joins: 0,
          reactions: 0,
          skippedMessages: 0,
          malformedMessages: 0,
          skippedDmFiles: 0,
          unreadableFiles: 0,
        };
        const bump = (key: string, by = 1): void => {
          stats[key] = (stats[key] ?? 0) + by;
        };
        let ids: Map<string, string> | undefined;
        const publicFolders = new Set<string>();
        for (const manifest of archive.files.filter(
          (f) =>
            (f.kind === 'channels' && f.name.endsWith('/channels.json')) ||
            f.name === 'channels.json',
        )) {
          const rows = await archive.readJson<unknown>(manifest.name);
          if (Array.isArray(rows))
            for (const row of rows) {
              if (
                typeof row?.name === 'string' &&
                row.is_private !== true &&
                row.is_im !== true &&
                row.is_mpim !== true
              )
                publicFolders.add(row.name);
            }
        }
        let roster: ReturnType<typeof archiveRoster> | undefined;
        let nonPersonAccounts: BackfillPage['nonPersonAccounts'];
        for (let i = start; i < end; i += 1) {
          const file = files[i];
          if (file === undefined) break;
          if (file.kind === 'dm' && !ctx.config.includeDms) {
            bump('skippedDmFiles');
            continue;
          }
          if (file.kind !== 'users' && file.kind !== 'messages' && file.kind !== 'dm') continue;
          // Outside the day-file `try`, and fatal: with no list of users to read,
          // stepping over or carrying on would import every bot as a person. A
          // real archive always has this file (`openExport` requires it) and the
          // users page below already refuses one that is not an array.
          if (file.kind !== 'users' && !roster) {
            const usersFile = files.find((f) => f.kind === 'users');
            if (usersFile === undefined)
              throw new Error('This archive has no users.json, so its bots cannot be identified');
            const rows = await archive.readJson<unknown>(usersFile.name);
            if (!Array.isArray(rows)) throw new Error(`${usersFile.name} is not an array of users`);
            roster = archiveRoster(rows);
          }
          try {
            if (file.kind === 'users') {
              const rows = await archive.readJson<unknown>(file.name);
              // A malformed users.json is worth failing on: it is one file, and
              // without it the run has no identities at all.
              if (!Array.isArray(rows)) {
                throw new Error(`${file.name} is not an array of users`);
              }
              nonPersonAccounts = { ...botAndPersonIds(rows), observedAt: ctx.now() };
              roster = archiveRoster(rows, nonPersonAccounts.people);
              // The same verified-email decision the API path applies
              // (`emailVerification`): a compliance export carries addresses,
              // and somebody else's Slack Connect member, an invitation nobody
              // accepted or a role mailbox must not arrive `verified: true` and
              // auto-link at 0.99. The pin decides whose workspace this is;
              // unpinned, the archive's own majority does.
              const teamId =
                ctx.config.teamId ??
                teamIdTally(rows.filter((r): r is SlackUser => typeof r === 'object' && r !== null))
                  .teamId;
              for (const row of rows) {
                const u = row as SlackUser;
                if (typeof row !== 'object' || row === null || !isPerson(u)) {
                  bump('skippedUsers');
                  continue;
                }
                if (u.deleted === true && !ctx.config.includeDeleted) {
                  bump('skippedUsers');
                  continue;
                }
                fragments.push(...apiUserFragments(ctx, u, teamId === null ? {} : { teamId }));
                const deactivated = deactivationActivity(ctx, u);
                if (deactivated !== null) {
                  activities.push(deactivated);
                  bump('deactivatedUsers');
                }
                bump('users');
              }
            } else {
              const messages = await archive.readJson<SlackMessage[]>(file.name);
              ids ??= await channelIds(archive);
              const folder = file.channel as string;
              const id = ids.get(folder) ?? folder;
              const parsed = parseMessages(ctx, id, messages, {
                networkPublic: file.kind === 'messages' && publicFolders.has(file.channel ?? ''),
                storeMessageText: ctx.config.storeMessageText,
                ref: `#${folder}`,
                // Carry the folder-name key so the engine recognises a row
                // imported under it rather than adding a copy.
                ...(id !== folder ? { previousChannel: folder } : {}),
                ...roster,
              });
              fragments.push(...parsed.fragments);
              activities.push(...parsed.activities);
              bump('messages', parsed.stats.messages);
              bump('joins', parsed.stats.joins);
              bump('reactions', parsed.stats.reactions);
              bump('skippedMessages', parsed.stats.skipped);
              bump('malformedMessages', parsed.stats.malformed);
            }
          } catch (err) {
            if (file.kind === 'users') throw err;
            // One unreadable day file out of thousands must not strand the
            // whole import: the cursor would come back to it on every retry.
            bump('unreadableFiles');
            ctx.log?.('slack-export: skipping unreadable file', {
              file: file.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        await archive.assertUnchanged();
        return {
          fragments,
          activities,
          nextCursor: end < files.length ? { fileIndex: end, total: files.length, scope } : null,
          stats,
          ...(nonPersonAccounts ? { nonPersonAccounts } : {}),
        };
      } finally {
        await archive.close();
      }
    },
  };
}

export const slackExportConnector = createSlackExportConnector();
