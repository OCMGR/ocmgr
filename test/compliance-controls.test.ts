import { describe, expect, it } from 'vitest';
import { localLinks, markdownFiles, markdownRows, missingLinks } from './compliance-helpers.js';
import { read } from './workspace.js';

const path = 'docs/compliance/controls.md';
const rows = markdownRows(path);
const indexed = new Set(
  [...read('docs/decisions/README.md').matchAll(/^\| (\d{4}) \|/gm)].map((m) => m[1]),
);

describe('compliance controls', () => {
  it('uses valid TSC and 2022 Annex A references with nonempty evidence', () => {
    expect(rows.length).toBeGreaterThan(40);
    for (const row of rows) {
      expect(row).toHaveLength(5);
      const [tsc = '', iso = '', control = '', status = '', evidence = ''] = row;
      expect(control.length).toBeGreaterThan(0);
      expect(['repository', 'policy (owner)']).toContain(status);
      expect(evidence.length).toBeGreaterThan(0);
      for (const ref of tsc.split(', '))
        expect(ref).toMatch(/^(CC[1-9]|A1|C1|PI1|P[1-8])\.[1-9]\d*$/);
      for (const ref of iso.split(', ')) {
        // A requirement with no Annex A control cites the standard's body
        // instead — risk assessment is clause 6.1.2, not a control — so the
        // body's numbered clauses (4 to 10) are the other accepted spelling.
        const clause = /^Clause ([4-9]|10)(\.\d+){1,2}$/.exec(ref);
        if (clause !== null) continue;
        const match = /^A\.([5-8])\.(\d+)$/.exec(ref);
        expect(match, ref).not.toBeNull();
        const limits: Record<string, number> = { '5': 37, '6': 8, '7': 14, '8': 34 };
        expect(Number(match?.[2])).toBeGreaterThan(0);
        expect(Number(match?.[2])).toBeLessThanOrEqual(limits[match?.[1] ?? ''] ?? 0);
      }
      expect(localLinks(evidence, path).length, control).toBeGreaterThan(0);
      expect(missingLinks(evidence, path), control).toEqual([]);
      if (status === 'policy (owner)') expect(evidence).toMatch(/\]\(policies\/[^)]+\.md\)/);
    }
  });

  it('resolves all compliance links and ADR references, including policy skeletons', () => {
    for (const file of markdownFiles('docs/compliance')) {
      const source = read(file);
      expect(missingLinks(source, file), file).toEqual([]);
      for (const m of source.matchAll(/(?:ADR\s+|decisions\/)(\d{4})/g)) {
        expect(indexed.has(m[1]), `${file}: ADR ${m[1]}`).toBe(true);
      }
    }
    const matrix = read(path);
    for (const policy of markdownFiles('docs/compliance/policies')) {
      expect(localLinks(matrix, path), policy).toContain(policy);
      expect(read(policy)).toContain('TODO(owner):');
    }
  });
});
