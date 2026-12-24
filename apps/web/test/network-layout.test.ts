import { describe, expect, it } from 'vitest';
import { networkLabels, networkLayout } from '../src/lib/network-layout.js';

describe('network display layout', () => {
  it('fits a dense graph without piling nodes onto canvas boundaries', () => {
    const ids = Array.from({ length: 100 }, (_, i) => String(i));
    const edges = ids.slice(1).map((id) => ({ source: '0', target: id }));
    const layout = networkLayout(ids, edges);
    expect(layout).toEqual(networkLayout(ids, edges));
    for (const p of layout.values()) {
      expect(p.x).toBeGreaterThan(49.99);
      expect(p.x).toBeLessThan(750.01);
      expect(p.y).toBeGreaterThan(49.99);
      expect(p.y).toBeLessThan(430.01);
    }
    expect(new Set([...layout.values()].map((p) => `${p.x}:${p.y}`)).size).toBe(100);
    expect(networkLayout([], []).size).toBe(0);
    expect(networkLayout(['a'], []).get('a')).toMatchObject({ x: 400, y: 240 });
  });
  it('ignores edges whose other endpoint is outside the display', () => {
    const ids = ['a', 'b', 'c'];
    const edge = { source: 'a', target: 'b' };
    expect(
      networkLayout(ids, [
        edge,
        { source: 'b', target: 'hidden' },
        { source: 'hidden', target: 'c' },
      ]),
    ).toEqual(networkLayout(ids, [edge]));
  });
  it('scales a small graph up while capping magnification', () => {
    const pair = [...networkLayout(['a', 'b'], [{ source: 'a', target: 'b' }]).values()];
    const span = Math.abs((pair[0]?.x ?? 0) - (pair[1]?.x ?? 0));
    // The settled pair spans about 117 units: enlarge it, but stop at 2.5x.
    expect(span).toBeGreaterThan(280);
    expect(span).toBeLessThan(310);
    const ids = Array.from({ length: 6 }, (_, i) => String(i));
    const points = [...networkLayout(ids, []).values()];
    expect(Math.max(...points.map((p) => p.y)) - Math.min(...points.map((p) => p.y))).toBeCloseTo(
      380,
    );
  });
  it('fits the portrait canvas without clamping nodes together', () => {
    const ids = Array.from({ length: 100 }, (_, i) => String(i));
    const edges = ids.slice(1).map((id) => ({ source: '0', target: id }));
    const points = [...networkLayout(ids, edges, { width: 480, height: 640 }).values()];
    for (const point of points) {
      expect(point.x).toBeGreaterThanOrEqual(49.99);
      expect(point.x).toBeLessThanOrEqual(430.01);
      expect(point.y).toBeGreaterThanOrEqual(49.99);
      expect(point.y).toBeLessThanOrEqual(590.01);
    }
    expect(new Set(points.map((p) => `${p.x}:${p.y}`)).size).toBe(100);
  });
  it('keeps long labels inside the canvas and prevents collisions', () => {
    const nodes = ['selected', 'next', 'third', 'last'].map((memberId) => ({
      memberId,
      name: 'A particularly long member name',
    }));
    const positions = new Map(nodes.map((node, i) => [node.memberId, { x: 740 + i, y: 240 }]));
    const labels = networkLabels(nodes, positions);
    expect(labels.has('selected')).toBe(true);
    const boxes = [...labels.values()].map((p) => ({
      left: p.anchor === 'end' ? p.x - 168 : p.x,
      top: p.y - 14,
    }));
    for (const [i, box] of boxes.entries()) {
      expect(box.left).toBeGreaterThanOrEqual(8);
      expect(box.left + 168).toBeLessThanOrEqual(792);
      for (const other of boxes.slice(i + 1)) {
        expect(
          box.left + 168 <= other.left ||
            other.left + 168 <= box.left ||
            box.top + 18 <= other.top ||
            other.top + 18 <= box.top,
        ).toBe(true);
      }
    }
  });
});
