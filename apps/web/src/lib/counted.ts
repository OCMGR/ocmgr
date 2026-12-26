/** "1 pair", "2 pairs", "1,204 people": a count and its noun, agreeing at one. */
export function counted(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;
}

export const people = (count: number): string => counted(count, 'person', 'people');
