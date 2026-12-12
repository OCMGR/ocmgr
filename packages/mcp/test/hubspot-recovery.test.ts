import { expect, it, vi } from 'vitest';
import { ResolveHubspotConflictInput } from '../src/schemas/sinks.js';
import { resolve_hubspot_conflict } from '../src/tools/sinks.js';

const input = {
  delivery_id: '11111111-1111-4111-8111-111111111111',
  retired_member_id: '22222222-2222-4222-8222-222222222222',
  retired_contact_id: '4207',
};

it('defaults to read-only preview and requires a confirmed provider version for clearing', () => {
  expect(ResolveHubspotConflictInput.parse(input)).toMatchObject({ dry_run: true, confirm: false });
  expect(() => ResolveHubspotConflictInput.parse({ ...input, dry_run: false })).toThrow();
  expect(() =>
    ResolveHubspotConflictInput.parse({ ...input, dry_run: false, confirm: true }),
  ).toThrow();
  expect(() =>
    ResolveHubspotConflictInput.parse({ ...input, retired_contact_id: 'private@example.test' }),
  ).toThrow();
});

it('requires admin before calling a provider runtime', () => {
  const runtime = vi.fn();
  expect(() =>
    resolve_hubspot_conflict.handler(
      { adminEnabled: false, writeEnabled: true, sinkResolveHubspotConflict: runtime } as never,
      ResolveHubspotConflictInput.parse(input),
    ),
  ).toThrow(/admin scope/);
  expect(runtime).not.toHaveBeenCalled();
});

it('passes the reviewed input to the network capability without opening a tenant transaction around it', async () => {
  const runtime = vi.fn().mockResolvedValue({ status: 'preview' });
  const run = vi.fn();
  const parsed = ResolveHubspotConflictInput.parse(input);
  await resolve_hubspot_conflict.handler(
    { adminEnabled: true, writeEnabled: true, sinkResolveHubspotConflict: runtime, run } as never,
    parsed,
  );
  expect(runtime).toHaveBeenCalledWith(parsed);
  expect(run).not.toHaveBeenCalled();
});
