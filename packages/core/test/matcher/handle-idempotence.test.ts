/**
 * `normaliseHandle` is idempotent.
 *
 * NFKC must precede casefolding: mathematical-alphanumeric and other styled
 * letters have no case mapping of their own. `𝐉𝐚𝐧𝐞𝐃𝐨𝐞` passes through
 * `toLowerCase` unchanged, but NFKC turns it into `JaneDoe`. Folding first
 * would leave capitals until a second pass, making `value_norm`, the
 * `handle_stem` blocking key and the handle signal disagree with plain text.
 */
import { describe, expect, it } from 'vitest';
import { handleStem, normaliseHandle } from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

const STYLED = ['𝐉𝐚𝐧𝐞𝐃𝐨𝐞', '𝑱𝒂𝒏𝒆𝑫𝒐𝒆', 'ℌ𝔞𝔫𝔰', '𝕁𝕒𝕟𝕖', 'Ｊａｎｅ', 'JANE', 'İsmail', 'Ⓙⓐⓝⓔ', 'ﬁona'];

describe('normaliseHandle is idempotent', () => {
  for (const raw of STYLED) {
    it(`normalises ${raw} in one pass`, () => {
      const once = normaliseHandle(raw);
      expect(normaliseHandle(once)).toBe(once);
      expect(once).toBe(once.toLowerCase());
    });
  }

  it('reads styled letters as the plain handle', () => {
    expect(normaliseHandle('𝐉𝐚𝐧𝐞𝐃𝐨𝐞')).toBe('janedoe');
    expect(handleStem('𝐉𝐚𝐧𝐞𝐃𝐨𝐞')).toBe('janedoe');
    const r = scorePair(
      ident('a', 'slack', [['handle', '𝐉𝐚𝐧𝐞𝐃𝐨𝐞']]),
      ident('b', 'github', [['handle', 'janedoe']]),
    );
    expect(r.signals.find((s) => s.signal === 'handle')?.variant).toBe('equal');
  });
});
