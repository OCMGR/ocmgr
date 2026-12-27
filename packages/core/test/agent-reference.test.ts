import { describe, expect, it } from 'vitest';
import { EPHEMERAL_REFERENCE_RE, referenceOccurrences } from '../src/agent-reference.js';
import {
  type AgentMember,
  agentTextScrubber,
  clearlyPersonal,
  maskEmailsIn,
  memberRef,
  NAME_WITHHELD,
  replaceEmailsIn,
} from '../src/index.js';

const id = 'aaaa0000-0000-4000-8000-000000000001';
const member = (values: string[], nameTokens: string[] = []): AgentMember => ({
  id,
  values,
  nameTokens,
  resolvable: [],
  identityIds: [],
});

describe('email masking', () => {
  it('masks a mailbox whose last label is numeric, which the URL parser refuses', () => {
    expect(maskEmailsIn('write to a@host.123 today')).toBe('write to a***@host.123 today');
    expect(maskEmailsIn('ADA@HOST.123')).toBe('A***@HOST.123');
    // `?` is an RFC 5322 atext character like the rest of the class.
    expect(maskEmailsIn('ada.lovelace?news@example.com')).toBe('a***@example.com');
  });
  it('scans inside quoted JSON text while still recognizing a quoted mailbox', () => {
    const text = JSON.stringify({ address: 'private@example.test' });
    expect(maskEmailsIn(text)).toBe(JSON.stringify({ address: 'p***@example.test' }));
    expect(maskEmailsIn('"two words"@example.test')).toBe('t***@example.test');
  });
  it('still validates internationalised domains and skips what is not a domain', () => {
    expect(maskEmailsIn('ada@bücher.de')).toBe('a***@bücher.de');
    expect(maskEmailsIn('ada@-bad-.com')).toBe('ada@-bad-.com');
    expect(maskEmailsIn('ada@localhost')).toBe('ada@localhost');
    expect(maskEmailsIn('alice@local\u00adhost')).toBe('alice@local\u00adhost');
  });
  it.each([
    ['gmai\u00adl。com', '.'],
    ['bu\u200bcher．de\u{e01ef}', ', thanks'],
    ['ho\ufeffst｡123', '.\u2060..later'],
    [`bü${'\u00ad'.repeat(1200)}cher.de`, '👩‍💻'],
  ])(
    'masks an IDNA-ignored spelling and preserves the original token and prose',
    (domain, after) => {
      const address = `alice@${domain}`;
      const text = `Write to ${address}${after} now`;
      expect(maskEmailsIn(text)).toBe(`Write to a***@${domain}${after} now`);
      const found: string[] = [];
      expect(
        replaceEmailsIn(text, (email) => {
          found.push(email);
          return '[member]';
        }),
      ).toBe(`Write to [member]${after} now`);
      expect(found).toEqual([address]);
    },
  );
  it('keeps an adjacent ellipsis or joined emoji outside the mailbox', () => {
    expect(maskEmailsIn('alice@example.org...thanks')).toBe('a***@example.org...thanks');
    expect(maskEmailsIn('alice@bücher.de👩‍💻')).toBe('a***@bücher.de👩‍💻');
    expect(maskEmailsIn('alice@💩.la👩‍💻.today')).toBe('a***@💩.la👩‍💻.today');
  });
  it.each(['שלום', 'مرحبا', '-שלום', '\u200d', '\u200dx'])(
    'masks an address that %j follows with no space',
    (after) => {
      expect(maskEmailsIn(`ada@example.org${after}`)).toBe(`a***@example.org${after}`);
      expect(maskEmailsIn(`ada@bücher.de${after}`)).toBe(`a***@bücher.de${after}`);
    },
  );
  it('masks an address inside quotes that an at sign follows', () => {
    expect(maskEmailsIn('"ada@example.org"@grace')).toBe('"a***@example.org"@grace');
    expect(maskEmailsIn('She said "ask ada@example.org"@grace')).toBe(
      'She said "ask a***@example.org"@grace',
    );
  });
  it('masks slash and equals signs in mailbox names and preserves adjacent prose', () => {
    expect(maskEmailsIn('Contact support/desk=@example.org-- see note')).toBe(
      'Contact s***@example.org-- see note',
    );
    expect(maskEmailsIn('Mail help=duty@example-domain.org.')).toBe(
      'Mail h***@example-domain.org.',
    );
  });
  it('looks up the mailbox within each URL component and preserves the URL around it', () => {
    const text =
      'Open https://portal.example/members/ada@example.org?to=help=duty@example.org&cc=support/desk@example.org then mail ada@example.org.';
    const addresses: string[] = [];
    expect(
      replaceEmailsIn(text, (email) => {
        addresses.push(email);
        return '[member]';
      }),
    ).toBe(
      'Open https://portal.example/members/[member]?to=[member]&cc=[member] then mail [member].',
    );
    expect(addresses).toEqual([
      'ada@example.org',
      'help=duty@example.org',
      'support/desk@example.org',
      'ada@example.org',
    ]);
    expect(maskEmailsIn('https://portal.example/?to=ada@example.org')).toBe(
      'https://portal.example/?to=a***@example.org',
    );
    expect(maskEmailsIn('https://portal.example/?to=ada@exa\ufeffmple.org&label=ok')).toBe(
      'https://portal.example/?to=a***@exa\ufeffmple.org&label=ok',
    );
  });
});

describe('agent text scrubber', () => {
  it('never replaces a purely numeric value, so timestamps and counts survive', () => {
    for (const scope of ['text', 'output'] as const) {
      const scrub = agentTextScrubber([member(['2026', '42', '1234567'])], { scope });
      expect(scrub('2026-11-18T12:34:56.000Z')).toBe('2026-11-18T12:34:56.000Z');
      expect(scrub('opened 42 issues in 2026')).toBe('opened 42 issues in 2026');
    }
  });
  it('leaves common words alone outside free text, and replaces them inside it', () => {
    const values = ['github', 'docs', 'main', 'member', 'champion'];
    const output = agentTextScrubber([member(values)], { scope: 'output' });
    for (const word of values) expect(output(word)).toBe(word);
    const text = agentTextScrubber([member(['github-ada', 'docs'])]);
    expect(text('see docs')).toBe(`see ${memberRef(id)}`);
  });
  it('replaces clearly personal values everywhere and only those', () => {
    expect(clearlyPersonal('Ada Lovelace')).toBe(true);
    expect(clearlyPersonal('ada@example.com')).toBe(true);
    expect(clearlyPersonal('https://github.com/ada-lovelace')).toBe(true);
    expect(clearlyPersonal('ada_lovelace')).toBe(true);
    expect(clearlyPersonal('ada')).toBe(false);
    expect(clearlyPersonal('github')).toBe(false);
    expect(clearlyPersonal('2026')).toBe(false);
    const scrub = agentTextScrubber([member(['Ada Lovelace', 'ada_lovelace'])], {
      scope: 'output',
    });
    expect(scrub('ping ada_lovelace')).toBe(`ping ${memberRef(id)}`);
  });
  it('replaces names whose lower case is longer than their spelling', () => {
    // `İ` lower-cases to `i` + U+0307, which a case-insensitive pattern built
    // from the lowered key does not match against the original spelling.
    const scrub = agentTextScrubber([member(['İlker Yılmaz'], ['İlker', 'Yılmaz'])]);
    expect(scrub('Question from İlker Yılmaz')).toBe(`Question from ${memberRef(id)}`);
    expect(scrub('by İlker')).toBe(`by ${NAME_WITHHELD}`);
    expect(scrub('by İLKER')).toBe(`by ${NAME_WITHHELD}`);
    const output = agentTextScrubber([member(['İlker Yılmaz'])], { scope: 'output' });
    expect(output('İlker Yılmaz')).toBe(memberRef(id));
  });
  it('keeps every name-token spelling even when a lowercase key already exists', () => {
    const scrub = agentTextScrubber([member([], ['i\u0307lker', 'İlker'])]);
    expect(scrub('by İlker')).toBe(`by ${NAME_WITHHELD}`);
    // An observed handle can also have claimed the key before name tokens.
    const handle = agentTextScrubber([member(['i\u0307lker'], ['İlker'])]);
    expect(handle('by İlker')).toBe(`by ${memberRef(id)}`);
  });
  it('replaces a lone name token with a placeholder that names nobody', () => {
    const scrub = agentTextScrubber([member(['Sam Example'], ['Sam', 'Example'])]);
    // Another person's name is not attributed to this member.
    expect(scrub('Sam Smith opened an issue')).toBe(`${NAME_WITHHELD} Smith opened an issue`);
    expect(scrub('Sam Example opened an issue')).toBe(`${memberRef(id)} opened an issue`);
    // Tokens are free text only.
    expect(agentTextScrubber([member([], ['Sam'])], { scope: 'output' })('Sam')).toBe('Sam');
    // Two characters is too short to mean a name.
    expect(agentTextScrubber([member([], ['Al'])])('Al wrote')).toBe('Al wrote');
  });
  it('scrubs reference-shaped prose and compact international phone numbers', () => {
    const scrub = agentTextScrubber([member(['Ada Lovelace'])], { phones: true });
    expect(scrub('{{datum:Ada Lovelace}}')).not.toContain('Ada Lovelace');
    expect(scrub('Call +442079460958')).toBe('Call [phone withheld]');
    expect(scrub(memberRef(id))).toBe(memberRef(id));
  });
  it('withholds shared identity values without attributing them to either person', () => {
    const first = member(['Sam Smith']);
    const second = { ...member(['SAM SMITH']), id: 'bbbb0000-0000-4000-8000-000000000002' };
    for (const people of [
      [first, second],
      [second, first],
    ]) {
      expect(agentTextScrubber(people)('Sam Smith')).toBe('[value withheld]');
    }
  });
  it('does not rescan its own placeholder or references', () => {
    const scrub = agentTextScrubber([member(['withheld name'], ['name', 'withheld'])]);
    expect(scrub(scrub('withheld name'))).toBe(memberRef(id));
    expect(scrub(NAME_WITHHELD)).toBe(NAME_WITHHELD);
  });
});

it('parses every reference occurrence with UTF-16 positions and a closed ephemeral grammar', () => {
  const member = '{{datum:11111111-1111-4111-8111-111111111111.first_name}}';
  const ephemeral = '{{datum:x_AbCdEf0123456789_-AbCdEf01}}';
  const text = `👋 ${member} ${ephemeral}`;
  expect(referenceOccurrences(text)).toMatchObject([
    { start: 3, end: 3 + member.length, field: 'first_name' },
    { start: 4 + member.length, token: 'AbCdEf0123456789_-AbCdEf01' },
  ]);
  expect(EPHEMERAL_REFERENCE_RE.test(ephemeral)).toBe(true);
  for (const bad of [
    '{{datum:x_short}}',
    '{{datum:x_AbCdEf0123456789_-AbCdEf01.email}}',
    '{{datum:11111111-1111-4111-8111-111111111111}}',
    '{{datum:',
  ])
    expect(() => referenceOccurrences(member + bad)).toThrow();
});
