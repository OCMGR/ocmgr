import type { WorkspaceMember } from '../api/auth.js';

/**
 * The text a mention inserts and the picker shows. Edits resolve mentions from
 * the text alone (`detectMentions` in `@ocmgr/auth`), so a teammate with no
 * usable display name is mentioned by address, never by a generic label.
 */
export function mentionLabel(person: WorkspaceMember) {
  const name = person.user?.name;
  return name?.trim() ? name : person.user?.email;
}
