import { describe, expect, it } from 'vitest';
import { plainEvidence } from '../src/review/Breakdown.js';

describe('evidence lines in plain words (F-members-21)', () => {
  it('drops rarity arithmetic and similarity scores, and explains identical masks', () => {
    expect(
      plainEvidence([
        'name: Sofia Almeida vs Sofia Almeida (jw 0.90)',
        'rarity n=2 → ×0.90',
        'emails differ: s***@example.com vs s***@example.com',
      ]),
    ).toEqual([
      'name: Sofia Almeida vs Sofia Almeida',
      'emails differ: s***@example.com vs s***@example.com (the full addresses differ; Show addresses reveals them)',
    ]);
  });
});
