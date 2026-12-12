/** Pure parsers shared by declarations and the lazy command tree. */
export function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}
