import { memberRef } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { openApiDocument } from '../src/openapi.js';

it('publishes usable JSON Schema patterns for labels and member references', () => {
  const doc = openApiDocument();
  function pattern(route: string, path: string): RegExp {
    let node: unknown = doc.paths;
    for (const key of [route, ...path.split(' '), 'pattern']) {
      node = (node as Record<string, unknown>)[key];
    }
    expect(node).toBeTypeOf('string');
    return new RegExp(String(node), 'u');
  }
  const tag = pattern(
    '/v1/reports',
    'post requestBody content application/json schema properties tags items',
  );
  expect('Weekly review').toMatch(tag);
  expect('line\nbreak').not.toMatch(tag);
  const title = pattern(
    '/v1/events/subscriptions/{id}/reporting',
    'put requestBody content application/json schema properties plan properties name',
  );
  expect('Café_午後 2').toMatch(title);
  expect('bad/title').not.toMatch(title);
  const ref = pattern(
    '/v1/members',
    'get responses 200 content application/json schema properties members items properties accounts items properties memberRef',
  );
  expect(memberRef('018f0000-0000-7000-8000-000000000010')).toMatch(ref);
  expect('{{datum:missing}}').not.toMatch(ref);
});
