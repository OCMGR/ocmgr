import { describe, expect, it } from 'vitest';
import { networkBetweenness } from '../src/network.js';

const edge = (source: string, target: string) => ({ source, target });
describe('network betweenness', () => {
  it('identifies the bridge in a chain and ignores repeated directions', () => {
    const scores = networkBetweenness([edge('a', 'b'), edge('b', 'c'), edge('b', 'a')]);
    expect([...scores]).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 0],
    ]);
  });
  it('splits equally short routes and includes disconnected nodes in normalization', () => {
    const scores = networkBetweenness([
      edge('a', 'b'),
      edge('b', 'c'),
      edge('c', 'd'),
      edge('d', 'a'),
      edge('x', 'y'),
    ]);
    for (const id of ['a', 'b', 'c', 'd']) expect(scores.get(id)).toBeCloseTo(0.05);
    expect(scores.get('x')).toBe(0);
    expect(scores.get('y')).toBe(0);
  });
  it('keeps every equal predecessor and resets their counts between sources', () => {
    const spokes = Array.from({ length: 64 }, (_, i) => String(i));
    const scores = networkBetweenness(spokes.flatMap((id) => [edge('a', id), edge('b', id)]));
    // Each hub carries half of all spoke pairs. Each spoke carries 1/64
    // of the hub pair. Normalize by the 65 choose 2 other pairs.
    for (const hub of ['a', 'b']) expect(scores.get(hub)).toBeCloseTo(63 / 130, 12);
    for (const id of spokes) expect(scores.get(id)).toBeCloseTo(1 / (64 * 2080), 12);
  });
  it('has no bridges in a clique or a pair', () => {
    expect([
      ...networkBetweenness([edge('a', 'b'), edge('b', 'c'), edge('c', 'a')]).values(),
    ]).toEqual([0, 0, 0]);
    expect([...networkBetweenness([edge('a', 'b')]).values()]).toEqual([0, 0]);
  });
});
