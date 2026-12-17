import { and, eq } from 'drizzle-orm';
import { createAuthPool, type OcmgrAuth } from './config.js';
import { createMailer, type Mailer, type MailerOptions } from './mailer.js';
import { listWorkspaceMembers } from './session.js';

type Recipient = { userId: string; email: string; name?: string | null };

type PreviousNote = { body: string; mentions: readonly string[] };

/**
 * Who a note body mentions, as `@name` or `@email`, for an edit (which carries
 * no explicit ids the way the composer's `add_note` does).
 *
 * The longest label wins at a position: with teammates "Ada" and "Ada
 * Lovelace", `@Ada Lovelace` mentions the second one only — otherwise an edit
 * would email a person nobody named.
 */
export function detectMentions(
  body: string,
  people: readonly Recipient[],
  previous?: PreviousNote,
): string[] {
  // On equal matches, an exact email wins over another user's display name.
  const labels = people.map(({ userId, email }) => ({ userId, needle: `@${email}` }));
  for (const { userId, name } of people) {
    if (name?.trim()) labels.push({ userId, needle: `@${name}` });
  }
  // Old member notes stored the chosen ID but displayed "@Team member".
  // Keep that binding only on edits with one identifiable unnamed recipient.
  // Never expand the placeholder into an address in the user's note text.
  if (previous && /(?:^|\s)@Team member(?=$|[\s.,!?:;])/.test(previous.body)) {
    const prior = new Set(previous.mentions);
    const unnamed = people.filter((p) => !p.name?.trim() && prior.has(p.userId));
    if (unnamed.length === 1 && unnamed[0]) {
      labels.unshift({ userId: unnamed[0].userId, needle: '@Team member' });
    }
  }
  const hits = new Map<number, { userId: string; length: number }>();
  for (const { userId, needle } of labels) {
    let at = body.indexOf(needle);
    while (at >= 0) {
      const after = body[at + needle.length];
      const bounded =
        (at === 0 || /\s/.test(body[at - 1] ?? '')) &&
        (after === undefined || /[\s.,!?:;]/.test(after));
      const held = hits.get(at);
      if (bounded && (held === undefined || held.length < needle.length))
        hits.set(at, { userId, length: needle.length });
      at = body.indexOf(needle, at + needle.length);
    }
  }
  const mentioned = new Set([...hits.values()].map((hit) => hit.userId));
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
