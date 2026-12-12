import { expect, it } from 'vitest';
import { StackoverflowConfig, stackoverflowSetup } from '../src/index.js';

it('advertises optional bounds using the existing numeric config fields', () => {
  const inputs = stackoverflowSetup.inputs;
  expect(inputs.find((input) => input.name === 'fromdate')).toMatchObject({
    kind: 'json',
    required: false,
  });
  expect(inputs.find((input) => input.name === 'pageSize')).toMatchObject({
    kind: 'json',
    required: false,
  });
  expect(
    StackoverflowConfig.parse({ tags: ['python'], fromdate: 1793732400, pageSize: 20 }),
  ).toMatchObject({ fromdate: 1793732400, pageSize: 20 });
  expect(StackoverflowConfig.parse({ tags: ['python'] })).toMatchObject({
    fromdate: 0,
    pageSize: 100,
  });
});
