import { mentionLabelsIn } from '@ocmgr/core/text';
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

/** A longer name or address can rule out a picker selection, never add a recipient. */
export function selectedMentionIds(
  body: string,
  selected: readonly { id: string; label: string }[],
  roster: readonly WorkspaceMember[] = [],
) {
  if (!selected.length) return [];
  const labels = new Set(selected.map((m) => `@${m.label}`));
  for (const { user } of roster) {
    if (user?.name?.trim()) labels.add(`@${user.name}`);
    if (user?.email) labels.add(`@${user.email}`);
  }
  const remaining = mentionLabelsIn(body, labels);
  return selected.filter((m) => remaining.has(`@${m.label}`)).map((m) => m.id);
}
