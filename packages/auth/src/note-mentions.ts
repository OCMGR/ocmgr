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

// Keep only the longest label at each position, including labels we cannot
// safely resolve. A shorter prefix must not pick up the notification.
function labelsIn(body: string, labels: Iterable<string>): Set<string> {
  const hits = new Map<number, string>();
  for (const needle of labels) {
    let at = body.indexOf(needle);
    while (at >= 0) {
      const after = body[at + needle.length];
      const bounded =
        (at === 0 || /\s/.test(body[at - 1] ?? '')) &&
        (after === undefined || /[\s.,!?:;]/.test(after));
      const held = hits.get(at);
      if (bounded && (held === undefined || held.length < needle.length)) hits.set(at, needle);
      at = body.indexOf(needle, at + needle.length);
    }
  }
  return new Set(hits.values());
}

/**
 * Who a note body mentions, as `@name` or `@email`, for an edit (which carries
 * no explicit ids the way the composer's `add_note` does).
 *
 * The longest label wins at a position: with teammates "Ada" and "Ada
 * Lovelace", `@Ada Lovelace` mentions the second one only — otherwise an edit
 * would email a person nobody named.
 *
 * An unchanged ambiguous label keeps the previously selected recipients.
 * For a new label an exact email wins. A shared name alone identifies nobody.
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
    list.push(candidate);
    labels.set(needle, list);
  };
  for (const { userId, email } of people) add(`@${email}`, { userId, byEmail: true });
  for (const { userId, name, email } of people)
    if (name?.trim() && name !== email) add(`@${name}`, { userId, byEmail: false });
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
  const mentioned = new Set<string>();
  let oldLabels: Set<string> | undefined;
  for (const label of labelsIn(body, labels.keys())) {
    const candidates = labels.get(label);
    if (!candidates?.length) continue;
    if (candidates.length === 1 && candidates[0]) {
      mentioned.add(candidates[0].userId);
      continue;
    }
    // A prior ID alone is insufficient: the author may have replaced a
    // different mention with an address that also happens to be that user's name.
    if (previous) {
      oldLabels ??= labelsIn(previous.body, labels.keys());
      if (oldLabels.has(label)) {
        const kept = candidates.filter((c) => prior.has(c.userId));
        if (kept.length) {
          for (const candidate of kept) mentioned.add(candidate.userId);
          continue;
        }
      }
    }
    const email = candidates.find((c) => c.byEmail);
    if (email) mentioned.add(email.userId);
  }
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
