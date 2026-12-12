import { DiscoveryOptions, PieceCredentialError } from '@ocmgr/core';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';

const FormId = z.string().regex(/^[A-Za-z0-9]{6,32}$/);
const Form = z.object({ id: FormId, title: z.string().max(1000) });
const Page = z.object({
  items: z.array(Form).max(200),
  page_count: z.number().int().nonnegative(),
});
const Field = z.object({
  type: z.string(),
  ref: z.string().optional(),
  title: z.string().max(2000).optional(),
  properties: z.object({ fields: z.array(z.unknown()).max(2000).optional() }).optional(),
});

/** Only form labels and email question refs leave discovery, never responses. */
export async function discoverTypeform(
  credentials: Readonly<Record<string, string>>,
  options: DiscoveryOptions = {},
  fetch: typeof globalThis.fetch = policyFetch,
) {
  options = DiscoveryOptions.parse(options);
  const token = credentials.access_token ?? credentials.accessToken ?? credentials.token;
  if (!token) throw new PieceCredentialError('Authorize Typeform before choosing a form.');
  const read = async (path: string) => {
    const response = await fetch(`https://api.typeform.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new PieceCredentialError(
        response.status === 401 || response.status === 403
          ? 'Reconnect Typeform with forms:read permission, then retry discovery.'
          : response.status === 429
            ? 'Typeform is rate limiting discovery. Wait briefly, then retry.'
            : 'Could not read Typeform forms. Retry discovery.',
      );
    }
    return readJsonBounded(response, { maxBytes: 2 * 1024 * 1024, timeoutMs: 15000 });
  };
  // Validate the requested ID before any provider request.
  const selected = options.resourceId ? FormId.parse(options.resourceId) : undefined;
  const page = options.page ?? 1;
  const result = selected
    ? { items: [], page_count: 0 }
    : Page.parse(await read(`/forms?page=${page}&page_size=200`));
  let form:
    | { id: string; name: string; emailQuestions: { ref: string; name: string }[] }
    | undefined;
  if (selected) {
    const detail = Form.extend({ fields: z.array(z.unknown()).max(2000).default([]) }).parse(
      await read(`/forms/${selected}`),
    );
    if (detail.id !== selected) throw new Error('Typeform returned a different form.');
    const pending = [...detail.fields];
    const questions = new Map<string, string>();
    let seen = 0;
    while (pending.length) {
      if (++seen > 2000) throw new Error('Typeform field discovery exceeds the supported bound.');
      const field = Field.parse(pending.shift());
      if (field.type === 'email' && field.ref && /^[A-Za-z0-9_-]{1,128}$/.test(field.ref))
        questions.set(field.ref, field.title ?? field.ref);
      pending.push(...(field.properties?.fields ?? []));
    }
    form = {
      id: detail.id,
      name: detail.title,
      emailQuestions: [...questions].map(([ref, name]) => ({ ref, name })),
    };
  }
  return {
    forms: result.items.map((f) => ({ id: f.id, name: f.title })),
    page,
    hasMore: page < result.page_count,
    ...(form ? { form } : {}),
  };
}
