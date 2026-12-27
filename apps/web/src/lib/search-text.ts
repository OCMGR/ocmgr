/**
 * A free-text or id parameter, kept as typed text. `parseSearch` preserves
 * numeric strings; booleans such as `?q=true` still need converting back to
 * text before a screen calls `.trim()`. Arrays and objects are not text-box
 * values, and an empty or blank value says nothing.
 */
export function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  return undefined;
}

// In free-text filters, ?q=null names the literal word. Keep null out of
// navigation IDs and leave structured filters to their own parser.
export function filterText(value: unknown) {
  return value === null ? 'null' : text(value);
}
