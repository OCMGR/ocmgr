/**
 * The segments screen, tested on the promises it makes.
 *
 * 1. **What the builder produces is what gets saved.** A filter built by
 *    clicking is JSON on the wire, and JSON on the wire renders back as the
 *    same controls. A builder that could not round-trip its own output would
 *    quietly rewrite every segment somebody opened.
 * 2. **A refused filter says where.** `parseSegmentFilter` names the path —
 *    `all[1].field` — and that coordinate is the whole value of the message: a
 *    filter is a tree built in a dozen controls, and "invalid input" without
 *    one is a complaint nobody can act on. The builder turns the path into the
 *    row: it is marked, carries the message in words, and Save waits for a
 *    change; only a problem no row owns is printed with its path.
 * 3. **The member page shows the segments somebody is in**, and tells the two
 *    kinds apart: a filter membership is not somebody's decision to undo.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useSegmentHistory, useSetSegmentStatus } from '../src/api/segments.js';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, recorded, reset, SEGMENT_FIELDS, SEGMENTS, server } from './server.js';

const requestsTo = (path: string) => recorded.filter((r) => r.path === path);
const postsTo = (path: string) => requestsTo(path).filter((r) => r.method === 'POST');

beforeEach(() => {
  reset();
  try {
    globalThis.localStorage?.clear();
  } catch {
    // Some environments refuse; the tests that need it will say so.
  }
});

describe('the segments list', () => {
  it('offers the Champions template only where a champion tag exists', async () => {
    server.use(http.get('/v1/tags', () => HttpResponse.json({ tags: [], total: 0, limit: 200 })));
    mountAt('/segments');
    expect(await screen.findByRole('link', { name: 'Gone quiet' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Champions' })).toBeNull();
  });

  it('says what each filter selects, in words rather than in JSON', async () => {
    mountAt('/segments');
    expect(await screen.findByText('Champions', { selector: 'span' })).toBeVisible();
    expect(
      await screen.findByText('company contains Acme and last seen in the last 30 days'),
    ).toBeVisible();
  });

  /**
   * `GET /v1/segments` carries materialised membership, so the table can show
   * counts with one request. Reading `segment_status` per row would turn
   * that first screen into an N+1.
   */
  it('reads every count off the row, without a request per segment', async () => {
    mountAt('/segments');
    await screen.findByText('412');
    expect(screen.getByText('+12')).toBeVisible();
    await waitFor(() => expect(requestsTo('/v1/segments')).toHaveLength(1));
    expect(requestsTo('/v1/segments/seg-1')).toHaveLength(0);
    expect(requestsTo('/v1/segments/seg-2')).toHaveLength(0);
    expect(requestsTo('/v1/segments/seg-3')).toHaveLength(0);
  });

  it('renders saved reference labels from the row without another lookup', async () => {
    const base = SEGMENTS[0] as (typeof SEGMENTS)[number];
    let reads = 0;
    server.use(
      http.get('/v1/segments', () => {
        reads += 1;
        return HttpResponse.json({
          segments: [
            {
              ...base,
              definition: {
                filter: { field: 'contact.tags', op: 'any_of', value: ['tag-reference'] },
              },
              referenceLabels: { 'tag-reference': 'Renamed display' },
            },
          ],
          total: 1,
          limit: 100,
        });
      }),
    );
    mountAt('/segments');
    expect(await screen.findByText(/Renamed display/)).toBeVisible();
    expect(reads).toBe(1);
  });

  it('writes a week with no departures as 0, not as minus zero', async () => {
    // "−0" reads as a measurement of nothing. Only nonzero counts need a sign.
    mountAt('/segments');
    const row = (await screen.findByText('Imported: active GitHub')).closest('tr') as HTMLElement;
    expect(within(row).getByText('+1')).toBeVisible();
    expect(within(row).getByRole('link', { name: '0' })).toBeVisible();
    expect(within(row).queryByText(/−0/)).toBeNull();
  });

  it('says "not checked yet" for a segment nothing has walked yet, not "just now"', async () => {
    mountAt('/segments');
    const row = (await screen.findByText('Meetup speakers')).closest('tr');
    expect(within(row as HTMLElement).getByText('not checked yet')).toBeVisible();
  });

  /**
   * `evaluatedAt` is absent when nothing has walked the segment. Checking
   * only for `null` would pass `undefined` to `ago` and describe missing
   * activity instead of an unevaluated segment.
   */
  /**
   * A segment whose saved filter cannot compile is not being refreshed.
   * The list and detail page must say so instead of presenting a stale count
   * as current.
   */
  it('says when a segment’s filter no longer compiles, on the row and on the segment', async () => {
    const base = SEGMENTS[0] as (typeof SEGMENTS)[number];
    const { filterCount, evaluatedAt: _e, ...view } = base;
    server.use(
      http.get('/v1/segments', () =>
        HttpResponse.json({ segments: [{ ...view, broken: true }], total: 1, limit: 100 }),
      ),
      http.get('/v1/segments/:id', () => HttpResponse.json({ ...view, filterCount, broken: true })),
    );
    mountAt('/segments');
    const row = (await screen.findByText('filter broken')).closest('tr') as HTMLElement;
    expect(within(row).getByText('filter broken')).toBeVisible();
    mountAt(`/segments?open=${base.id}`);
    expect(await screen.findByTestId('segment-broken')).toHaveTextContent('Filter needs fixing');
  });

  it('asks for a refresh when members exist without a completed evaluation', async () => {
    mountAt('/segments?open=seg-2');
    const summary = await screen.findByTestId('segment-summary');
    expect(await screen.findByText('Refreshing…')).toBeVisible();
    expect(summary).not.toHaveTextContent('not evaluated yet');
    expect(summary).not.toHaveTextContent('not seen');
  });
});

it('polls a paged refresh until the header reports a completed evaluation', async () => {
  let reads = 0;
  server.use(
    http.get('/v1/segments/seg-1', () => {
      reads++;
      return HttpResponse.json({
        ...SEGMENTS[0],
        evaluatedAt: reads > 1 ? new Date().toISOString() : null,
        refresh: {
          inProgress: reads === 1,
          pagesDone: reads === 1 ? 1 : 2,
          queuedAt: reads === 1 ? new Date().toISOString() : null,
        },
      });
    }),
  );
  mountAt('/segments?open=seg-1');
  expect(await screen.findByText('Refreshing…')).toBeVisible();
  await waitFor(() => expect(screen.queryByText('Refreshing…')).toBeNull(), { timeout: 12000 });
  expect(screen.getByText(/updated/)).toBeVisible();
});

describe('the filter builder', () => {
  it('keeps the field picker without the explanatory copy', async () => {
    const { user } = mountAt('/segments?open=new');
    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    expect(await screen.findByLabelText('Search filters')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Company' })).toBeVisible();
    expect(screen.queryByText(/A tree, four levels/)).toBeNull();
    expect(screen.queryByText(/fields, and no more/)).toBeNull();
    expect(screen.queryByText(/Only what the server offered/)).toBeNull();
    expect(screen.queryByText(/What the Members tab can mark/)).toBeNull();
  });

  it('offers this workspace’s own custom fields in the picker, and saves one chosen', async () => {
    /*
     * The custom fields returned by `GET /v1/segments/fields` must be offered
     * by the picker and preserved in the saved filter.
     */
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'EMEA');
    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'region');
    await user.click(await screen.findByRole('button', { name: 'Region' }));

    const region = await screen.findByLabelText('Value for Region');
    await user.clear(region);
    await user.type(region, 'EMEA');
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    await waitFor(() => expect(postsTo('/v1/segments')).toHaveLength(1));
    const body = bodyOf(postsTo('/v1/segments')[0]);
    expect((body.definition as { filter: unknown }).filter).toMatchObject({
      all: [{ field: 'contact.custom.Region', value: 'EMEA' }],
    });
  });

  // QA 2026-12-13: a save that never reached the server read "Failed to fetch".
  it('says a save that never reached Datum in words', async () => {
    server.use(http.post('/v1/segments', () => HttpResponse.error()));
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'Network test');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText("Couldn't reach Datum. Check your connection and try again."),
    ).toBeVisible();
    expect(screen.queryByText(/fetch/i)).toBeNull();
  });

  // create_segment answers a taken name, case-insensitively, with the existing
  // segment and ignores the filter. The form must prevent that loss of work.
  it('refuses a name another segment already has, before creating anything', async () => {
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'champions');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/A segment called “Champions” already exists/)).toBeVisible();
    expect(postsTo('/v1/segments')).toHaveLength(0);
    expect(screen.queryByText('Segment created.')).toBeNull();
  });

  it('says a name is taken when only the server knows that it is', async () => {
    server.use(
      http.get('/v1/segments', () => HttpResponse.json({ segments: [], total: 0, limit: 100 })),
      http.post('/v1/segments', () =>
        HttpResponse.json({ ...SEGMENTS[0], name: 'istanbul', created: false }, { status: 201 }),
      ),
    );
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'İstanbul');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/A segment called “istanbul” already exists/)).toBeVisible();
    expect(screen.queryByText('Segment created.')).toBeNull();
  });

  /*
   * A substring search can place an exact name behind a hundred longer
   * matches. Check every page before allowing creation, or the existing
   * segment could swallow the new filter.
   */
  it('finds a taken name past the first page of names that contain it', async () => {
    server.use(
      http.get('/v1/segments', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        const base = SEGMENTS[0] as (typeof SEGMENTS)[number];
        const { filterCount: _f, evaluatedAt: _e, ...view } = base;
        if (cursor === null)
          return HttpResponse.json({
            segments: Array.from({ length: 100 }, (_, n) => ({
              ...view,
              id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
              name: `Champions ${n}`,
            })),
            total: 101,
            limit: 100,
            nextCursor: 'page-2',
          });
        return HttpResponse.json({
          segments: [{ ...view, id: '00000000-0000-4000-8000-000000000999', name: 'Champions' }],
          total: 101,
          limit: 100,
        });
      }),
    );
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'champions');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/A segment called “Champions” already exists/)).toBeVisible();
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(/already exists/);
    expect(postsTo('/v1/segments')).toHaveLength(0);
  });

  // Keep the types box's draft separate from its parsed list so commas survive
  // typing, offer all source kinds, and treat a cleared date as empty.
  it('takes several activity types, active connected sources, and a cleared date', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'discord-1', name: 'Discord', kind: 'discord', status: 'active' },
            { id: 'slack-1', name: 'Slack', kind: 'slack', status: 'paused' },
          ],
        }),
      ),
    );
    const { user } = mountAt('/segments?open=new');
    await user.type(await screen.findByPlaceholderText('Champions'), 'Discord regulars');
    await user.click(await screen.findByRole('button', { name: 'Add activity condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'activity count');
    await user.click(await screen.findByRole('button', { name: 'Activity count' }));
    await user.selectOptions(await screen.findByLabelText('Activity source'), 'discord');
    expect(
      screen.getByLabelText('Activity source').querySelector('option[value="slack"]'),
    ).toBeNull();
    const types = screen.getByLabelText('Activity types');
    await user.clear(types);
    await user.type(types, 'message, thread_reply');
    expect(types).toHaveValue('message, thread_reply');

    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'last seen');
    await user.click(await screen.findByRole('button', { name: 'Last seen' }));
    await user.selectOptions(await screen.findByLabelText('Operator for Last seen'), 'after');
    const date = await screen.findByLabelText('Value for Last seen');
    fireEvent.change(date, { target: { value: '2026-01-02' } });
    fireEvent.change(date, { target: { value: '' } });
    fireEvent.change(date, { target: { value: '2026-03-04' } });

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(postsTo('/v1/segments')).toHaveLength(1));
    const body = bodyOf(postsTo('/v1/segments')[0]);
    expect((body.definition as { filter: { all: unknown[] } }).filter.all).toEqual([
      expect.objectContaining({
        field: 'activity.count',
        where: expect.objectContaining({ source: 'discord', types: ['message', 'thread_reply'] }),
      }),
      { field: 'contact.last_seen', op: 'after', value: '2026-03-04T00:00:00.000Z' },
    ]);
  });

  it('round-trips: what is built is what is saved, and what is saved renders back', async () => {
    const { user } = mountAt('/segments?open=new');

    await user.type(await screen.findByPlaceholderText('Champions'), 'Acme actives');

    // One condition, picked from the grouped, searchable field list.
    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'company');
    await user.click(await screen.findByRole('button', { name: 'Company' }));

    const company = await screen.findByLabelText('Value for Company');
    await user.clear(company);
    await user.type(company, 'Acme');

    // Switching from "not in the last" keeps the same window until edited.
    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'last seen');
    await user.click(await screen.findByRole('button', { name: 'Last seen' }));
    await user.selectOptions(await screen.findByLabelText('Operator for Last seen'), 'within_last');
    const days = screen.getByLabelText('Value for Last seen');
    expect(days).toHaveValue(90);
    fireEvent.change(days, { target: { value: '30' } });

    await user.click(await screen.findByRole('button', { name: 'Save' }));

    await waitFor(() => expect(postsTo('/v1/segments')).toHaveLength(1));
    const body = bodyOf(postsTo('/v1/segments')[0]);
    expect(body.name).toBe('Acme actives');
    expect((body.definition as { filter: unknown }).filter).toEqual({
      all: [
        { field: 'contact.company', op: 'contains', value: 'Acme' },
        { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
      ],
    });

    // The other half of the round trip: the same JSON, opened, is the same two
    // rows with the same values in them.
    const rendered = mountAt('/segments?open=seg-1&tab=filter');
    expect(await rendered.findByLabelText('Value for Company')).toHaveValue('Acme');
    expect(await rendered.findByLabelText('Operator for Last seen')).toHaveValue('within_last');
    expect(await rendered.findByLabelText('Value for Last seen')).toHaveValue(30);
  });

  it('previews the unsaved tree, and says it is the filter rather than the segment', async () => {
    mountAt('/segments?open=seg-1&tab=filter');
    // The count arrives after the debounce, so it is waited for rather than
    // read off the first render — where it is honestly still "…".
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('142'));
    expect(await screen.findByTestId('preview-sentence')).toHaveTextContent(
      'Company contains Acme and last seen in the last 30 days',
    );
    const preview = requestsTo('/v1/segments/preview');
    expect(preview.length).toBeGreaterThan(0);
    expect(bodyOf(preview[0])).toEqual({
      team: false,
      filter: {
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
        ],
      },
    });
  });

  it('suggests organization keys as the operator types, by name', async () => {
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-11',
              name: 'At one company',
              entityType: 'contact',
              definition: { filter: { field: 'organisation.key', op: 'any_of', value: [] } },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-11&tab=filter');
    const box = await screen.findByLabelText('Add a value for Organization');
    await user.type(box, 'lat');
    // The server's own search, narrowed by what was typed…
    await waitFor(() =>
      expect(
        recorded.some((r) => r.path === '/v1/organisations' && r.search.get('query') === 'lat'),
      ).toBe(true),
    );
    // …offered as keys, labelled with the names people know them by.
    const suggestions = await screen.findByTestId('suggestions-organisation.key');
    await waitFor(() =>
      expect(
        [...suggestions.querySelectorAll('option')].map((o) => [o.value, o.label]),
      ).toContainEqual(['domain:lattice.com', 'Lattice']),
    );
    // A search fragment is not an organisation key. Leaving the input must
    // not silently add a filter that excludes every person.
    await user.tab();
    expect(screen.queryByText('lat', { exact: true })).not.toBeInTheDocument();
    await user.type(box, 'lat{Enter}');
    expect(screen.queryByText('lat', { exact: true })).not.toBeInTheDocument();
    // Choosing one is the whole key arriving at once, and it becomes the value.
    await user.clear(box);
    await user.type(box, 'domain:lattice.com');
    await waitFor(() =>
      expect(bodyOf(requestsTo('/v1/segments/preview').at(-1))).toEqual({
        team: false,
        filter: {
          all: [{ field: 'organisation.key', op: 'any_of', value: ['domain:lattice.com'] }],
        },
      }),
    );
    expect(box).toHaveValue('');
  });

  it('does not ask about a multi-value row that has no value in it yet', async () => {
    /*
     * `any_of` on a field with no suggestions starts with an empty list, which
     * the language refuses. Wait for input before previewing: a 400 here would
     * call an unfinished row invalid.
     */
    server.use(
      // The case is a workspace with no tags to suggest; the shared fixture has three.
      http.get('/v1/tags', () => HttpResponse.json({ tags: [], total: 0, limit: 25 })),
      // `/v1/segments/fields` matches `:id` too, and an override that swallowed
      // it would leave the builder with no vocabulary and no value control.
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-8',
              name: 'Tagged',
              entityType: 'contact',
              definition: { filter: { field: 'contact.tags', op: 'any_of', value: [] } },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-8&tab=filter');
    expect(
      await screen.findByText('Choose a value for every condition to see who matches.'),
    ).toBeVisible();
    expect(screen.getByTestId('preview-count')).toHaveTextContent('—');
    await waitFor(() => expect(requestsTo('/v1/segments/preview')).toHaveLength(0));
    expect(screen.queryByTestId('preview-error')).toBeNull();

    // The empty row is there to be typed in, and what is typed is the question.
    await user.type(await screen.findByLabelText('Add a value for Tags'), 'champion{Enter}');
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('142'));
    expect(bodyOf(requestsTo('/v1/segments/preview')[0])).toEqual({
      team: false,
      // A tree of one is still a tree: the builder's root group is what the
      // round trip preserves.
      filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }] },
    });
  });

  it('offers a tag from past the first page of 200 to a tag condition', async () => {
    // The suggestions select must page through `/v1/tags` so tags beyond the
    // first page remain selectable.
    const tag = (name: string) => ({
      id: `tag-${name}`,
      name,
      entityTypes: ['contact'],
      memberCount: 1,
      createdAt: '2026-09-16T12:00:00.000Z',
    });
    server.use(
      http.get('/v1/tags', ({ request }) =>
        new URL(request.url).searchParams.get('cursor') === null
          ? HttpResponse.json({ tags: [tag('alpha')], limit: 200, nextCursor: 'page-2' })
          : HttpResponse.json({ tags: [tag('zulu')], limit: 200 }),
      ),
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-8',
              name: 'Tagged',
              entityType: 'contact',
              definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['alpha'] } },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    mountAt('/segments?open=seg-8&tab=filter');
    expect(await screen.findByRole('option', { name: 'zulu' })).toBeInTheDocument();
    expect(screen.getByLabelText('Add a value for Tags').tagName).toBe('SELECT');
  });

  it('removes the previous sample and Members link immediately when a date is cleared', async () => {
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json({
          ...SEGMENTS[0],
          definition: {
            filter: { field: 'contact.last_seen', op: 'before', value: '2026-12-21T00:00:00.000Z' },
          },
        }),
      ),
    );
    mountAt('/segments?open=seg-1&tab=filter');
    const panel = within(await screen.findByLabelText('Live preview'));
    expect(await panel.findByRole('link', { name: 'See all 142' })).toBeVisible();
    const date = screen.getByLabelText('Value for Last seen');
    fireEvent.change(date, { target: { value: '' } });
    expect(panel.getByTestId('preview-count')).toHaveTextContent('—');
    expect(panel.queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    server.use(
      http.post('/v1/segments/preview', () =>
        HttpResponse.json({ error: { code: 'DATABASE', message: 'Unavailable' } }, { status: 503 }),
      ),
    );
    fireEvent.change(date, { target: { value: '2026-12-22' } });
    expect(panel.queryByRole('link', { name: /See all/ })).toBeNull();
    expect(await panel.findByTestId('preview-error')).toBeVisible();
    fireEvent.change(date, { target: { value: '' } });
    expect(panel.queryByTestId('preview-error')).toBeNull();
    server.use(
      http.post('/v1/segments/preview', () => HttpResponse.json({ count: 7, sample: [] })),
    );
    fireEvent.change(date, { target: { value: '2026-12-23' } });
    expect(await panel.findByRole('link', { name: 'See all 7' })).toBeVisible();
  });

  it('does not ask about a text row whose box the operator has just emptied', async () => {
    /*
     * Changing a text operator resets its box. An empty string is unfinished
     * input, so choosing "is" must not send a preview the language refuses.
     */
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-10',
              name: 'At Acme',
              entityType: 'contact',
              definition: { filter: { field: 'contact.company', op: 'contains', value: 'Acme' } },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-10&tab=filter');
    await waitFor(() => expect(requestsTo('/v1/segments/preview')).toHaveLength(1));
    await user.selectOptions(await screen.findByLabelText('Operator for Company'), 'is');

    expect(
      await screen.findByText('Choose a value for every condition to see who matches.'),
    ).toBeVisible();
    expect(screen.getByTestId('preview-count')).toHaveTextContent('—');
    expect(screen.queryByRole('link', { name: 'See all 142' })).toBeNull();
    // Still the one request the opened segment made, and no error over a menu.
    await waitFor(() => expect(requestsTo('/v1/segments/preview')).toHaveLength(1));
    expect(screen.queryByTestId('preview-error')).toBeNull();

    await user.type(await screen.findByLabelText('Value for Company'), 'Acme');
    await waitFor(() => expect(requestsTo('/v1/segments/preview')).toHaveLength(2));
    expect(bodyOf(requestsTo('/v1/segments/preview')[1])).toEqual({
      team: false,
      filter: { all: [{ field: 'contact.company', op: 'is', value: 'Acme' }] },
    });
  });

  it('leaves a where out when its last clause is cleared, rather than sending an empty one', async () => {
    /*
     * An empty `where` is refused with 'a "where" with no clauses in it narrows
     * nothing; leave it out' — advice the caller cannot take, because
     * `activity.count` with no `where` is refused too. Omitting it leaves the
     * one complaint they can act on.
     */
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-7',
              name: 'Active',
              entityType: 'contact',
              definition: {
                filter: {
                  field: 'activity.count',
                  op: 'gte',
                  value: 1,
                  where: { within_last_days: 30 },
                },
              },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-7&tab=filter');
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('142'));

    await user.clear(await screen.findByLabelText('Activity window in days'));
    await waitFor(() => {
      const last = requestsTo('/v1/segments/preview').at(-1);
      expect(bodyOf(last as (typeof recorded)[number])).toEqual({
        team: false,
        filter: { all: [{ field: 'activity.count', op: 'gte', value: 1 }] },
      });
    });
  });

  it('offers contributions only on an activity condition', async () => {
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-7',
              name: 'Active',
              entityType: 'contact',
              definition: {
                filter: {
                  field: 'activity.count',
                  op: 'gte',
                  value: 1,
                  where: { within_last_days: 30 },
                },
              },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-7&tab=filter');
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('142'));
    await user.click(screen.getByRole('checkbox', { name: 'contributions only' }));
    await waitFor(() => {
      const last = requestsTo('/v1/segments/preview').at(-1);
      expect(bodyOf(last as (typeof recorded)[number])).toEqual({
        team: false,
        filter: {
          all: [
            {
              field: 'activity.count',
              op: 'gte',
              value: 1,
              where: { within_last_days: 30, is_contribution: true },
            },
          ],
        },
      });
    });
    await user.click(screen.getByRole('checkbox', { name: 'started by the member' }));
    await waitFor(() => {
      const last = requestsTo('/v1/segments/preview').at(-1);
      expect(bodyOf(last as (typeof recorded)[number])).toMatchObject({
        filter: {
          all: [
            {
              where: { within_last_days: 30, is_contribution: true, initiated_by_member: true },
            },
          ],
        },
      });
    });
  });

  it('renders the path the server named when a filter is refused', async () => {
    server.use(
      http.get('/v1/segments/:id', () =>
        HttpResponse.json({
          id: 'seg-9',
          name: 'Typo',
          entityType: 'contact',
          definition: {
            filter: {
              all: [
                { field: 'contact.name', op: 'is', value: 'Ada' },
                { field: 'contact.compnay', op: 'contains', value: 'Acme' },
              ],
            },
          },
          explicitCount: 0,
          memberCount: 0,
          filterCount: 0,
          evaluatedAt: null,
          enteredLast7d: 0,
          leftLast7d: 0,
        }),
      ),
    );
    mountAt('/segments?open=seg-9&tab=filter');
    // The coordinate is the row, marked, rather than a path printed beside it.
    expect(await screen.findByText('Fix the highlighted condition.')).toBeVisible();
    expect(screen.queryByTestId('preview-error')).toBeNull();
    const rows = screen.getAllByTestId('condition-row');
    expect(
      within(rows[0] as HTMLElement).getByRole('button', { name: 'contact.name' }),
    ).toHaveAttribute('aria-invalid', 'false');
    expect(
      within(rows[1] as HTMLElement).getByRole('button', { name: 'contact.compnay' }),
    ).toHaveAttribute('aria-invalid', 'true');
    const alert = within(rows[1] as HTMLElement).getByRole('alert');
    expect(alert).toHaveTextContent('Unknown field "contact.compnay"');
    expect(alert).not.toHaveTextContent('all[1]');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  /**
   * `SegmentFilterError` joins problems with `; ` in
   * `packages/core/src/segment-filter.ts`. Each row must take only its own
   * problem, including paths without a `.field` suffix; matching the joined
   * string would mark only the first row.
   */
  it('marks every row the server named, not just the first', async () => {
    server.use(
      http.get('/v1/segments/:id', () =>
        HttpResponse.json({
          id: 'seg-9',
          name: 'Two typos',
          entityType: 'contact',
          definition: {
            filter: {
              all: [
                { field: 'contact.compnay', op: 'contains', value: 'Acme' },
                { field: 'contact.reveune', op: 'gte', value: '1' },
              ],
            },
          },
          explicitCount: 0,
          memberCount: 0,
          filterCount: 0,
          evaluatedAt: null,
          enteredLast7d: 0,
          leftLast7d: 0,
        }),
      ),
      http.post('/v1/segments/preview', () =>
        HttpResponse.json(
          {
            error: {
              code: 'USAGE',
              message:
                'all[0].field: unknown field "contact.compnay"; all[1]: no such field. Revenue is not in this graph.',
            },
          },
          { status: 400 },
        ),
      ),
    );
    mountAt('/segments?open=seg-9&tab=filter');
    await screen.findByText('Fix the highlighted condition.');
    const rows = screen.getAllByTestId('condition-row');
    for (const [index, field] of ['contact.compnay', 'contact.reveune'].entries())
      await waitFor(() =>
        expect(
          within(rows[index] as HTMLElement).getByRole('button', { name: field }),
        ).toHaveAttribute('aria-invalid', 'true'),
      );
    // Each row carries its own problem and only its own.
    const first = within(rows[0] as HTMLElement).getByRole('alert');
    expect(first).toHaveTextContent('Unknown field "contact.compnay"');
    expect(first).not.toHaveTextContent('Revenue');
    // `all[1]` names the row with no `.field` suffix and must still land.
    const second = within(rows[1] as HTMLElement).getByRole('alert');
    expect(second).toHaveTextContent('Revenue is not in this graph.');
    expect(second).not.toHaveTextContent('compnay');
  });

  // A reference resolved inside a nested group must report its row path,
  // so an unknown tag marks that row and disables Save.
  const nested = (message: string, where: 'preview' | 'save') => {
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              id: 'seg-9',
              name: 'Nested',
              entityType: 'contact',
              definition: {
                filter: {
                  all: [
                    { field: 'contact.name', op: 'contains', value: 'Ada' },
                    { any: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }] },
                  ],
                },
              },
              explicitCount: 0,
              memberCount: 0,
              filterCount: 0,
              evaluatedAt: null,
              enteredLast7d: 0,
              leftLast7d: 0,
            }),
      ),
      http.post('/v1/segments/preview', () =>
        where === 'preview'
          ? HttpResponse.json({ error: { code: 'USAGE', message } }, { status: 400 })
          : HttpResponse.json({ count: 7, sample: [], sentence: 'name contains Ada' }),
      ),
      http.patch('/v1/segments/:id', () =>
        HttpResponse.json({ error: { code: 'USAGE', message } }, { status: 400 }),
      ),
    );
  };

  it('puts a refused tag inside a nested group on its row, in words, and holds Save', async () => {
    nested('all[1].any[0].value[0]: unknown tag "champion"', 'preview');
    mountAt('/segments?open=seg-9&tab=filter');
    expect(await screen.findByText('Fix the highlighted condition.')).toBeVisible();
    const rows = screen.getAllByTestId('condition-row');
    expect(within(rows[1] as HTMLElement).getByRole('alert')).toHaveTextContent(
      'There’s no tag called “champion”. Choose one this workspace has.',
    );
    expect(within(rows[0] as HTMLElement).queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('preview-count')).toHaveTextContent('—');
    expect(screen.queryByText(/all\[1\]/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('maps a save refusal’s definition.filter path onto the row', async () => {
    nested('definition.filter.all[1].any[0].value[0]: unknown tag "champion"', 'save');
    const { user } = mountAt('/segments?open=seg-9&tab=filter');
    await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('7'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const rows = await screen.findAllByTestId('condition-row');
    await waitFor(() =>
      expect(within(rows[1] as HTMLElement).getByRole('alert')).toHaveTextContent(
        'There’s no tag called “champion”.',
      ),
    );
    expect(screen.getByText('Not saved. Fix the highlighted condition.')).toBeVisible();
    expect(screen.queryByText(/definition\.filter/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('converts a pre-language definition instead of editing it in place', async () => {
    const { user } = mountAt('/segments?open=seg-3&tab=filter');
    // The flat keys are shown as they are, read-only, because they still work.
    expect(await screen.findByText('Source: GitHub')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Edit as filter' }));
    // Five keys, five conditions, and the saved search panel is gone — a
    // definition carrying both would mean both, so leaving them would double
    // every condition the conversion just wrote.
    expect(await screen.findAllByTestId('condition-row')).toHaveLength(5);
    expect(screen.queryByText('Source: GitHub')).not.toBeInTheDocument();
  });

  /**
   * "Edit as filter", all the way to the wire.
   *
   * The button converts the flat keys and drops them in the same gesture, and
   * the *save* is where that has to be true: a definition is replaced whole, so
   * a body that still carried `source` beside the filter the conversion just
   * wrote would mean **both** — the engine `all`s the two halves together — and
   * every condition would silently apply twice.
   */
  it('saves the converted filter with the legacy keys gone, not beside them', async () => {
    const { user } = mountAt('/segments?open=seg-3&tab=filter');
    await user.click(await screen.findByRole('button', { name: 'Edit as filter' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    const saves = () => requestsTo('/v1/segments/seg-3').filter((r) => r.method === 'PATCH');
    await waitFor(() => expect(saves()).toHaveLength(1));
    const definition = bodyOf(saves()[0]).definition as Record<string, unknown>;
    expect(Object.keys(definition)).toEqual(['filter']);
    expect(definition.filter).toEqual({
      all: [
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.company', op: 'contains', value: 'Lattice' },
        { field: 'contact.last_seen', op: 'after', value: '2026-01-01T00:00:00.000Z' },
        { field: 'contact.tags', op: 'any_of', value: ['champion'] },
        { field: 'contact.search', op: 'contains', value: 'ada' },
      ],
    });
  });

  /**
   * The builder displays a bare condition inside a group, but saving must
   * preserve the bare JSON. The engine compares JSON, so an added wrapper
   * would re-walk the community and bump the definition version on a rename.
   */
  it('omits an unedited bare filter and other untouched fields on rename', async () => {
    const bare = { field: 'contact.company', op: 'contains', value: 'Acme' };
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              ...SEGMENTS[0],
              id: 'seg-8',
              name: 'Acme people',
              definition: { filter: bare },
            }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-8&tab=filter');
    const name = await screen.findByPlaceholderText('Champions');
    await waitFor(() => expect(name).toHaveValue('Acme people'));
    await user.type(name, ' (EMEA)');
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    const saves = () => requestsTo('/v1/segments/seg-8').filter((r) => r.method === 'PATCH');
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(bodyOf(saves()[0])).toEqual({
      name: 'Acme people (EMEA)',
      expected: { name: 'Acme people' },
    });
  });

  it('keeps newer rules, statuses and description on a rename after refresh', async () => {
    const { user, queryClient } = mountAt('/segments?open=seg-1&tab=filter');
    const name = await screen.findByLabelText('Name');
    await waitFor(() => expect(name).toHaveValue(SEGMENTS[0]?.name));
    fireEvent.change(name, { target: { value: 'Prospects' } });
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json({
          ...SEGMENTS[0],
          description: 'New description',
          statuses: [],
          definition: {},
        }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: ['segment', 'seg-1'] }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(bodyOf(requestsTo('/v1/segments/seg-1').find((r) => r.method === 'PATCH'))).toEqual({
        name: 'Prospects',
        expected: { name: SEGMENTS[0]?.name },
      }),
    );
  });

  it('keeps a local rename for review if a refresh changed the name too', async () => {
    const { user, queryClient } = mountAt('/segments?open=seg-1&tab=filter');
    const name = await screen.findByLabelText('Name');
    await waitFor(() => expect(name).toHaveValue(SEGMENTS[0]?.name));
    fireEvent.change(name, { target: { value: 'Local name' } });
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json({ ...SEGMENTS[0], name: 'Other name' }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: ['segment', 'seg-1'] }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/This segment changed/)).toBeVisible();
    expect(name).toHaveValue('Local name');
    expect(requestsTo('/v1/segments/seg-1').some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('asks before discarding a second edit made after a save', async () => {
    server.use(http.patch('/v1/segments/seg-1', () => HttpResponse.json(SEGMENTS[0])));
    const { user, router } = mountAt('/segments?open=seg-1&tab=filter');
    const rename = async (value: string) => {
      const name = await screen.findByLabelText('Name');
      await waitFor(() => expect(name).toHaveValue(SEGMENTS[0]?.name));
      fireEvent.change(name, { target: { value } });
    };
    await rename('First');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(router.state.location.search).toHaveProperty('tab', 'members'));
    await act(() => router.navigate({ to: '/segments', search: { open: 'seg-1', tab: 'filter' } }));
    await rename('Second');
    act(() => void router.navigate({ to: '/members' }));
    expect(await screen.findByText('Discard changes?')).toBeVisible();
    expect(router.state.location.pathname).toBe('/segments');
  });

  it('clears a description somebody emptied, rather than keeping the old one', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    const box = await screen.findByPlaceholderText('People we would ask to speak at the meetup');
    await waitFor(() => expect(box).toHaveValue('People we would ask to speak at the meetup'));
    await user.clear(box);
    await user.click(await screen.findByRole('button', { name: 'Save' }));

    const saves = () => requestsTo('/v1/segments/seg-1').filter((r) => r.method === 'PATCH');
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(bodyOf(saves()[0]).description).toBe('');
  });

  /**
   * A refetch must not discard typed changes. "Refresh now" and window
   * focus can both refetch status with a new `evaluatedAt`; that data change
   * is not a reason to re-seed the editor.
   */
  it('keeps an unsaved edit when the segment is refetched under it', async () => {
    /*
     * The refetch must return different data: TanStack retains the previous
     * object for a deeply equal response, which would not exercise reseeding.
     * A walk moves `evaluatedAt`, making the fixture reflect that change.
     */
    let walks = 0;
    server.use(
      http.get('/v1/segments/seg-1', () => {
        walks += 1;
        return HttpResponse.json({
          ...(SEGMENTS[0] as Record<string, unknown>),
          evaluatedAt: new Date(Date.UTC(2026, 0, walks)).toISOString(),
        });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    await user.click(await screen.findByRole('button', { name: '+ Condition' }));
    await user.type(await screen.findByLabelText('Search filters'), 'accounts');
    await user.click(await screen.findByRole('button', { name: 'Accounts' }));
    expect(await screen.findAllByTestId('condition-row')).toHaveLength(3);

    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Refresh now' }));
    await screen.findByText(/Updated: 142 people/);
    // The refetch has landed — a second walk was served, with a different
    // `evaluatedAt` on it — and the third row is still there.
    await waitFor(() => expect(walks).toBeGreaterThan(1));
    expect(screen.getAllByTestId('condition-row')).toHaveLength(3);
  });

  /**
   * The builder must respect the language's four-level depth limit.
   * "Match none" is `{not: {any: […]}}`, two levels, so a `none` root with a
   * `none` group inside would reach five and must not be offered.
   */
  it('will not let a "none" group be nested inside a "none" root', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Champions'),
    );
    await user.selectOptions(
      await screen
        .findByTestId('filter-root')
        .then((root) => within(root).getAllByRole('combobox')[0] as HTMLElement),
      'none',
    );
    await user.click(await screen.findByRole('button', { name: '+ Group' }));
    const nested = await screen.findByTestId('filter-group');
    const match = within(nested).getAllByRole('combobox')[0] as HTMLSelectElement;
    const none = within(match).getByRole('option', { name: 'Match none' }) as HTMLOptionElement;
    expect(none.disabled).toBe(true);
    // …and the two that do fit are still offered.
    expect(
      (within(match).getByRole('option', { name: 'Match any' }) as HTMLOptionElement).disabled,
    ).toBe(false);
  });

  it('walks the community on demand and says which of the two happened', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Refresh now' }));
    await waitFor(() => expect(requestsTo('/v1/segments/seg-1/refresh')).toHaveLength(1));
    expect(await screen.findByText(/Updated: 142 people/)).toBeVisible();
  });

  it('re-reads the Members tab after a walk, not just the count above it', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    const memberReads = () =>
      recorded.filter((r) => r.path === '/v1/members' && r.search.get('segment') === 'seg-1')
        .length;
    await waitFor(() => expect(memberReads()).toBeGreaterThan(0));
    const before = memberReads();
    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Refresh now' }));
    await waitFor(() => expect(requestsTo('/v1/segments/seg-1/refresh')).toHaveLength(1));
    // The walk changed who is in it; the table under the header is that list.
    await waitFor(() => expect(memberReads()).toBeGreaterThan(before));
  });
});

describe('history', () => {
  it('shows who entered and who left, newest first', async () => {
    mountAt('/segments?open=seg-1&tab=history');
    expect(await screen.findByText('entered')).toBeVisible();
    expect(await screen.findByText('Priya Raghunathan')).toBeVisible();
    expect(await screen.findByText('left')).toBeVisible();
  });

  /*
   * `GET /v1/segments/{id}/history` returns a reason per transition so the
   * reader can tell whether the person changed or the segment did.
   */
  it('uses the legacy movement fallback without exposing internal hook names', async () => {
    mountAt('/segments?open=seg-1&tab=history');
    expect(await screen.findByText('matched the filter')).toBeVisible();
    expect(screen.getByText('Reason not recorded')).toBeVisible();
    expect(screen.queryByText('added by hand')).toBeNull();
    expect(screen.queryByText(/definition version/)).toBeNull();
  });
});

describe('the member page', () => {
  it('shows the segments a person is in, and which half of each they are in', async () => {
    mountAt('/members/mem-1');
    expect(await screen.findByText('Champions')).toBeVisible();
    const chips = screen.getByTestId('member-segments');
    expect(within(chips).getByText('Meetup speakers')).toBeVisible();
    expect(within(chips).getByRole('button', { name: '+ Tag' })).toBeVisible();
    expect(
      within(chips).queryByRole('button', { name: 'Remove from segment Champions' }),
    ).toBeNull();
    expect(within(chips).getAllByRole('button', { name: /^Remove from segment/ })).toHaveLength(1);
  });

  it('opens tag creation from the member panel', async () => {
    const { user } = mountAt('/members/mem-1');
    const panel = await screen.findByTestId('member-segments');
    await user.click(within(panel).getByRole('button', { name: '+ Tag' }));
    expect(await screen.findByRole('dialog', { name: 'Add a tag' })).toBeVisible();
  });

  it('takes somebody off a segment’s explicit list without touching the filter', async () => {
    const { user } = mountAt('/members/mem-1');
    await screen.findByText('Meetup speakers');
    const chips = screen.getByTestId('member-segments');
    const [remove] = within(chips).getAllByRole('button', { name: /^Remove from segment/ });
    await user.click(remove as HTMLElement);
    await waitFor(() => expect(requestsTo('/v1/segments/seg-2/members/remove')).toHaveLength(1));
    expect(bodyOf(requestsTo('/v1/segments/seg-2/members/remove')[0])).toEqual({
      member_ids: ['mem-1'],
    });
  });

  it('says so when taking somebody off a segment is refused', async () => {
    server.use(
      http.post('/v1/segments/:id/members/remove', () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'this member was erased' } },
          { status: 409 },
        ),
      ),
    );
    const { user } = mountAt('/members/mem-1');
    await screen.findByText('Meetup speakers');
    const chips = screen.getByTestId('member-segments');
    const [remove] = within(chips).getAllByRole('button', { name: /^Remove from segment/ });
    await user.click(remove as HTMLElement);
    expect(await screen.findByText(/this member was erased/)).toBeVisible();
  });

  it('adds somebody to a segment explicitly', async () => {
    const { user } = mountAt('/members/mem-1');
    await screen.findByText('Meetup speakers');
    const chips = screen.getByTestId('member-segments');
    await user.click(within(chips).getByRole('button', { name: '+ Segment' }));
    await user.selectOptions(await screen.findByLabelText('Add to a segment'), 'seg-3');
    await waitFor(() => expect(requestsTo('/v1/segments/seg-3/members')).toHaveLength(1));
    expect(bodyOf(requestsTo('/v1/segments/seg-3/members')[0])).toEqual({
      member_ids: ['mem-1'],
    });
  });
});

it('shows the wire depth budget and emits none as not-any', async () => {
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  await user.click(await screen.findByRole('button', { name: '+ Group' }));
  expect(screen.getByText('level 2 of 4')).toBeVisible();
  expect(screen.getByText('2 of 50')).toBeVisible();
  expect(screen.getByLabelText('Value for Last seen')).toHaveAttribute('type', 'number');
  await user.selectOptions(
    within(screen.getByTestId('filter-root')).getAllByLabelText(
      'How these conditions combine',
    )[0] as HTMLElement,
    'none',
  );
  await waitFor(() =>
    expect(
      recorded
        .filter((r) => r.path === '/v1/segments/preview')
        .some((r) => JSON.stringify(r.body).includes('"not":{"any":')),
    ).toBe(true),
  );
});

it('marks legacy saved searches and an empty explicit segment honestly', async () => {
  server.use(
    http.get('/v1/segments', () =>
      HttpResponse.json({
        segments: [
          {
            id: 'empty',
            name: 'Empty explicit',
            definition: {},
            memberCount: 0,
            enteredLast7d: 0,
            leftLast7d: 0,
          },
          {
            id: 'legacy',
            name: 'Old search',
            definition: { source: 'github' },
            memberCount: 4,
            enteredLast7d: 0,
            leftLast7d: 0,
          },
        ],
      }),
    ),
  );
  mountAt('/segments');
  // "Added by hand" distinguishes explicit membership from a filter without
  // requiring the reader to know the storage terminology.
  expect(await screen.findByText('Added by hand')).toBeVisible();
  expect(screen.getByText('saved search')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Empty explicit' }).closest('tr')).toHaveTextContent('0');
});

// The segment picker must page past 100 so every segment remains available.
it('lists every segment, walking the cursor past the first hundred', async () => {
  const [first] = SEGMENTS;
  server.use(
    http.get('/v1/segments', ({ request }) => {
      const cursor = new URL(request.url).searchParams.get('cursor');
      return cursor === null
        ? HttpResponse.json({
            segments: [{ ...first, id: 'seg-a', name: 'Alpha' }],
            total: 2,
            limit: 100,
            nextCursor: 'page-2',
          })
        : HttpResponse.json({
            segments: [{ ...first, id: 'seg-z', name: 'Zulu' }],
            total: 2,
            limit: 100,
          });
    }),
  );
  const { user } = mountAt('/segments');
  await user.click(await screen.findByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Zulu')).toBeVisible();
  expect(screen.getByText('Alpha')).toBeVisible();
});

// A status or snooze writes a history row (`direction: status`), so it
// must invalidate History even within the app's ten-second staleTime.
it('re-reads the segment history after a status or snooze change', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const { result } = renderHook(
    () => ({ history: useSegmentHistory('seg-1'), status: useSetSegmentStatus() }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const reads = () => recorded.filter((r) => r.path === '/v1/segments/seg-1/history').length;
  await waitFor(() => expect(result.current.history.isSuccess).toBe(true));
  const before = reads();
  await act(() =>
    result.current.status.mutateAsync({
      segmentId: 'seg-1',
      memberIds: ['mem-1', 'mem-2'],
      status: 'contacted',
    }),
  );
  await waitFor(() => expect(reads()).toBe(before + 1));
});

/**
 * An existing segment opens on its members under a description of what
 * it is. The filter editor has its own Save and Cancel; a new segment
 * opens directly in the editor.
 */
describe('one segment, as it opens', () => {
  it('opens on Members under a hero: the filter as chips, the hand-added, the count', async () => {
    mountAt('/segments?open=seg-1');
    expect(await screen.findByTestId('segment-sentence')).toHaveTextContent(
      'company contains Acme and last seen in the last 30 days',
    );
    expect(screen.getByTestId('segment-member-count')).toHaveTextContent('412 people');
    expect(screen.getByTestId('segment-summary')).toHaveTextContent(
      '+12 entered · −4 left this week',
    );
    const tabs = screen.getByRole('link', { name: 'Members 412' }).closest('nav') as HTMLElement;
    expect(within(tabs).getByRole('link', { name: 'Members 412' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(tabs).getByRole('link', { name: 'Movement 16' })).toBeVisible();
    // The editor is not on screen until somebody asks for it.
    expect(screen.queryByPlaceholderText('Champions')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('keeps an "or" whole rather than splitting it into chips that read as "and"', async () => {
    server.use(
      http.get('/v1/segments/:id', ({ params }) =>
        params.id === 'fields'
          ? HttpResponse.json({ fields: SEGMENT_FIELDS })
          : HttpResponse.json({
              ...SEGMENTS[0],
              id: 'seg-12',
              explicitCount: 0,
              definition: {
                filter: {
                  any: [
                    { field: 'contact.company', op: 'contains', value: 'Acme' },
                    { field: 'contact.company', op: 'contains', value: 'Initech' },
                  ],
                },
              },
            }),
      ),
    );
    mountAt('/segments?open=seg-12');
    expect(await screen.findByTestId('segment-sentence')).toHaveTextContent(
      'company contains Acme or company contains Initech',
    );
    expect(screen.queryByText(/added by hand/)).toBeNull();
  });

  it('opens a new segment on the editor, with Create and Cancel beside it', async () => {
    const { router, user } = mountAt('/segments?open=new');
    expect(await screen.findByPlaceholderText('Champions')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });

  it('edits the filter from the hero, and Cancel puts the saved one back', async () => {
    const { router, user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('link', { name: 'Edit' }));
    const name = await screen.findByPlaceholderText('Champions');
    await waitFor(() => expect(name).toHaveValue('Champions'));
    await user.type(name, ' (draft)');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(router.state.location.search).toEqual({ open: 'seg-1' }));
    expect(requestsTo('/v1/segments/seg-1').filter((r) => r.method === 'PATCH')).toHaveLength(0);
    await user.click(await screen.findByRole('link', { name: 'Edit' }));
    await waitFor(() => expect(screen.getByPlaceholderText('Champions')).toHaveValue('Champions'));
  });

  it('gives Notes a tab of its own, with how many there are', async () => {
    const note = (id: string) => ({
      id,
      targetType: 'segment',
      targetId: 'seg-1',
      body: 'Asked to speak in March.',
      createdAt: '2026-09-16T12:00:00.000Z',
      redactedAt: null,
      createdBy: { type: 'api', id: null },
    });
    server.use(
      http.get('/v1/notes', () => HttpResponse.json({ notes: [note('n-1'), note('n-2')] })),
    );
    const { user } = mountAt('/segments?open=seg-1');
    const tab = await screen.findByRole('link', { name: 'Notes · 2' });
    await user.click(tab);
    expect(await screen.findByLabelText('Add a note')).toBeVisible();
    expect(screen.getAllByText('Asked to speak in March.')).toHaveLength(2);
  });

  it('sets one person’s status from the pill on their row', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: /^Status for / }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Blocked' }));
    await waitFor(() => expect(postsTo('/v1/segments/seg-1/members/mem-1/status')).toHaveLength(1));
    expect(bodyOf(postsTo('/v1/segments/seg-1/members/mem-1/status')[0])).toEqual({
      status: 'blocked',
    });
  });

  it('focuses the matching status select when its Tone label is clicked', async () => {
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    await user.click(await screen.findByRole('button', { name: /Workflow statuses/ }));
    const statuses = within(await screen.findByRole('region', { name: 'Statuses' }));
    const labels = await statuses.findAllByText('Tone');
    await user.click(labels[1] as HTMLElement);
    expect(statuses.getByRole('combobox', { name: 'Tone for Blocked' })).toHaveFocus();
  });

  it('adds a status to the vocabulary from the Members tab, keeping the ones there', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Add a status' }));
    await user.type(await screen.findByRole('textbox', { name: 'New status' }), 'Speaking{Enter}');
    const saves = () => requestsTo('/v1/segments/seg-1').filter((r) => r.method === 'PATCH');
    await waitFor(() => expect(saves()).toHaveLength(1));
    const body = bodyOf(saves()[0]);
    expect(body).toEqual({
      append_status: { key: 'speaking', label: 'Speaking', tone: 'accent' },
    });
  });

  it('waits for composition to finish and locks a pending status until the save settles', async () => {
    const gate = deferredResponse();
    let posted = 0;
    server.use(
      http.patch('/v1/segments/seg-1', async () => {
        posted++;
        await gate.promise;
        return HttpResponse.json(SEGMENTS[0]);
      }),
    );
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Add a status' }));
    const input = screen.getByLabelText('New status');
    try {
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: 'Review 日本' } });
      expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
      expect(input).toBeEnabled();
      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(posted).toBe(1));
      expect(input).toBeDisabled();
    } finally {
      gate.resolve();
    }
    expect(await screen.findByText('Added “Review 日本”.')).toBeVisible();
  });

  it('searches inside the segment', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.type(await screen.findByLabelText('Search in this segment'), 'priya');
    await waitFor(() =>
      expect(
        recorded.some(
          (r) =>
            r.path === '/v1/members' &&
            r.search.has('include') &&
            r.search.get('segment') === 'seg-1' &&
            r.search.get('query') === 'priya',
        ),
      ).toBe(true),
    );
  });
});
