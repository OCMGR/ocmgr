import { describe, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { discoverTypeform } from '../src/typeform-discovery.js';
import { context } from './breadth-fakes.js';

const credentials = { access_token: 'private-test-token' };
const list = {
  items: [{ id: 'Abcd1234', title: 'Community survey', private: 'omit' }],
  page_count: 3,
};

describe('Typeform setup discovery', () => {
  it('pages forms and exposes only labels and nested email references, never answers', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(list))
      .mockResolvedValueOnce(
        Response.json({
          id: 'Abcd1234',
          title: 'Community survey',
          answers: [{ email: 'private@example.com' }],
          fields: [
            { type: 'long_text', ref: 'feedback', title: 'Private question' },
            {
              type: 'group',
              properties: {
                fields: [
                  { type: 'email', ref: 'work_email', title: 'Work email' },
                  { type: 'email', ref: '../unsafe', title: 'Invalid reference' },
                ],
              },
            },
          ],
        }),
      );
    const connector = createPieceConnector(pieceMapping('typeform'), { discoveryFetch: fetcher });
    const ctx = context(connector.configSchema.parse({}));
    const listed = await connector.discover(ctx, { page: 2 });
    expect(listed).toEqual({
      forms: [{ id: 'Abcd1234', name: 'Community survey' }],
      page: 2,
      hasMore: true,
    });
    const result = await connector.discover(ctx, { resourceId: 'Abcd1234' });
    expect(result).toEqual({
      forms: [],
      page: 1,
      hasMore: false,
      form: {
        id: 'Abcd1234',
        name: 'Community survey',
        emailQuestions: [{ ref: 'work_email', name: 'Work email' }],
      },
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://api.typeform.com/forms?page=2&page_size=200',
      'https://api.typeform.com/forms/Abcd1234',
    ]);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      headers: { Authorization: 'Bearer token' },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|Private|answers/);
  });
  it('requires authorization and validates resource IDs and page bounds before network access', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(discoverTypeform({}, {}, fetcher)).rejects.toThrow('Authorize');
    for (const options of [{ resourceId: '../private' }, { page: 0 }, { page: 10001 }])
      await expect(discoverTypeform(credentials, options, fetcher)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429, 500])('gives a safe actionable error for HTTP %i', async (status) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('private-test-token', { status }));
    await expect(discoverTypeform(credentials, {}, fetcher)).rejects.toThrow(
      status === 429 ? 'rate limiting' : status === 500 ? 'Retry discovery' : 'forms:read',
    );
  });
  it('rejects a response for a different form', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'Other123', title: 'Other form' }));
    await expect(
      discoverTypeform(credentials, { resourceId: 'Abcd1234' }, fetcher),
    ).rejects.toThrow('different form');
  });
  it('allows authorization before selection but refuses verification and import until a form is chosen', async () => {
    const invoke = vi.fn();
    const connector = createPieceConnector(pieceMapping('typeform'), { invoke });
    const ctx = context(connector.configSchema.parse({}));
    expect(await connector.verify?.(ctx)).toMatchObject({
      ok: false,
      message: expect.stringContaining('Choose a Typeform form'),
    });
    await expect(connector.backfill(ctx, null)).rejects.toThrow('Choose a Typeform form');
    expect(invoke).not.toHaveBeenCalled();
  });
});
