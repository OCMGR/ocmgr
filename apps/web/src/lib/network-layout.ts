/** Deterministic bounded force layout; metrics are computed by the API, never from this display subset. */
export function networkLayout(
  ids: readonly string[],
  edges: readonly { source: string; target: string }[],
  { width = 800, height = 480 } = {},
) {
  const points = ids.map((id, i) => ({
    id,
    x: width / 2 + (width / 4) * Math.cos((i * 2 * Math.PI) / Math.max(1, ids.length)),
    y: height / 2 + ((height * 170) / 480) * Math.sin((i * 2 * Math.PI) / Math.max(1, ids.length)),
  }));
  const byId = new Map(points.map((p) => [p.id, p]));
  // Topology stays fixed for the simulation. Resolve IDs once and reuse
  // the force vectors for all 120 steps, preserving edge and pair order.
  const nodes = points.map((point) => ({ point, x: 0, y: 0 }));
  const lookup = new Map(nodes.map((node) => [node.point.id, node]));
  const springs = [];
  for (const edge of edges) {
    const a = lookup.get(edge.source);
    const b = lookup.get(edge.target);
    if (a && b) springs.push({ a, b });
  }
  for (let step = 0; step < 120; step++) {
    for (const f of nodes) {
      f.x = (width / 2 - f.point.x) * 0.008;
      f.y = (height / 2 - f.point.y) * 0.008;
    }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (!a) continue;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        if (!b) continue;
        const dx = a.point.x - b.point.x;
        const dy = a.point.y - b.point.y;
        const distance = Math.max(1, dx * dx + dy * dy);
        const x = (dx * 160) / distance;
        const y = (dy * 160) / distance;
        a.x += x;
        a.y += y;
        b.x -= x;
        b.y -= y;
      }
    }
    for (const { a, b } of springs) {
      const x = (b.point.x - a.point.x) * 0.008;
      const y = (b.point.y - a.point.y) * 0.008;
      a.x += x;
      a.y += y;
      b.x -= x;
      b.y -= y;
    }
    for (const f of nodes) {
      f.point.x += Math.max(-5, Math.min(5, f.x));
      f.point.y += Math.max(-5, Math.min(5, f.y));
    }
  }
  // Fit the settled layout as a whole. Clamping every simulation step piles
  // unrelated nodes against the same edge and makes them impossible to select.
  if (points.length) {
    const minX = Math.min(...points.map((p) => p.x));
    const maxX = Math.max(...points.map((p) => p.x));
    const minY = Math.min(...points.map((p) => p.y));
    const maxY = Math.max(...points.map((p) => p.y));
    const scale = Math.min(
      (width - 100) / Math.max(1, maxX - minX),
      (height - 100) / Math.max(1, maxY - minY),
      2.5,
    );
    for (const p of points) {
      p.x = width / 2 + (p.x - (minX + maxX) / 2) * scale;
      p.y = height / 2 + (p.y - (minY + maxY) / 2) * scale;
    }
  }
  return byId;
}

/** Place the most useful labels first; omit a label rather than overlap it. */
export function networkLabels(
  nodes: readonly { memberId: string; name: string }[],
  positions: ReadonlyMap<string, { x: number; y: number }>,
) {
  const boxes: { left: number; top: number; width: number; height: number }[] = [];
  const labels = new Map<string, { x: number; y: number; anchor: 'start' | 'end' }>();
  for (const node of nodes) {
    const p = positions.get(node.memberId);
    if (!p) continue;
    const width = Math.min(24, node.name.length) * 7;
    const candidates = [
      { left: p.x + 20, top: p.y - 10, anchor: 'start' as const },
      { left: p.x - 20 - width, top: p.y - 10, anchor: 'end' as const },
      { left: p.x - width / 2, top: p.y - 34, anchor: 'start' as const },
      { left: p.x - width / 2, top: p.y + 20, anchor: 'start' as const },
    ];
    const available = candidates.filter(
      (box) =>
        box.left >= 8 &&
        box.left + width <= 792 &&
        box.top >= 8 &&
        box.top + 18 <= 472 &&
        !boxes.some(
          (other) =>
            box.left < other.left + other.width + 6 &&
            box.left + width + 6 > other.left &&
            box.top < other.top + other.height + 4 &&
            box.top + 22 > other.top,
        ),
    );
    // Prefer clear space around other nodes as well as around other labels.
    const candidate =
      available.find(
        (box) =>
          ![...positions.entries()].some(
            ([id, point]) =>
              id !== node.memberId &&
              point.x + 14 > box.left &&
              point.x - 14 < box.left + width &&
              point.y + 14 > box.top &&
              point.y - 14 < box.top + 18,
          ),
      ) ?? available[0];
    if (!candidate) continue;
    boxes.push({ ...candidate, width, height: 18 });
    labels.set(node.memberId, {
      x: candidate.anchor === 'end' ? candidate.left + width : candidate.left,
      y: candidate.top + 14,
      anchor: candidate.anchor,
    });
  }
  return labels;
}
