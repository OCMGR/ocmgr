import { expect, it } from 'vitest';
import * as parser from '../src/parse.js';

it('exports only the fragment and activity builders this source uses', () => {
  expect(Object.keys(parser).sort()).toEqual(['activity', 'fragments']);
});
