import type { Case, Input, Row } from './awkward.js';
export const first: Row = {
  id: '101',
  author: '701',
  name: 'Na Chen',
  given: 'Na',
  family: 'Chen',
  fallback: 'Taylor',
  title: 'NA',
  text: 'An example',
  url: 'https://example.com/story',
  time: '2026-02-20T09:10:11.123456Z',
  unix: 1771578611.123456,
  whole: 1771578611,
  micros: 1771578611123456,
  seconds: '1771578611.123456',
  upper: false,
};
export const second: Row = {
  ...first,
  id: '102',
  author: '702',
  time: '2026-02-20T09:10:11.123457Z',
  unix: 1771578611.123457,
  micros: 1771578611123457,
  seconds: '1771578611.123457',
};
export const third: Row = {
  ...first,
  id: '103',
  author: '703',
  time: '2026-02-20T09:10:11.123458Z',
  unix: 1771578611.123458,
  micros: 1771578611123458,
  seconds: '1771578611.123458',
};
export function inputs(c: Case) {
  const result: Record<string, Input> = {};
  const add = (name: string, rows: Row[], size = 5) => {
    result[name] = { rows, size };
  };
  add('literal', [first]);
  add('control', [{ ...first, name: 'River Chen', given: 'River', title: 'Workshop' }]);
  for (const [key, value] of [
    ['spaces', '  '],
    ['empty', ''],
    ['null', null],
  ] as const) {
    add(key, [{ ...first, name: value, given: value, family: value }]);
    add(`title-${key}`, [{ ...first, title: value }]);
  }
  for (const limit of new Set([
    64,
    200,
    256,
    320,
    500,
    512,
    1000,
    2000,
    2048,
    4000,
    ...(c.limits ?? []),
  ])) {
    const edge = (prefix: string) => `${prefix.padEnd(limit - 1, 'x')}🙂tail`;
    add(`edge${limit}`, [
      {
        ...first,
        name: edge('N'),
        given: edge('N'),
        family: 'Chen',
        title: edge('T'),
        text: edge('B'),
        url: edge('https://example.com/'),
      },
    ]);
    // A schema-rejected title must not hide a broken name or URL cut.
    add(`profile${limit}`, [
      { ...first, name: edge('N'), given: edge('N'), url: edge('https://example.com/') },
    ]);
  }
  if (c.kind !== 'enrichment') {
    add('second', [second]);
    add('micro', [{ ...second, id: first.id, author: first.author }]);
    add('precise', [first, second]);
    add('offset', [{ ...first, time: '2026-02-20T14:40:11.123456+05:30' }]);
    if (c.spelling) add('case', [{ ...first, upper: true }]);
    for (const [key, time] of [
      ['impossible', '2026-02-30T09:10:11Z'],
      ['missing', null],
      ['blank', ''],
    ] as const)
      add(key, [{ ...first, time, seconds: time, unix: time, whole: time, micros: time }, second]);
    add('twice', [first, first]);
    add('pages', [first, first], 1);
    add('reverse', [second, first]);
    add('overlap', [first, second, second, third], 2);
  }
  return result;
}
