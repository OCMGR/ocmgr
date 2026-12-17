import { and, eq } from 'drizzle-orm';
import { createAuthPool, type OcmgrAuth } from './config.js';
import { createMailer, type Mailer, type MailerOptions } from './mailer.js';
import { listWorkspaceMembers } from './session.js';

type Recipient = { userId: string; email: string; name?: string | null };

/**
 * The note as it stood before an edit. `legacyPlaceholder` is set for notes the
 * old member profile composer may have written, which displayed a teammate with
 * no name as the literal `@Team member` while storing their id.
 */
type PreviousNote = {
  body: string;
  mentions: readonly string[];
  legacyPlaceholder?: boolean;
};

const LEGACY_PLACEHOLDER = '@Team member';
type Candidate = { userId: string; byEmail: boolean };

/**
 * Who a note body mentions, as `@name` or `@email`, for an edit (which carries
 * no explicit ids the way the composer's `add_note` does).
 *
 * The longest label wins at a position: with teammates "Ada" and "Ada
 * Lovelace", `@Ada Lovelace` mentions the second one only — otherwise an edit
 * would email a person nobody named.
 *
 * A label several teammates answer to (two people called "Alex", or a display
 * name that is somebody else's address) keeps whichever of them the note
 * already mentioned; failing that an exact address wins, and otherwise it
 * mentions nobody rather than guessing who to email.
 */
export function detectMentions(
  body: string,
  people: readonly Recipient[],
  previous?: PreviousNote,
): string[] {
  const prior = new Set(previous?.mentions ?? []);
  const labels = new Map<string, Candidate[]>();
  const add = (needle: string, candidate: Candidate) => {
    const list = labels.get(needle) ?? [];
    if (!list.some((c) => c.userId === candidate.userId)) list.push(candidate);
    labels.set(needle, list);
  };
  for (const { userId, email } of people) add(`@${email}`, { userId, byEmail: true });
  for (const { userId, name } of people)
    if (name?.trim()) add(`@${name}`, { userId, byEmail: false });
  // An old member note's "@Team member" stands for the one unnamed teammate it
  // already mentioned. Keep that binding only when it is unambiguous, never
  // expand it into an address, and otherwise let it mention nobody: not a
  // teammate actually named "Team member", nor one named "Team" by prefix.
  if (previous?.legacyPlaceholder && /(?:^|\s)@Team member(?=$|[\s.,!?:;])/.test(previous.body)) {
    const named = (labels.get(LEGACY_PLACEHOLDER) ?? []).filter((c) => prior.has(c.userId));
    const unnamed = people
      .filter((p) => !p.name?.trim() && prior.has(p.userId))
      .map((p) => ({ userId: p.userId, byEmail: false }));
    const candidates = [...named, ...unnamed];
    labels.set(LEGACY_PLACEHOLDER, candidates.length === 1 ? candidates : []);
  }
  const resolve = (candidates: Candidate[]): string[] => {
    if (candidates.length <= 1) return candidates.map((c) => c.userId);
    const kept = candidates.filter((c) => prior.has(c.userId));
    if (kept.length > 0) return kept.map((c) => c.userId);
    const email = candidates.find((c) => c.byEmail);
    return email ? [email.userId] : [];
  };
  const hits = new Map<number, { userIds: string[]; length: number }>();
  for (const [needle, candidates] of labels) {
    let at = body.indexOf(needle);
    while (at >= 0) {
      const after = body[at + needle.length];
      const bounded =
        (at === 0 || /\s/.test(body[at - 1] ?? '')) &&
        (after === undefined || /[\s.,!?:;]/.test(after));
      const held = hits.get(at);
      if (bounded && (held === undefined || held.length < needle.length))
        hits.set(at, { userIds: resolve(candidates), length: needle.length });
      at = body.indexOf(needle, at + needle.length);
    }
  }
  const mentioned = new Set([...hits.values()].flatMap((hit) => hit.userIds));
  return people.filter((person) => mentioned.has(person.userId)).map((person) => person.userId);
}
function mentionService(
  lookup: () => Promise<Recipient[]>,
  recipientFor: (userId: string) => Promise<Recipient | undefined>,
  mailer: Mailer,
  publicUrl: string,
) {
  return {
    async detect(body: string, previous?: PreviousNote) {
      return detectMentions(body, await lookup(), previous);
    },
    async validate(ids: string[]) {
      const people = await lookup();
      return ids.every((id) => people.some((p) => p.userId === id));
    },
    async notify(input: {
      userId: string;
      noteId: string;
      targetType: 'member' | 'segment' | 'organisation';
      targetId: string;
    }) {
      const recipient = await recipientFor(input.userId);
      if (!recipient) return; // Membership was removed before delivery.
      const path =
        input.targetType === 'member'
          ? `/members/${input.targetId}`
          : input.targetType === 'organisation'
            ? `/organisations/${input.targetId}`
            : `/segments?open=${input.targetId}&tab=notes`;
      const url = new URL(path, publicUrl);
      url.hash = `note-${input.noteId}`;
      await mailer.sendNoteMention({
        email: recipient.email,
        url: url.toString(),
        noteId: input.noteId,
      });
    },
  };
}
export function authNoteMentions(auth: OcmgrAuth, workspaceId: string) {
  const { user, member } = auth.tables;
  return mentionService(
    () => listWorkspaceMembers(auth, workspaceId),
    async (userId) => {
      const [person] = await auth.db
        .select({ userId: user.id, email: user.email, name: user.name })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(and(eq(member.organizationId, workspaceId), eq(member.userId, userId)))
        .limit(1);
      return person;
    },
    auth.mailer,
    auth.publicUrl,
  );
}
export function createNoteMentions(
  databaseUrl: string,
  workspaceId: string,
  options: MailerOptions,
) {
  const pool = createAuthPool(databaseUrl);
  const mailer = createMailer(options);
  return {
    ...mentionService(
      async () =>
        (
          await pool.query<Recipient>(
            'select u.id as "userId", u.email, u.name from auth_member m join auth_user u on u.id=m.user_id where m.organization_id=$1',
            [workspaceId],
          )
        ).rows,
      async (userId) =>
        (
          await pool.query<Recipient>(
            'select u.id as "userId", u.email, u.name from auth_member m join auth_user u on u.id=m.user_id where m.organization_id=$1 and m.user_id=$2 limit 1',
            [workspaceId, userId],
          )
        ).rows[0],
      mailer,
      options.publicUrl,
    ),
    async close() {
      await mailer.close();
      await pool.end();
    },
  };
}
