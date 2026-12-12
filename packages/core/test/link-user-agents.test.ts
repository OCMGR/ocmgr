import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BOT_AGENTS,
  classifyUserAgent,
  datacenterShapedUserAgent,
  type LinkUaClass,
  PREVIEW_AGENTS,
  SCANNER_AGENTS,
  USER_AGENT_CAP,
} from '../src/link-user-agents.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/link-user-agents.json', import.meta.url), 'utf8'),
) as { agents: { class: LinkUaClass; ua: string }[] };

describe('tracked-link user-agent classification (ADR 0046)', () => {
  it.each(fixture.agents.map((agent) => [agent.class, agent.ua] as const))(
    'classifies a real agent as %s: %s',
    (expected, ua) => {
      expect(classifyUserAgent(ua)).toBe(expected);
    },
  );

  it('covers every unfurler the hand-off names, and some of each class', () => {
    const previews = fixture.agents.filter((agent) => agent.class === 'preview');
    for (const name of [
      'Slackbot-LinkExpanding',
      'Discordbot',
      'Twitterbot',
      'facebookexternalhit',
      'LinkedInBot',
      'TelegramBot',
      'WhatsApp',
      'Iframely',
    ])
      expect(
        previews.some((agent) => agent.ua.includes(name)),
        name,
      ).toBe(true);
    for (const cls of ['browser', 'bot', 'preview', 'scanner', 'unknown'] as const)
      expect(
        fixture.agents.some((agent) => agent.class === cls),
        cls,
      ).toBe(true);
  });

  it('calls any HEAD a preview, whatever it claims to be', () => {
    const chrome = fixture.agents.find((agent) => agent.class === 'browser')?.ua;
    expect(classifyUserAgent(chrome, 'HEAD')).toBe('preview');
    expect(classifyUserAgent(chrome, 'GET')).toBe('browser');
    expect(classifyUserAgent(undefined)).toBe('unknown');
  });

  it('keeps every rule named, so a reader of the list knows who it is', () => {
    for (const rule of [...SCANNER_AGENTS, ...PREVIEW_AGENTS, ...BOT_AGENTS])
      expect(rule.name.length).toBeGreaterThan(1);
  });

  it('marks desktop Linux browser strings as datacenter-shaped, and not phones or Chromebooks', () => {
    const shaped = (ua: string) => datacenterShapedUserAgent(ua);
    expect(
      shaped(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      ),
    ).toBe(true);
    expect(
      shaped(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.102 Mobile Safari/537.36',
      ),
    ).toBe(false);
    expect(
      shaped(
        'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      ),
    ).toBe(false);
  });

  it('reads a hostile header in bounded time, at most USER_AGENT_CAP characters of it', () => {
    // Hostile headers must not delay the request before it reaches a limiter.
    for (const header of [
      `Mozilla/5.0 (${')'.repeat(16_000)}`,
      `Mozilla/5.0 (${'('.repeat(16_000)}`,
      `Mozilla/5.0 (a) ${'Chrome'.repeat(3_000)}`,
      '/'.repeat(16_000),
    ]) {
      const started = performance.now();
      for (let i = 0; i < 20; i += 1) {
        classifyUserAgent(header);
        datacenterShapedUserAgent(header);
      }
      expect(performance.now() - started).toBeLessThan(100);
    }
    expect(classifyUserAgent(`Mozilla/5.0 (${')'.repeat(16_000)}`)).toBe('unknown');
    // What sits past the cap is not read at all.
    expect(classifyUserAgent(`Mozilla/5.0 (X) ${'x'.repeat(USER_AGENT_CAP)} Chrome/1`)).toBe(
      'unknown',
    );
  });

  it('still needs the whole browser shape', () => {
    expect(classifyUserAgent('Mozilla/5.0 (X11) Gecko/20100101 Firefox/130.0')).toBe('browser');
    expect(classifyUserAgent('Mozilla/5.0 () Chrome/130')).toBe('unknown');
    expect(classifyUserAgent('Mozilla/5.0 (X11 Chrome/130')).toBe('unknown');
    expect(classifyUserAgent('Mozilla/5.0 Chrome/130')).toBe('unknown');
    expect(classifyUserAgent('Opera/9.0 (X11) Chrome/130')).toBe('unknown');
  });
});
