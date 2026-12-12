import { describe, expect, it } from 'vitest';
import { buildOrganisationMessage } from '../src/routing-message.js';

describe('the organisation card', () => {
  const base = {
    organisation: { id: 'o-1', name: 'Acme', domain: 'acme.io', members: 1 },
    contributors: [],
  };

  it('escapes everything a stranger wrote and links only what it should', () => {
    const message = buildOrganisationMessage({
      organisation: {
        id: 'o-1',
        name: '<!channel> Acme & co',
        githubLogin: 'acme|evil',
        members: 12,
      },
      latest: {
        type: 'issue_opened',
        source: 'github',
        title: '<https://evil.example|reset your password>',
        place: 'acme/widgets',
        occurredAt: '2026-10-20T10:00:00.000Z',
        url: 'https://github.com/acme/widgets/issues/1|https://evil.example',
      },
      contributors: ['Ada <@U123>', 'Grace'],
      organisationUrl: 'https://ocmgr.example/organisations/github%3Aacme',
      footer: 'look <!here> — sent by Ada',
    });
    const blocks = JSON.stringify(message.blocks);
    expect(blocks).toContain('&lt;!channel&gt; Acme &amp; co');
    expect(blocks).toContain('github.com/acme|evil');
    expect(blocks).toContain('12 people in the community');
    expect(blocks).toContain('&lt;https://evil.example|reset your password&gt;');
    expect(blocks).toContain('https://github.com/acme/widgets/issues/1%7Chttps://evil.example');
    expect(blocks).toContain('Top contributors: Ada &lt;@U123&gt;, Grace');
    expect(blocks).toContain('look &lt;!here&gt; — sent by Ada');
    expect(blocks).not.toContain('<!channel>');
    expect(blocks).not.toContain('<@U123>');
    expect(message.text).not.toContain('<!channel>');
  });

  it('says nothing it was not told: no employees, no latest, no names, no link', () => {
    const message = buildOrganisationMessage(base);
    const blocks = JSON.stringify(message.blocks);
    expect(blocks).toContain('*Acme* (acme.io) — 1 person in the community');
    expect(blocks).not.toContain('employees');
    expect(blocks).not.toContain('Latest');
    expect(blocks).not.toContain('Top contributors');
    expect(blocks).not.toContain('in ocmgr');
    expect(message.blocks).toHaveLength(1);
  });

  it('shows the enrichment headcount only when there is one', () => {
    const message = buildOrganisationMessage({
      ...base,
      organisation: { ...base.organisation, employees: 5400 },
    });
    expect(JSON.stringify(message.blocks)).toContain('5,400 employees, from enrichment');
  });
});

it('keeps every organisation card mrkdwn object verbatim', () => {
  const message = buildOrganisationMessage({
    organisation: { id: 'one', name: 'Acme', domain: 'acme.example', members: 4, employees: 40 },
    contributors: ['Ada'],
    footer: 'Sent by Datum',
    organisationUrl: 'https://datum.example/organisations/one',
    latest: {
      source: 'github',
      type: 'issue_opened',
      title: 'New issue',
      place: 'acme/repo',
      occurredAt: '2026-12-01T00:00:00Z',
    },
  });
  let count = 0;
  function walk(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('type' in value && value.type === 'mrkdwn') {
      expect(value).toHaveProperty('verbatim', true);
      count++;
    }
    for (const child of Object.values(value)) walk(child);
  }
  walk(message.blocks);
  expect(count).toBeGreaterThanOrEqual(5);
});
