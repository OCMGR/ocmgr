import { expect } from 'vitest';

/** The length of the substring that counts as a body having leaked. */
const WINDOW = 12;

/** Assert only booleans so a failing privacy check cannot print a message body. */
export function assertTransientPrivacy(input: unknown): void {
  const pages = Array.isArray(input) ? input : [input];
  for (const value of pages) {
    if (value === null || typeof value !== 'object') continue;
    const page = value as Record<string, unknown>;
    if (!Array.isArray(page.activities)) continue;
    const bodies: string[] = [];
    let bodiesNormalised = true;
    let payloadsClean = true;
    const activities = page.activities.map((raw: Record<string, unknown>) => {
      const { body, ...metadata } = raw;
      if (typeof body === 'string') {
        bodiesNormalised &&= body.length <= 4000 && body === body.replace(/\s+/gu, ' ').trim();
        bodies.push(body);
      }
      payloadsClean &&= !/"(?:body|text|raw|content|message)":/i.test(JSON.stringify(raw.payload));
      return metadata;
    });
    expect(bodiesNormalised).toBe(true);
    expect(payloadsClean).toBe(true);
    // ADR 0007 permits structured weak references extracted from a message.
    // They are matching evidence, not prose.
    const fragments = Array.isArray(page.fragments)
      ? page.fragments.filter((f: Record<string, unknown>) => f.field !== 'xref_mention')
      : page.fragments;
    const persisted = JSON.stringify({ ...page, fragments, activities });
    // No WINDOW-long run of any body may appear in what is persisted. Every
    // window of every body goes in one set and `persisted` is walked once,
    // which is the same question as asking `persisted.includes` of each window
    // but linear in the page rather than in bodies × page.
    const windows = new Set<string>();
    for (const value of bodies) {
      const body = value.replace(/<[^>]*>|https?:\/\/\S+|[\w.+-]+@[\w.-]+/g, ' ');
      for (let n = 0; n <= body.length - WINDOW; n++) windows.add(body.slice(n, n + WINDOW));
    }
    let leaked = false;
    if (windows.size > 0)
      for (let n = 0; n <= persisted.length - WINDOW && !leaked; n++)
        leaked = windows.has(persisted.slice(n, n + WINDOW));
    expect(leaked).toBe(false);
  }
}
