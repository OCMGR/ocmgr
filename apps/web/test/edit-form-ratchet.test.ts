import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = join(fileURLToPath(import.meta.url), '../../src/screens');

function patterns(text: string) {
  const hits: string[] = [];
  // A local override falling back to a server field, including a sparse draft map.
  for (const [, field, setter] of text.matchAll(/\bconst\s+\[(\w+),\s*(\w+)\]\s*=\s*useState\b/g)) {
    if (
      new RegExp(
        `(?<![.\\w])${field}(?:\\?*\\.\\w+|\\[[^\\]\\n]+\\])?\\s*\\?\\?\\s*(?:saved|initial|base|\\w+\\??\\.data|(?:data|config|settings|record|source)\\??\\.)`,
      ).test(text)
    )
      hits.push(`override ${field}`);
    // Require the setter to belong to useState and be called directly by the effect.
    for (const [effect] of text.matchAll(
      /useEffect\(\s*\(\)\s*=>\s*[\s\S]*?\n?\s*\}?,\s*\[[^\]]*\]\);/g,
    )) {
      if (
        new RegExp(
          `\\b${setter}\\(\\s*(?:\\w+\\??\\.data|data\\??\\.|saved\\??\\.|initial\\??\\.)`,
        ).test(effect)
      )
        hits.push(`copy ${field}`);
    }
  }
  for (const [comparison] of text.matchAll(
    /\b\w+\.(?:base|from)\s*[!=]==?\s*(?:saved|latest|current|initial|\w+\??\.)/g,
  ))
    hits.push(comparison);
  return hits;
}

it('recognises the removed useDraftField implementation', () => {
  const removed = `
  const [draft, setDraft] = useState<{ base: T; value: T }>();
  const dirty = draft !== undefined && draft.value !== saved;
  useEffect(() => {
    if (draft && draft.value === saved) setDraft(undefined);
  }, [draft, saved]);
  return {
    value: draft?.value ?? saved,
    dirty,
    conflict: dirty && draft.base !== saved,
    setValue: (value: T) =>
      setDraft(value === saved ? undefined : { base: draft?.base ?? saved, value }),
    reset: () => setDraft(undefined),
  };`;
  expect(patterns(removed)).toEqual(['override draft', 'draft.base !== saved']);
});

it('detects a query copied to the draft in an effect', () => {
  expect(
    patterns(`
    const [name, setName] = useState('');
    useEffect(() => {
      if (profile.data) setName(profile.data.name);
    }, [profile.data]);
  `),
  ).toEqual(['copy name']);
});

it('uses useEditForm for screen drafts', () => {
  const found = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .flatMap((file) =>
      patterns(readFileSync(join(root, file), 'utf8')).map((hit) => `${file} ${hit}`),
    );
  expect(found.sort()).toEqual([
    'CommunityPulse.tsx override frozen', // Pausing the dashboard freezes its read-only snapshot.
    'Network.tsx override coverage', // Initial expansion of a disclosure when the graph is empty.
  ]);
});
