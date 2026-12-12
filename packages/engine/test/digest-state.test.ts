import { describe, expect, it, vi } from 'vitest';
import type { DigestRuntime } from '../src/digest.js';
import { DigestInput, DigestOutput, digestPeriods, digestText, getDigest } from '../src/digest.js';

describe('closed UTC digest periods', () => {
  it.each([
    ['week', '2026-10-21T12:34:00Z', '2026-10-12', '2026-10-19', '2026-10-05'],
    ['week', '2026-10-19T00:00:00Z', '2026-10-12', '2026-10-19', '2026-10-05'],
    ['week', '2026-01-01T00:00:00Z', '2025-12-22', '2025-12-29', '2025-12-15'],
    ['28d', '2024-03-01T23:59:59Z', '2024-02-02', '2024-03-01', '2024-01-05'],
    ['quarter', '2026-10-21T12:00:00Z', '2026-07-01', '2026-10-01', '2026-04-01'],
    ['quarter', '2026-01-01T00:00:00Z', '2025-10-01', '2026-01-01', '2025-07-01'],
  ] as const)('%s at %s', (kind, at, start, end, previous) => {
    const result = digestPeriods(kind, new Date(at));
    const instant = (day: string) => `${day}T00:00:00.000Z`;
    expect(result).toEqual({
      period: { kind, start: instant(start), end: instant(end) },
      previous: { start: instant(previous), end: instant(start) },
    });
  });
  it('refuses empty sections and unknown input', () => {
    expect(DigestInput.parse({})).toEqual({ period: 'week', format: 'json' });
    expect(DigestInput.safeParse({ sections: [] }).success).toBe(false);
    expect(DigestInput.safeParse({ team: true }).success).toBe(false);
  });
  it('isolates failing reads, redacts their messages, and omits KPI work for the sidebar', async () => {
    let calls = 0;
    const runtime: DigestRuntime = {
      run: async () => {
        if (calls++ === 0) return 0 as never;
        throw new Error('secret@example.org private SQL parameters');
      },
      connections: vi.fn().mockRejectedValue(new Error('provider credentials')),
    };
    const result = DigestOutput.parse(
      await getDigest(runtime, { sections: ['needs_you'], format: 'text' }),
    );
    expect(result.needs_you?.open).toBe(0);
    expect(result.needs_you?.items).toHaveLength(5);
    expect(result.needs_you?.items.every((i) => 'error' in i && !i.open)).toBe(true);
    expect(result.kpis).toBeUndefined();
    expect(runtime.connections).toHaveBeenCalledExactlyOnceWith(expect.any(Date), {
      counts: false,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /secret@|private SQL|provider credentials|caught up|Nothing needs you/,
    );
    expect(result.text).toContain('checks incomplete');
  });
});

describe('unanswered digest display', () => {
  it.each([
    [99, false, '99'],
    [100, true, '99+'],
  ] as const)('renders %i with capped=%s', (count, capped, label) => {
    const digest = DigestOutput.parse({
      as_of: '2026-10-21T12:00:00Z',
      ...digestPeriods('week', new Date('2026-10-21T12:00:00Z')),
      team_excluded: 0,
      needs_you: {
        open: 1,
        items: [
          {
            kind: 'unanswered',
            open: true,
            count,
            capped,
            window_days: 90,
            reply_sla_hours: 24,
            by_source: { github: count },
            oldest: null,
          },
        ],
      },
    });
    expect(digestText(digest)).toContain(`${label} unanswered questions past 24 h (last 90 days)`);
  });
});
