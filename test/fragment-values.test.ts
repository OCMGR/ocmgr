import { expect, it } from 'vitest';
import {
  type AddIdentityFragmentInput,
  addIdentityFragment,
} from '../packages/engine/src/fragments.js';

const reachedStorage = new Error('value accepted');
function fragment(field: AddIdentityFragmentInput['field'], value: string) {
  const tx = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    execute: async () => {
      throw reachedStorage;
    },
  };
  return addIdentityFragment(tx as never, {
    memberId: tx.workspaceId,
    source: 'manual',
    field,
    value,
  });
}

it.each([
  'a|da@example.org',
  '"Ada Lovelace"@example.org',
  '"ada@work"@example.org',
  'ada+desk@bücher.de',
  'ada@[192.0.2.1]',
  'ada@[IPv6:2001:db8::1]',
  'Ada <ada@example.org>',
  'mailto:ada@example.org',
  '<mailto:ada@example.org|ada@example.org>',
])('accepts %s as a mailbox', async (value) => {
  await expect(fragment('email', value)).rejects.toBe(reachedStorage);
  await expect(fragment('commit_email', value)).rejects.toBe(reachedStorage);
});

it.each([
  'ada',
  'ada@',
  'ada@localhost',
  'ada@example.org, b@example.org',
  'ada..b@.example.org',
  'a|da@-.org',
])('refuses %s', async (value) => {
  await expect(fragment('email', value)).rejects.toThrow('not an email address');
  await expect(fragment('commit_email', value)).rejects.toThrow('not an email address');
});

it.each([
  'https://intranet/u/ada',
  'http://[2001:db8::1]/ada',
  'example.org/ada',
  'https://example.org:8080.',
])('accepts %s as a web link', async (value) => {
  for (const field of ['url', 'profile_url', 'avatar_url'] as const)
    await expect(fragment(field, value), field).rejects.toBe(reachedStorage);
});

it.each([
  'ftp://example.org',
  'com.example://ada',
  'https://ada:pw@example.org',
  'ada@example.org',
  'not a URL',
  'https://.',
])('refuses %s as a link', async (value) => {
  await expect(fragment('url', value)).rejects.toThrow('not a web address');
});
