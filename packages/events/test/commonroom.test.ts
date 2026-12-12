/**
 * The Common Room format, checked against the example payloads their webhook
 * documentation publishes, kept in `fixtures/commonroom-webhooks.json`. The
 * payloads are the contract; if they are re-extracted and a field is renamed,
 * these fail.
 *
 * Two assertions carry the weight:
 *
 * 1. **Every key we render is a key they document.** Not the other way round —
 *    we render a small subset, deliberately, and their own policy makes an
 *    absent field a consumer's problem to tolerate. A key they have never
 *    published is a key no consumer parses, so it is the failure worth having.
 * 2. **Types match where both sides have the field**, so `timestamp` cannot
 *    become a number or `allEmails` a string.
 *
 * Plus the two that are about us rather than about them: no payload path ever
 * carries message text (ADR 0007), and a native event recorded with the
 * personal-data gate closed renders a contact with no address in it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  activityTypeName,
  CATALOGUE_BY_TOPIC,
  COMMONROOM_TOPICS,
  DerivedTopicError,
  eventProfile,
  parsePayload,
  renderCommonRoom,
  renderContactsMatching,
  SPEC_VERSION,
  serviceName,
  workflowId,
} from '../src/index.js';

const EXAMPLES = fileURLToPath(new URL('./fixtures/commonroom-webhooks.json', import.meta.url));

type Doc = Record<string, unknown>;

/** Their four documented payloads: the wrapper and one of each body type. */
function vendored(): { wrapper: Doc; contact: Doc; organization: Doc; activity: Doc } {
  const examples = JSON.parse(readFileSync(EXAMPLES, 'utf8')) as Record<string, Doc>;
  expect(Object.keys(examples)).toEqual(['wrapper', 'contact', 'organization', 'activity']);
  return {
    wrapper: examples.wrapper as Doc,
    contact: examples.contact as Doc,
    organization: examples.organization as Doc,
    activity: examples.activity as Doc,
  };
}

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/** Every key of `rendered` is a key of `example`, with the same JSON type. */
function subsetOf(rendered: Record<string, unknown>, example: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(rendered)) {
    expect(Object.hasOwn(example, key), `Common Room does not document "${key}"`).toBe(true);
    expect(typeOf(value), `type of "${key}"`).toBe(typeOf(example[key]));
  }
}

const PUBLIC_URL = 'https://ocmgr.example';
const WS = '018f0000-0000-7000-8000-000000000001';
const EV = '018f0000-0000-7000-8000-0000000000ff';
const M1 = '018f0000-0000-7000-8000-000000000010';
const AT = '2026-09-09T10:00:00.000Z';
const envelope = { specversion: SPEC_VERSION, event_id: EV, workspace_id: WS, occurred_at: AT };

describe('the Common Room renderer', () => {
  it('renders a contact whose keys Common Room documents', () => {
    const out = renderCommonRoom(
      'member.created',
      {
        ...envelope,
        member_id: M1,
        sources: ['github'],
        profile: {
          name: 'Ada Lovelace',
          title: 'Engineer',
          company: 'Acme',
          email: 'ada@acme.io',
          commit_email: 'ada@users.noreply.github.com',
          avatar_url: 'https://avatars.example/ada.png',
          profile_url: ['https://github.com/ada', 'https://www.linkedin.com/in/ada'],
        },
      },
      { publicUrl: PUBLIC_URL },
    );
    expect(out?.topic).toBe('commonroom.contact');
    const p = out?.body.payload as Record<string, unknown>;
    subsetOf(p, vendored().contact);
    expect(p.type).toBe('member');
    expect(p.version).toBe('202304');
    expect(p.fullName).toBe('Ada Lovelace');
    expect(p.primaryEmail).toBe('ada@acme.io');
    expect(p.allEmails).toEqual(['ada@acme.io', 'ada@users.noreply.github.com']);
    expect(p.github).toBe('ada');
    expect(p.githubUrl).toBe('https://github.com/ada');
    // Theirs is `in/msanford`, so ours is `in/ada` rather than `ada`.
    expect(p.linkedIn).toBe('in/ada');
    expect(p.commonRoomContactLink).toBe(`${PUBLIC_URL}/members/${M1}`);
  });

  it('holds back everything the gate holds back, because the row never had it', () => {
    const attrs = { name: 'Ada Lovelace', email: 'ada@acme.io', avatar_url: 'https://a/b.png' };
    const out = renderCommonRoom(
      'member.created',
      // Built the way a hook builds it: through `eventProfile`, gate closed.
      { ...envelope, member_id: M1, sources: ['github'], profile: eventProfile(attrs, false) },
      { publicUrl: PUBLIC_URL },
    );
    const p = out?.body.payload as Record<string, unknown>;
    expect(p.fullName).toBe('Ada Lovelace');
    for (const key of ['primaryEmail', 'allEmails', 'avatarUrl', 'githubUrl', 'github']) {
      expect(p[key], key).toBeUndefined();
    }
  });

  it('renders an organisation whose keys Common Room documents', () => {
    const out = renderCommonRoom(
      'organisation.created',
      {
        ...envelope,
        organisation_id: '018f0000-0000-7000-8000-000000000080',
        key: 'domain:acme.io',
        kind: 'domain',
        name: 'Acme',
        domain: 'acme.io',
        github_login: null,
      },
      { publicUrl: PUBLIC_URL },
    );
    expect(out?.topic).toBe('commonroom.organization');
    const p = out?.body.payload as Record<string, unknown>;
    subsetOf(p, vendored().organization);
    expect(p.version).toBe('202304');
    expect(p.commonRoomOrgLink).toBe(`${PUBLIC_URL}/organisations?open=domain%3Aacme.io`);
    // Ours counts community members, theirs counts staff. Never the same field.
    expect(p.employeeCount).toBeUndefined();
  });

  it('renders nothing for an organisation whose name the personal-data gate withheld', () => {
    // A one-person organisation with personal data off is announced by id
    // alone (ADR 0017's amendment), and a Common Room organisation
    // is its name, so there is no organisation to render.
    expect(
      renderCommonRoom(
        'organisation.created',
        { ...envelope, organisation_id: '018f0000-0000-7000-8000-000000000080', kind: 'domain' },
        { publicUrl: PUBLIC_URL },
      ),
    ).toBeUndefined();
  });

  it('renders an activity whose keys Common Room documents, and never its content', () => {
    const out = renderCommonRoom(
      'activity.created',
      {
        ...envelope,
        activity_id: '018f0000-0000-7000-8000-000000000040',
        member_id: M1,
        identity_id: '018f0000-0000-7000-8000-000000000020',
        connection_id: '018f0000-0000-7000-8000-000000000030',
        source: 'github',
        type: 'github.issue_opened',
        ref: 'acme/widgets#412',
        activity_at: AT,
      },
      { publicUrl: PUBLIC_URL },
    );
    expect(out?.topic).toBe('commonroom.activity');
    const p = out?.body.payload as Record<string, unknown>;
    subsetOf(p, vendored().activity);
    expect(p.version).toBe('202506');
    expect(p.activityType).toBe('GithubIssueOpened');
    expect(p.serviceName).toBe('GitHub');
    expect(p.title).toBe('acme/widgets#412');
    expect(p.timestamp).toBe(AT);
    // ADR 0007. Not empty, not null: absent.
    expect(Object.hasOwn(p, 'content')).toBe(false);
    // The member block is a contact, and is checked against the contact shape
    // because that is what Common Room nests there.
    subsetOf(p.member as Record<string, unknown>, vendored().contact);
  });

  it('renders contacts-matching with the segment as the workflow', () => {
    const body = renderContactsMatching(
      { memberId: M1, profile: { name: 'Ada Lovelace' } },
      { id: '018f0000-0000-7000-8000-000000000090', name: 'Champions' },
      EV,
      { publicUrl: PUBLIC_URL },
    );
    subsetOf(body.payload as Record<string, unknown>, vendored().contact);
    expect(body.source.type).toBe('workflow');
    expect(body.source.name).toBe('Champions');
    expect(body.source.id).toBeGreaterThan(0);
    expect(Number.isSafeInteger(body.source.id)).toBe(true);
  });

  it('matches the wrapper Common Room documents', () => {
    const out = renderCommonRoom(
      'member.created',
      { ...envelope, member_id: M1, sources: ['github'] },
      { publicUrl: PUBLIC_URL },
    );
    const body = out?.body as unknown as Doc;
    const w = vendored().wrapper;
    expect(Object.keys(body).sort()).toEqual(Object.keys(w).sort());
    for (const key of Object.keys(w)) {
      expect(typeOf(body[key]), key).toBe(typeOf(w[key]));
    }
    const source = body.source as Doc;
    const theirSource = w.source as Doc;
    for (const key of Object.keys(theirSource)) {
      expect(typeOf(source[key]), `source.${key}`).toBe(typeOf(theirSource[key]));
    }
  });

  it('renders nothing for the topics Common Room has no shape for', () => {
    for (const topic of ['member.merged', 'member.split', 'member.redacted', 'routing.delivered']) {
      expect(renderCommonRoom(topic, { ...envelope, member_id: M1 }), topic).toBeUndefined();
    }
  });

  it('leaves the links out rather than pointing them at nowhere', () => {
    const out = renderCommonRoom('member.created', {
      ...envelope,
      member_id: M1,
      sources: ['github'],
    });
    const p = out?.body.payload as Record<string, unknown>;
    expect(p.commonRoomContactLink).toBeUndefined();
  });

  it('gives a workflow the same number every time, and 0 for none', () => {
    expect(workflowId('a-segment')).toBe(workflowId('a-segment'));
    expect(workflowId('a-segment')).not.toBe(workflowId('b-segment'));
    expect(workflowId(undefined)).toBe(0);
  });

  it('cases activity types and service names their way', () => {
    expect(activityTypeName('slack.message')).toBe('SlackMessage');
    expect(activityTypeName('discourse.topic_created')).toBe('DiscourseTopicCreated');
    expect(serviceName('slack-export')).toBe('Slack');
    expect(serviceName('discourse')).toBe('Discourse');
  });
});

describe('the commonroom topics in the catalogue', () => {
  it('are all present, and every sample parses its own schema', () => {
    for (const topic of COMMONROOM_TOPICS) {
      const entry = CATALOGUE_BY_TOPIC.get(topic);
      expect(entry, topic).toBeDefined();
      expect(entry?.derived, topic).toBe(true);
      expect(() => entry?.schema.parse(entry.sample)).not.toThrow();
    }
  });

  it('every sample is a shape Common Room documents', () => {
    const examples = vendored();
    const byTopic: Record<string, Doc> = {
      'commonroom.contact': examples.contact as Record<string, unknown>,
      'commonroom.organization': examples.organization as Record<string, unknown>,
      'commonroom.activity': examples.activity as Record<string, unknown>,
      'commonroom.contacts-matching': examples.contact as Record<string, unknown>,
    };
    for (const topic of COMMONROOM_TOPICS) {
      const sample = CATALOGUE_BY_TOPIC.get(topic)?.sample as { payload: Record<string, unknown> };
      subsetOf(sample.payload, byTopic[topic] as Doc);
    }
  });

  it('cannot be recorded, only rendered', () => {
    for (const topic of COMMONROOM_TOPICS) {
      expect(() => parsePayload(topic, {}), topic).toThrow(DerivedTopicError);
    }
  });
});
