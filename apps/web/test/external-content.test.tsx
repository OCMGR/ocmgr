import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ssoSignInUrl } from '../src/api/auth.js';
import { activityHref, safeHref, webHref } from '../src/lib/href.js';
import { connectionHref, localCallback, providerHref } from '../src/lib/redirect.js';
import { agentSendToast } from '../src/screens/member/send-card.js';
import { HumanSteps } from '../src/screens/SourceFacts.js';
import { UserAvatar } from '../src/ui/UserAvatar.js';

it.each([
  'javascript:alert(1)',
  'java\nscript:alert(1)',
  'data:text/html,example',
  'blob:https://example.org/test',
  '//example.org/path',
  'https://person@example.org/',
  'https://example.org/\\other',
  'https://',
])('keeps untrusted URL %s out of navigations and run actions', (raw) => {
  expect(webHref(raw, true)).toBeUndefined();
  expect(safeHref(raw)).toBeUndefined();
  expect(activityHref({ ref: raw })).toBeUndefined();
  expect(agentSendToast('Ada', 'cr_demo', { sent: true, sessionUrl: raw }).action).toBeUndefined();
});

it('limits bare hostnames and mail links to profile fields', () => {
  expect(safeHref('example.org/ada')).toBe('https://example.org/ada');
  expect(safeHref('mailto:ada@example.org')).toBe('mailto:ada@example.org');
  expect(webHref('mailto:ada@example.org')).toBeUndefined();
  expect(activityHref({ ref: 'team/repo' })).toBeUndefined();
  expect(activityHref({ url: 'id:42', ref: 'https://example.org/post' })).toBe(
    'https://example.org/post',
  );
});

it('renders connector copy as text and only links valid web addresses', () => {
  const copy = '<img src="example" alt="untrusted">';
  const { container } = render(
    <HumanSteps
      steps={[
        { what_to_say: copy, human_url: 'javascript:alert(1)' },
        { what_to_say: 'Read the guide', human_url: 'https://example.org/guide' },
      ]}
    />,
  );
  expect(screen.getByText(copy)).toBeVisible();
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('javascript:alert(1)')).toBeVisible();
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.org/guide');
});

it('accepts a URL-encoded user ID from the local avatar service', () => {
  const image = '/auth/avatar/id%40example.org?v=abc';
  const { container } = render(
    <UserAvatar size={28} user={{ name: 'Ada', email: 'ada@example.org', image }} />,
  );
  expect(container.querySelector('img')).toHaveAttribute('src', image);
});

it.each([
  '/auth/avatar/%2e%2e?v=abc',
  '/auth/avatar/.?v=abc',
  'https://other.example/photo',
  '/auth/sign-out',
  '/auth/avatar/../context?v=abc',
])('shows the initial instead of loading %s as a user photo', (image) => {
  const { container } = render(
    <UserAvatar size={28} user={{ name: 'Ada', email: 'ada@example.org', image }} />,
  );
  expect(screen.getByText('A')).toBeVisible();
  expect(container.querySelector('img')).toBeNull();
});

it('limits authorization to the expected destination for each flow', () => {
  const github = 'https://github.com/login/oauth/authorize?state=one';
  const slack = 'https://slack.com/openid/connect/authorize?state=two';
  expect(providerHref(github, 'github')).toBe(github);
  expect(providerHref(slack, 'slack')).toBe(slack);
  expect(() => providerHref(slack, 'github')).toThrow();
  expect(() => providerHref('https://github.com/other', 'github')).toThrow();
  expect(() => providerHref('http://github.com/login/oauth/authorize', 'github')).toThrow();
  expect(() => providerHref('https://other.example/auth/sso/start', 'sso')).toThrow();
  expect(() => providerHref('/settings', 'sso')).toThrow();
  expect(() => providerHref('https://other.example/connect/gateway/start', 'connect')).toThrow();
  expect(connectionHref('/connect/gateway/callback')).toBeUndefined();
  expect(connectionHref('/connect/piece%3Ahubspot/start?connection=one&scopes=sinks')).toBe(
    'http://ocmgr.test/connect/piece%3Ahubspot/start?connection=one&scopes=sinks',
  );
});

it('checks both callback and fallback after normalization without changing signed queries', () => {
  for (const value of [
    '/a/..//other.example',
    '/%2Fother.example',
    '/%255cother.example',
    'http://user@ocmgr.test/',
    'blob:http://ocmgr.test/id',
    '/l/public-link',
  ]) {
    expect(localCallback(value, '/account')).toBe('/account');
    expect(localCallback(null, value)).toBe('/');
  }
  const path =
    '/auth/oauth2/authorize?client_id=one&redirect_uri=https%3A%2F%2Fclient.test&sig=a%2Bb';
  expect(localCallback(path)).toBe(path);
  expect(new URL(ssoSignInUrl('one', '//other.example')).searchParams.has('callbackURL')).toBe(
    false,
  );
});
