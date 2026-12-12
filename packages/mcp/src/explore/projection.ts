/** Only own JSON fields can be selected. Paths never read prototypes or add values. */
export function project(value: unknown, paths: readonly string[]): unknown {
  interface Node {
    all: boolean;
    children: Map<string, Node>;
  }
  const root: Node = { all: false, children: new Map() };
  for (const path of paths) {
    let node = root;
    for (const key of path.split('.')) {
      let child = node.children.get(key);
      if (!child) {
        child = { all: false, children: new Map() };
        node.children.set(key, child);
      }
      node = child;
    }
    node.all = true;
  }
  const walk = (v: unknown, node: Node): unknown => {
    if (node.all) return v;
    if (Array.isArray(v))
      return v.map((item) => walk(item, node)).filter((item) => item !== undefined);
    if (v === null || typeof v !== 'object') return undefined;
    return Object.fromEntries(
      Object.entries(v)
        .filter(([key]) => node.children.has(key))
        .map(([key, child]) => [key, walk(child, node.children.get(key) as Node)])
        .filter(([, child]) => child !== undefined),
    );
  };
  return walk(value, root) ?? null;
}
