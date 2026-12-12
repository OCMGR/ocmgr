import { InvalidEventCursorError } from '@ocmgr/events';
import { expect, it } from 'vitest';
import { classifyError } from '../src/errors.js';

it('classifies a malformed event cursor as caller input on every surface', () => {
  expect(classifyError(new InvalidEventCursorError('invalid'))).toMatchObject({
    kind: 'invalid_input',
    code: 'USAGE',
    message: 'position is not one this endpoint issued',
  });
});
