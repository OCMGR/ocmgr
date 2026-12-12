/** Closed permalink shapes: no slugs, user names, free text, queries or credentials. */
export function safeNetworkRef(source: string, ref: string | null): string | null {
  if (!ref) return null;
  // Exact raw matching avoids URL normalisation concealing encoded personal data.
  if (source === 'discord' && /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/.test(ref))
    return ref;
  if (
    source === 'stackoverflow' &&
    /^https:\/\/stackoverflow\.com\/(?:questions|a|q)\/\d+(?:#(?:\d+|comment\d+_\d+))?$/.test(ref)
  )
    return ref;
  // Other providers use arbitrary hostnames, slugs, usernames or query strings.
  // Their internal activity UUID is the safe reference until a shape is reviewed.
  return null;
}
