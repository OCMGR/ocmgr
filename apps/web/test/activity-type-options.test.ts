/**
 * The Type filter is an exact match on the stored word, so the menu may only
 * offer words a connector writes. GitHub's pull request is `pr`; offering
 * `pull_request` would empty the feed.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  eventVerb,
  SOURCE_TYPES,
  typeOptions,
  workspaceSources,
} from '../src/lib/activity-types.js';
import { historyVerb } from '../src/screens/member/contributions.js';

/**
 * The engine's inventory of what each connector writes, read out of its test
 * file: `[source, type, kind]` rows. Pieces store their activity under
 * `generic`, so their rows are the generic menu's.
 */
function engineInventory(): Map<string, Set<string>> {
  const text = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      '../../../packages/engine/test/activity-types.test.ts',
    ),
    'utf8',
  );
  const rows = [
    ...text.matchAll(/\['([^']+)', '([^']+)', '(?:question|contribution|passive|event|other)'\]/g),
  ];
  const by = new Map<string, Set<string>>();
  for (const [, source = '', type = ''] of rows) {
    const kind = source.startsWith('piece:') ? 'generic' : source;
    by.set(kind, new Set([...(by.get(kind) ?? []), type]));
  }
  return by;
}

describe('the activity Type filter', () => {
  it('displays custom activity names that overlap built-in object properties', () => {
    expect(eventVerb('constructor')).toBe('Constructor');
    expect(eventVerb('toString')).toBe('ToString');
    expect(eventVerb('__proto__')).toBe('  proto  ');
    expect(historyVerb('constructor')).toBe('Constructor');
    expect(historyVerb('issue')).toBe('Opened issue');
  });

  it('ignores unfamiliar sources even when they share a name with an object property', () => {
    expect(typeOptions(['constructor', '__proto__'])).toEqual([]);
  });

  it('offers GitHub’s own word for a pull request', () => {
    const github = typeOptions(['github']);
    expect(github).toContainEqual({ value: 'pr', label: 'Opened a pull request' });
    expect(github.map((o) => o.value)).not.toContain('pull_request');
  });

  it('offers no type that only the synthetic fixtures write', () => {
    const every = typeOptions(workspaceSources(undefined)).map((o) => o.value);
    for (const fixtureOnly of ['pull_request', 'thread_reply', 'review', 'topic'])
      expect(every).not.toContain(fixtureOnly);
  });

  it('lists the workspace’s own sources, and names them where a word is shared', () => {
    const options = typeOptions(
      workspaceSources({ identities: { bySource: { discourse: 3, circle: 1 } } }),
    );
    expect(options.find((o) => o.value === 'post_created')?.label).toMatch(
      /^Posted on the forum · Circle, Discourse$/,
    );
    expect(options.map((o) => o.value)).not.toContain('pr');
  });

  /*
   * Reading the engine's inventory keeps every connector's activity types
   * selectable without a second list to maintain.
   */
  it('offers every type the engine inventory says a source writes, and nothing else', () => {
    const inventory = engineInventory();
    expect(inventory.size).toBeGreaterThan(10);
    for (const [source, types] of inventory)
      expect([...(SOURCE_TYPES[source] ?? [])].sort(), source).toEqual([...types].sort());
    expect(Object.keys(SOURCE_TYPES).sort()).toEqual([...inventory.keys()].sort());
  });
});
