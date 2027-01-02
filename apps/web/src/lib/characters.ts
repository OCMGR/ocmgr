const graphemes =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;

/** Iterate whole graphemes, falling back to code points on older browsers. */
export function* charactersOf(text: string): Generator<string> {
  for (const part of graphemes?.segment(text) ?? text)
    yield typeof part === 'string' ? part : part.segment;
}

/**
 * The first `limit` characters of a name as a person sees them. Cutting a
 * string by length splits an emoji or a rarer Han character into a broken half.
 * Without `Intl.Segmenter` it falls back to code points.
 */
export function firstCharacters(text: string, limit: number): string[] {
  const characters: string[] = [];
  for (const character of charactersOf(text)) {
    characters.push(character);
    if (characters.length === limit) break;
  }
  return characters;
}

/** The initial an avatar shows, or nothing for an empty name. */
export const firstCharacter = (text: string): string => firstCharacters(text, 1)[0] ?? '';
