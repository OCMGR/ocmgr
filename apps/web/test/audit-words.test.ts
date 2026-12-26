import { describe, expect, it } from 'vitest';
import { AUDIT_ACTIONS } from '../../../packages/engine/src/audit-actions.js';
import { ACTION_WORDS, actionWords } from '../src/lib/audit-words.js';

describe('History wording', () => {
  it('has words for every action Datum records', () => {
    expect(AUDIT_ACTIONS.filter((action) => ACTION_WORDS[action] === undefined)).toEqual([]);
  });

  it('reads an action it does not know as words', () => {
    expect(actionWords('widget.turned_on')).toBe('widget turned on');
  });
});
