import { expect, it } from 'vitest';
import { decodeHtmlText } from '../src/html-text.js';
import { StackoverflowConfig } from '../src/index.js';
import { pagingConnector } from './fake-stackoverflow.js';

it.each([
  ['Can&#39;t read &quot;query&quot;', 'Can\'t read "query"'],
  ['&ccedil; &Aacute; &aacute; &NotEqualTilde;', 'ç Á á ≂\u0338'],
  ['&#00000193; &#x000000E7; &amp;ccedil;', 'Á ç &ccedil;'],
  ['&notareference; &copy &#00000000; <T>', '&notareference; &copy &#00000000; <T>'],
  ['S&#233;bastien &#x1F600;', 'Sébastien 😀'],
  ['a &lt; b &amp;&amp; c &gt; d', 'a < b && c > d'],
  // The author wrote an entity, which the API escaped once.
  ['What is &amp;nbsp; and &amp;#39;?', 'What is &nbsp; and &#39;?'],
  [
    'Fish & chips &unknown; &#0; &#xD800; &#9999999;',
    'Fish & chips &unknown; &#0; &#xD800; &#9999999;',
  ],
])('decodes %s once', (sent, shown) => {
  expect(decodeHtmlText(sent)).toBe(shown);
});

it('stores question titles and names as their authors wrote them', async () => {
  const owner = { user_id: 7, display_name: 'S&eacute;bastien' };
  const page = await pagingConnector({
    fetch: async (input) =>
      Response.json({
        items: new URL(String(input)).pathname.includes('/users/')
          ? [owner]
          : [
              {
                question_id: 1,
                title: 'Can&#00000039;t connect',
                owner,
                creation_date: 1700000001,
              },
            ],
        has_more: false,
        quota_remaining: 999,
      }),
  }).backfill(
    {
      connectionId: 'connection',
      ingestRunId: 'run',
      config: StackoverflowConfig.parse({ tags: ['typescript'], comments: false }),
      credentials: {},
      now: () => '2026-01-01T00:00:00Z',
    },
    null,
  );
  expect(page.activities.map((event) => event.payload.title)).toEqual(["Can't connect"]);
  expect(page.fragments.filter((f) => f.field === 'name').map((f) => f.value)).toContain(
    'Sébastien',
  );
  expect(JSON.stringify(page)).not.toContain('&#');
});
