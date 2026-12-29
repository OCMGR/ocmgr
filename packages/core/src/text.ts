export { textPrefix } from './text-prefix.js';

// Keep only the longest label at each position, including labels we cannot
// safely resolve. A shorter prefix must not pick up the notification.
export function mentionLabelsIn(body: string, labels: Iterable<string>): Set<string> {
  const hits = new Map<number, string>();
  for (const needle of labels) {
    if (!needle) continue;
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
