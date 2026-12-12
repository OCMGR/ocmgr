import { sourceName } from './language.js';

/**
 * The gateway policy's closed field vocabulary (ADR 0047 §5), in the words the
 * Data access tab uses. The engine refuses anything else, so this list and
 * `REFERENCE_FIELDS` in `@ocmgr/core` move together.
 */
export const CONTACT_FIELDS = [
  { field: 'email', label: 'Email' },
  { field: 'email_sha256', label: 'Email hash', note: 'SHA-256' },
  { field: 'email_md5', label: 'Email hash', note: 'MD5' },
  { field: 'phone', label: 'Phone', note: 'one-time only' },
  { field: 'title', label: 'Title' },
  { field: 'name', label: 'Name' },
  { field: 'first_name', label: 'First name' },
  { field: 'last_name', label: 'Last name' },
  { field: 'company', label: 'Company' },
] as const;

export interface FieldOption {
  field: string;
  label: string;
  note?: string;
}

export interface FieldGroup {
  id: 'contact' | 'accounts' | 'custom';
  label: string;
  note?: string;
  options: FieldOption[];
}

/** Per source: its handle and its external id, plus "any source" for each. */
export function accountFields(sources: readonly string[]): FieldOption[] {
  return [
    ...sources.flatMap((source) => [
      { field: `handle.${source}`, label: `${sourceName(source)} handle` },
      { field: `external_id.${source}`, label: `${sourceName(source)} ID` },
    ]),
    { field: 'handle.*', label: 'Handle', note: 'any source' },
    { field: 'external_id.*', label: 'External ID', note: 'any source' },
  ];
}

export function customFields(
  fields: readonly { key: string; name: string; agentVisible: boolean }[],
): FieldOption[] {
  return [
    ...fields.map((f) => ({
      field: `custom.${f.key}`,
      label: f.name,
      ...(f.agentVisible ? {} : { note: 'hidden from agents' }),
    })),
    { field: 'custom.*', label: 'Any custom field' },
  ];
}

export function fieldGroups(
  sources: readonly string[],
  custom: readonly { key: string; name: string; agentVisible: boolean }[],
  selected: readonly string[],
): FieldGroup[] {
  const groups: FieldGroup[] = [
    { id: 'contact', label: 'Contact', options: [...CONTACT_FIELDS] },
    {
      id: 'accounts',
      label: 'Accounts',
      note: 'handles and external IDs per source',
      options: accountFields(sources),
    },
    { id: 'custom', label: 'Custom fields', options: customFields(custom) },
  ];
  // A field already in the policy is shown even when its source or custom
  // field is gone, so saving never drops it silently.
  const known = new Set(groups.flatMap((g) => g.options.map((o) => o.field)));
  for (const field of selected) {
    if (known.has(field)) continue;
    const group = field.startsWith('custom.') ? groups[2] : groups[1];
    group?.options.push({ field, label: fieldLabel(field) });
  }
  return groups;
}

/** "Email", "GitHub handle", "Plan tier": one field in a sentence or a chip. */
export function fieldLabel(field: string, custom?: ReadonlyMap<string, string>): string {
  const contact = CONTACT_FIELDS.find((f) => f.field === field);
  if (contact) return 'note' in contact ? `${contact.label} ${contact.note}` : contact.label;
  if (field === 'ephemeral') return 'One-time reference';
  const [kind, rest = ''] = field.split(/\.(.*)/s);
  if (kind === 'custom') return rest === '*' ? 'Any custom field' : (custom?.get(rest) ?? rest);
  if (kind === 'handle') return rest === '*' ? 'Any handle' : `${sourceName(rest)} handle`;
  if (kind === 'external_id') return rest === '*' ? 'Any external ID' : `${sourceName(rest)} ID`;
  return field;
}

/** One chip per field in a policy: short labels for a row, never a sentence. */
export function chipLabel(field: string, custom?: ReadonlyMap<string, string>): string {
  if (field === 'email_sha256') return 'Email SHA-256';
  if (field === 'email_md5') return 'Email MD5';
  if (field === 'phone') return 'Phone';
  if (field === 'ephemeral.email') return 'Unknown email';
  if (field === 'ephemeral.phone') return 'Unknown phone';
  return fieldLabel(field, custom);
}
