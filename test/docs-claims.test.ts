/**
 * The claims `README.md` and `AGENTS.md` make about what this repository
 * contains, checked against what it contains.
 *
 * These two files are the first thing a stranger — and a stranger's agent —
 * reads, so their claims need checks against the source. Everything below
 * reads the documentation on one side and the source on the other, and each
 * check carries a floor — an expected minimum, a known-present name — so that
 * a regexp which stops matching fails here rather than passing against nothing.
 *
 * This project deliberately does no build and touches no database
 * (`test/vitest.config.ts`), so the source side is parsed rather than imported.
 * The parses are narrow and anchored, and every one of them asserts its own
 * yield before it is used.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, ROOT, read } from './workspace.js';

const README = read('README.md');
const AGENTS = read('AGENTS.md');

/**
 * The same text with every run of whitespace collapsed to one space.
 *
 * Both files are hard-wrapped, so a phrase this file looks for — "the enrichment
 * adapters" — is as likely as not to have a newline in the middle of it.
 * Matching the wrapped form would make these checks depend on where a
 * paragraph happens to break.
 */
const flat = (s: string): string => s.replace(/\s+/g, ' ');

// ---------------------------------------------------------------------------
// The MCP tool list
// ---------------------------------------------------------------------------

/**
 * Every `defineTool({…})` in `packages/mcp/src/tools/`, with the three fields
 * the documentation restates: the tool's name, its CLI command and its route.
 *
 * Each domain exports concrete `defineTool` calls, which is what makes them
 * readable off the source at all. The count assertion below is what protects
 * that: the day the shape changes, this fails loudly instead of returning an
 * empty list that every check downstream then agrees with.
 */
interface Tool {
  name: string;
  cli: string;
  route: string;
}

function tools(): Tool[] {
  const src = readdirSync(join(ROOT, 'packages/mcp/src/tools'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => read(`packages/mcp/src/tools/${name}`))
    .join('\n');
  const out: Tool[] = [];
  for (const block of src.split('defineTool({').slice(1)) {
    const name = block.match(/^\s*name:\s*'([a-z_]+)'/)?.[1];
    const cli = block.match(/\bcli:\s*'([^']+)'/)?.[1];
    const route = block.match(/\broute:\s*'([^']+)'/)?.[1];
    if (name === undefined || cli === undefined || route === undefined) continue;
    out.push({ name, cli, route });
  }
  expect(
    out.length,
    'the defineTool({name, …, cli, route}) shape in packages/mcp/src/tools/ changed; fix this parser',
  ).toBeGreaterThan(30);
  expect(new Set(out.map((t) => t.name)).size, 'two tools share a name').toBe(out.length);
  return out;
}

function toolNames(): string[] {
  return tools().map((t) => t.name);
}

describe('the MCP tool list in AGENTS.md', () => {
  const tools = toolNames();

  it('names every tool that exists', () => {
    // The catalogue alone: a name backticked in passing elsewhere does not list it.
    const start = AGENTS.indexOf('Full catalogue —');
    const end = AGENTS.indexOf('Resources `ocmgr://docs/', start);
    expect(start, 'AGENTS.md’s catalogue heading moved; fix this slice').toBeGreaterThanOrEqual(0);
    expect(end, 'AGENTS.md’s catalogue end moved; fix this slice').toBeGreaterThan(start);
    const catalogue = AGENTS.slice(start, end);
    const documented = new Set([...catalogue.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string));
    const missing = tools.filter((t) => !documented.has(t)).sort();
    expect(missing, 'AGENTS.md’s tool list is missing these').toEqual([]);
  });

  it('spells the count out, and gets it right', () => {
    // The count is spelt out in prose. `docs/mcp-smoke.md` has its own count
    // check, in the MCP suite, against the same `TOOLS.length`.
    const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const TENS = [
      '',
      'ten',
      'twenty',
      'thirty',
      'forty',
      'fifty',
      'sixty',
      'seventy',
      'eighty',
      'ninety',
    ];
    // Counts of a hundred or more need a hundreds branch in both the speller
    // and the sentence pattern. Otherwise `TENS[10]` is `undefined`, so 102
    // reads "undefined-two" and fails without saying anything about AGENTS.md.
    const under100 = (n: number): string => {
      const teens = [
        'ten',
        'eleven',
        'twelve',
        'thirteen',
        'fourteen',
        'fifteen',
        'sixteen',
        'seventeen',
        'eighteen',
        'nineteen',
      ];
      if (n >= 10 && n < 20) return teens[n - 10] as string;
      const tens = TENS[Math.floor(n / 10)] as string;
      const ones = ONES[n % 10] as string;
      if (ones === '') return tens;
      return tens === '' ? ones : `${tens}-${ones}`;
    };
    const spelt = (n: number): string => {
      if (n < 100) return under100(n);
      const hundreds = `${ONES[Math.floor(n / 100)] as string} hundred`;
      const rest = n % 100;
      return rest === 0 ? hundreds : `${hundreds} and ${under100(rest)}`;
    };
    const said = [
      ...flat(AGENTS).matchAll(
        /\b(?:all|the) ([a-z]+(?:-[a-z]+)?(?: hundred(?: and [a-z]+(?:-[a-z]+)?)?)?) (?:of them|tools)\b/g,
      ),
    ]
      .map((m) => m[1] as string)
      .filter((w) => w.includes('hundred') || TENS.includes(w.split('-')[0] as string));
    expect(tools.length).toBeGreaterThan(0);
    expect(flat(AGENTS)).toContain('compact by default');
    expect(said.length, 'AGENTS.md no longer states the tool count').toBeGreaterThan(0);
    for (const word of said) expect(word).toBe(spelt(tools.length));
  });
});

// ---------------------------------------------------------------------------
// The tool / command / route table in docs/api.md
// ---------------------------------------------------------------------------

/**
 * `docs/api.md` is the parity matrix written out for a reader: one row per
 * tool, with the command and the route beside it. It is maintained by hand.
 *
 * `apps/api/test/parity.test.ts` proves each tool's `route` is one the running
 * app answers and `packages/cli/test/parity.test.ts` proves its `cli` is a
 * command that exists — so both columns are true of the *code*. This is the
 * third edge: that the page a person reads says the same thing.
 */
describe('docs/api.md', () => {
  const doc = read('docs/api.md');
  const rows = new Map(
    [...doc.matchAll(/^\| `([a-z_]+)` \| `([^`]+)` \| `([^`]+)` \|/gm)].map((m) => [
      m[1] as string,
      { cli: m[2] as string, route: m[3] as string },
    ]),
  );

  it('states the catalogue size and checks any count repeated in the README', () => {
    const counts = (text: string) =>
      [...flat(text).matchAll(/\b(\d+) MCP tools\b/g)].map((match) => Number(match[1]));
    const catalogue = counts(doc);
    expect(catalogue.length, 'docs/api.md no longer states the tool count').toBeGreaterThan(0);
    const total = tools().length;
    for (const count of [...catalogue, ...counts(README)]) expect(count).toBe(total);
  });

  it('has a row for every tool, with the right command and route', () => {
    expect(rows.size, 'no tool rows found in docs/api.md; fix this parser').toBeGreaterThan(30);
    for (const tool of tools()) {
      const row = rows.get(tool.name);
      expect(row, `docs/api.md has no row for ${tool.name}`).toBeDefined();
      expect((row as { cli: string }).cli, `${tool.name}: wrong CLI command`).toBe(tool.cli);
      expect((row as { route: string }).route, `${tool.name}: wrong REST route`).toBe(tool.route);
    }
  });

  it('has no row for a tool that does not exist', () => {
    const names = new Set(tools().map((t) => t.name));
    expect(
      [...rows.keys()].filter((n) => !names.has(n)),
      'rows for tools that are gone',
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The segment filter vocabulary
// ---------------------------------------------------------------------------

/**
 * `SEGMENT_FIELDS` in `packages/core/src/segment-filter.ts`, read off the
 * source.
 *
 * `docs/segments.md` renders it as a table somebody reads before writing a
 * filter, and a field table that has drifted from the vocabulary is worse than
 * no table: it is a list of filters that will be refused, with no hint which
 * ones. The operator lists are named constants in the source
 * (`TEXT_OPERATORS`, `DATE_OPERATORS`, …), so those are read first and the
 * descriptors resolved against them.
 */

/** 21 → "twenty-one", for the prose counts AGENTS.md carries. */
function numberWord(n: number): string {
  const ones = [
    'zero',
    'one',
    'two',
    'three',
    'four',
    'five',
    'six',
    'seven',
    'eight',
    'nine',
    'ten',
    'eleven',
    'twelve',
    'thirteen',
    'fourteen',
    'fifteen',
    'sixteen',
    'seventeen',
    'eighteen',
    'nineteen',
  ];
  const tens = [
    '',
    '',
    'twenty',
    'thirty',
    'forty',
    'fifty',
    'sixty',
    'seventy',
    'eighty',
    'ninety',
  ];
  if (n < 20) return ones[n] as string;
  const t = tens[Math.floor(n / 10)] as string;
  return n % 10 === 0 ? t : `${t}-${ones[n % 10]}`;
}

interface SegmentField {
  id: string;
  type: string;
  operators: string[];
}

function segmentFields(): SegmentField[] {
  const src = read('packages/core/src/segment-filter.ts');
  const constants = new Map<string, string[]>();
  for (const m of src.matchAll(/^export const ([A-Z_]+_OPERATORS) = \[([^\]]*)\] as const;/gm)) {
    constants.set(
      m[1] as string,
      [...(m[2] as string).matchAll(/'([a-z_]+)'/g)].map((o) => o[1] as string),
    );
  }
  expect(
    constants.get('TEXT_OPERATORS'),
    'the operator constants in packages/core/src/segment-filter.ts changed shape; fix this parser',
  ).toContain('starts_with');

  const body = src.split('export const SEGMENT_FIELDS')[1];
  expect(body, 'SEGMENT_FIELDS is no longer declared').toBeDefined();
  const list = (body as string).split('\n];')[0] as string;
  const out: SegmentField[] = [];
  for (const block of list.split(/^ {2}\{$/m).slice(1)) {
    const id = block.match(/^\s*id: '([^']+)'/m)?.[1];
    const type = block.match(/^\s*type: '([a-z]+)'/m)?.[1];
    const named = block.match(/^\s*operators: ([A-Z_]+),/m)?.[1];
    if (id === undefined || type === undefined || named === undefined) continue;
    const operators = constants.get(named);
    expect(
      operators,
      `${id}: operators is ${named}, which is not one of the constants`,
    ).toBeDefined();
    out.push({ id, type, operators: operators as string[] });
  }
  expect(out.length, 'the SEGMENT_FIELDS literal changed shape; fix this parser').toBeGreaterThan(
    20,
  );
  return out;
}

describe('the field count AGENTS.md claims', () => {
  // The prose count needs its own check; checking the field table alone would
  // let it drift as fields such as presence contacts (ADR 0030) are added.
  it('matches SEGMENT_FIELDS', () => {
    const fields = segmentFields();
    const m = read('AGENTS.md').match(/one of \*\*([a-z-]+)\*\* fields/);
    expect(m, 'AGENTS.md no longer says "one of **<number>** fields"').not.toBeNull();
    expect((m as RegExpMatchArray)[1]).toBe(numberWord(fields.length));
  });
});

describe('the field table in docs/segments.md', () => {
  const fields = segmentFields();
  const doc = read('docs/segments.md');
  /** `| \`contact.name\` | text | \`is\`, \`is_not\`, … | … |` */
  const rows = new Map(
    [
      ...doc.matchAll(/^\| `([a-z0-9.<>_]+)` \| ([a-z]+) \| ((?:`[a-z_]+`(?:, )?)+) \| (.+) \|$/gm),
    ].map((m) => [
      m[1] as string,
      {
        type: m[2] as string,
        operators: [...(m[3] as string).matchAll(/`([a-z_]+)`/g)].map((o) => o[1] as string),
        description: m[4] as string,
      },
    ]),
  );

  it('has a row for every field, with its type and its operators', () => {
    expect(rows.size, 'no field rows found in docs/segments.md; fix this parser').toBeGreaterThan(
      20,
    );
    for (const field of fields) {
      const row = rows.get(field.id);
      expect(row, `docs/segments.md has no row for ${field.id}`).toBeDefined();
      const found = row as { type: string; operators: string[]; description: string };
      expect(found.type, `${field.id}: wrong type`).toBe(field.type);
      expect(found.operators, `${field.id}: wrong operators`).toEqual(field.operators);
      // A row with no sentence in it is a list of identifiers, which is what
      // the source already is.
      expect(found.description.length, `${field.id} has no description`).toBeGreaterThan(20);
    }
  });

  it('has no row for a field that does not exist', () => {
    const ids = new Set(fields.map((f) => f.id));
    expect(
      [...rows.keys()].filter((id) => !ids.has(id)),
      'rows for fields that are gone',
    ).toEqual([]);
  });

  it('is pointed at from AGENTS.md', () => {
    expect(flat(AGENTS), 'AGENTS.md does not mention the filter language').toContain(
      'docs/segments.md',
    );
  });
});

// ---------------------------------------------------------------------------
// The connector kinds
// ---------------------------------------------------------------------------

/** The keys of `REGISTRATIONS`, minus the `fixture-*` spread. */
function connectorKinds(): string[] {
  const src = read('packages/connectors/registry/src/index.ts');
  const body = src.split('export const REGISTRATIONS')[1];
  expect(body, 'REGISTRATIONS is no longer declared in the registry').toBeDefined();
  const object = (body as string).split('\n};')[0] as string;
  const kinds = [...object.matchAll(/^ {2}'?([a-z-]+)'?:/gm)].map((m) => m[1] as string);
  expect(kinds, 'the REGISTRATIONS literal changed shape; fix this parser').toContain('github');
  expect(src).toContain('allPieceMappings()');
  /*
   * A `piece:*` kind comes from a mapping in *either* direction.
   * `pieces/` is the read direction and `sinks/` is the write direction, and a
   * package named only by a sink mapping — Salesforce, Snowflake, Postgres, S3 —
   * still needs a connection kind, because a sink writes through a piece
   * connection. HubSpot is in both directories and is one kind.
   */
  /*
   * **One kind per package, not per mapping**.
   *
   * A package can be named by two sink mappings — `salesforce` writes Contacts
   * and `salesforce-accounts` writes Accounts, `postgres` writes members and
   * `postgres-organisations` writes companies — through one installed copy of
   * one piece, and only one of them mints a kind. Reading the file names here
   * would have this test demand documentation for kinds nothing mints.
   *
   * The representative is `sinkPieceMappings`'s rule, restated: the **member**
   * mapping for a package, then the shortest id. The kind is that mapping's
   * *id* rather than its package's short name, because that is what
   * `sinkPieceMapping` puts there — `s3.yaml` names
   * `@activepieces/piece-amazon-s3` and is `piece:s3`.
   */
  const files = ['pieces', 'sinks'].flatMap((dir) =>
    readdirSync(join(ROOT, 'packages/connectors/catalogue', dir))
      .filter((f) => f.endsWith('.yaml'))
      .filter((f) => !/^ {2}adapter:/m.test(read(`packages/connectors/catalogue/${dir}/${f}`)))
      .map((f) => {
        const text = read(`packages/connectors/catalogue/${dir}/${f}`);
        return {
          id: f.slice(0, -5),
          piece: /^ {2}piece: '(@activepieces\/piece-[a-z0-9-]+)'$/m.exec(text)?.[1] ?? f,
          member: !/^subject: organisation$/m.test(text),
        };
      }),
  );
  const representative = new Map<string, { id: string; member: boolean }>();
  for (const file of files) {
    const held = representative.get(file.piece);
    const better =
      held === undefined ||
      (file.member !== held.member ? file.member : file.id.length < held.id.length);
    if (better) representative.set(file.piece, file);
  }
  const pieces = [...representative.values()].map((m) => `piece:${m.id}`);
  return [...kinds, ...new Set(pieces)];
}

describe('the connector kinds', () => {
  const kinds = connectorKinds();

  it('has an explicit web icon or deliberate fallback for every registry kind', () => {
    const manifest = JSON.parse(read('apps/web/src/ui/source-icons.manifest.json')) as {
      kinds: Record<
        string,
        { name: string; slug: string | null; fallback: string; reason: string }
      >;
    };
    const fixtureSource = read('fixtures/src/connector.ts');
    const fixtures = [...fixtureSource.matchAll(/^ {2}'(fixture-[a-z0-9-]+)':/gm)].map((m) => m[1]);
    expect(fixtures).toContain('fixture-slack-2');
    expect(Object.keys(manifest.kinds).sort()).toEqual([...kinds, ...fixtures].sort());
    for (const mapping of Object.values(manifest.kinds)) {
      expect(mapping.name.length).toBeGreaterThan(0);
      expect(mapping.reason.length).toBeGreaterThan(0);
      expect([
        'community',
        'code',
        'database',
        'file',
        'webhook',
        'enrichment',
        'migration',
        'fixture',
      ]).toContain(mapping.fallback);
    }
  });

  it('is the list AGENTS.md calls "the list that is true"', () => {
    // AGENTS.md's opening paragraph names them inline; `ocmgr connection
    // create --kind` prints the same set with the fixtures appended.
    const sentence = AGENTS.split('\n').find((l) => l.includes('connector kinds exist today'));
    expect(sentence, 'AGENTS.md no longer names the connector kinds').toBeDefined();
    for (const kind of kinds) {
      expect(sentence as string, `${kind} is registered but AGENTS.md does not name it`).toContain(
        `\`${kind}\``,
      );
    }
    expect(sentence as string).toContain(
      `**${['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty', 'Twenty-one', 'Twenty-two', 'Twenty-three', 'Twenty-four', 'Twenty-five', 'Twenty-six', 'Twenty-seven', 'Twenty-eight', 'Twenty-nine', 'Thirty', 'Thirty-one', 'Thirty-two', 'Thirty-three', 'Thirty-four', 'Thirty-five', 'Thirty-six', 'Thirty-seven', 'Thirty-eight'][kinds.length]} connector kinds exist today**`,
    );
  });

  it('is the list the connector guide’s source table has a row for', () => {
    const guide = read('docs/connectors.md');
    for (const kind of kinds) {
      expect(guide, `the sources table has no row for \`${kind}\``).toContain(`kind \`${kind}\``);
    }
  });
});

// ---------------------------------------------------------------------------
// The exit-code table
// ---------------------------------------------------------------------------

describe('the exit-code table in AGENTS.md', () => {
  it('matches EXIT_CODES', () => {
    const src = read('packages/cli/src/cli-error.ts');
    const object = (src.split('export const EXIT_CODES')[1] as string).split('\n};')[0] as string;
    const codes = new Map(
      [...object.matchAll(/^ {2}([A-Z_]+): (\d+),$/gm)].map((m) => [m[1] as string, Number(m[2])]),
    );
    expect(codes.size, 'the EXIT_CODES literal changed shape; fix this parser').toBeGreaterThan(5);

    // Rows read `| \`USAGE\` / \`CONFIG\` | 2 | … |`, so one row can carry two
    // codes and every code must appear in exactly one row. The table is inside
    // a numbered list, hence the leading indent.
    const rows = [...AGENTS.matchAll(/^ *\| ((?:`[A-Z_]+`(?: \/ )?)+) \| (\d+) \|/gm)];
    expect(rows.length, 'AGENTS.md has no exit-code table').toBeGreaterThan(3);
    const documented = new Map<string, number>();
    for (const row of rows) {
      for (const m of (row[1] as string).matchAll(/`([A-Z_]+)`/g)) {
        documented.set(m[1] as string, Number(row[2]));
      }
    }
    expect(Object.fromEntries([...documented].sort())).toEqual(
      Object.fromEntries([...codes].sort()),
    );
  });
});

// ---------------------------------------------------------------------------
// The ADR index
// ---------------------------------------------------------------------------

describe('docs/decisions/README.md', () => {
  const index = read('docs/decisions/README.md');
  const rows = [...index.matchAll(/^\| (\d{4}) \| (.*?) \|$/gm)];

  it('numbers the ADRs once each, in order', () => {
    expect(rows.length, 'no ADR rows found; fix this test').toBeGreaterThan(10);
    const numbers = rows.map((m) => m[1] as string);
    expect(numbers).toEqual([...new Set(numbers)].sort());
  });

  it('gives each one a one-line summary', () => {
    // The full records are not in this repository, so the summary is all a
    // reader following "ADR 0031" from the code has to go on.
    for (const row of rows) {
      expect((row[2] as string).length, `ADR ${row[1]} has no summary`).toBeGreaterThan(30);
    }
  });

  it('has a row for every ADR the code and docs cite', () => {
    const indexed = new Set(rows.map((m) => m[1]));
    const cited = new Set<string>();
    for (const file of ['README.md', 'AGENTS.md']) {
      for (const m of read(file).matchAll(/ADR (\d{4})/g)) cited.add(m[1] as string);
    }
    expect(
      [...cited].filter((n) => !indexed.has(n)),
      'cited ADRs with no row',
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// "Not built yet"
// ---------------------------------------------------------------------------

/**
 * The project status page divides the repository in two, and both halves rot
 * in the same way: something gets written and the banner keeps saying it has
 * not been, or something is named as shipping and never lands.
 *
 * Each entry is the phrase the banner uses and the thing on disk that decides
 * whether it is true. `present: false` means "the banner says this is missing";
 * the check is that it *is* missing, and that the banner still says so.
 */
const CLAIMS: { phrase: string; present: boolean; evidence: () => boolean }[] = [
  { phrase: 'the CLI', present: true, evidence: () => exists('packages/cli/src/bin.ts') },
  { phrase: 'the web UI', present: true, evidence: () => exists('apps/web/package.json') },
  { phrase: 'Discourse', present: true, evidence: () => exists('packages/connectors/discourse') },
  { phrase: 'pg-boss queue', present: true, evidence: () => exists('packages/jobs/src/runner.ts') },
  { phrase: 'worker', present: true, evidence: () => exists('packages/cli/src/worker.ts') },
  {
    phrase: 'routing to Slack',
    present: true,
    evidence: () => exists('packages/engine/src/routing.ts'),
  },
  {
    phrase: 'OAuth 2.1 endpoint',
    present: true,
    evidence: () => exists('packages/auth/src/resource.ts'),
  },
  { phrase: '`packages/vault`', present: true, evidence: () => exists('packages/vault') },
  {
    phrase: 'pieces host',
    present: true,
    evidence: () => exists('packages/pieces/host') && tools().some((t) => t.name === 'list_pieces'),
  },
  {
    phrase: 'generic webhook/push source',
    present: true,
    // A mapping package alone is not a usable intake surface.
    evidence: () => tools().some((tool) => tool.name === 'push_source_data'),
  },
  {
    phrase: 'outbound events',
    present: true,
    evidence: () => exists('packages/events/src/catalogue.ts'),
  },
  {
    phrase: 'enrichment adapters',
    present: true,
    evidence: () => exists('packages/enrichment'),
  },
  /*
   * The Blueprint and a hosted product are separate claims: a deployment
   * template on disk does not prove there is an instance to sign up to.
   */
  {
    phrase: 'the Render Blueprint',
    present: true,
    evidence: () => exists('deploy/render.yaml'),
  },
  /*
   * Billing (ADR 0018) is separate from self-serve sign-up. The billing module
   * establishes that integration exists; the sign-up screen has its own check.
   */
  {
    phrase: 'billing',
    present: true,
    evidence: () => exists('packages/auth/src/billing.ts'),
  },
  /*
   * Backups (ADR 0014). The phrase names the *proof* rather than the dump,
   * because a backup nobody has restored is the thing this repository
   * specifically declines to claim.
   */
  {
    phrase: 'restore test',
    present: true,
    evidence: () => exists('packages/cli/src/commands/restore.ts'),
  },
  {
    phrase: 'a hosted deployment you can sign up for',
    present: false,
    evidence: () => exists('apps/web/src/screens/SignUp.tsx'),
  },
];

describe('the project status page', () => {
  const banner = flat(
    read('docs/project-status.md')
      .split('\n')
      .filter((l) => l.startsWith('> '))
      .map((l) => l.slice(2))
      .join(' '),
  );

  it('is present, and says both halves', () => {
    expect(banner, 'docs/project-status.md has no status summary').toContain('Running today');
    expect(banner).toContain('Not built');
  });

  for (const claim of CLAIMS) {
    it(`${claim.present ? 'still claims' : 'stops claiming'} ${claim.phrase}`, () => {
      expect(
        claim.evidence(),
        claim.present
          ? `${claim.phrase} is named as shipping but is not in the tree`
          : `${claim.phrase} now exists — take it out of the status page's "Not built" list, and out of test/docs-claims.test.ts`,
      ).toBe(claim.present);
      expect(banner.toLowerCase(), `the banner no longer mentions ${claim.phrase}`).toContain(
        claim.phrase.toLowerCase(),
      );
    });
  }

  it('no longer says the four things that were false for a whole release', () => {
    for (const dead of [
      'no queue',
      'no worker',
      'no web UI',
      'no Discourse',
      'pg-boss (ADR 0003) is not built',
    ]) {
      expect(README, `README.md still says "${dead}"`).not.toContain(dead);
    }
  });
});

/**
 * The binary is `ocmgr`; the company in prose is `OCMGR`.
 * The shell is case-sensitive, so any command span naming the binary in any
 * case but lower is a documented command that does not run.
 */
describe('the binary is spelled the way a shell spells it', () => {
  /**
   * Every fenced block and every `…` span in a file, as raw text.
   *
   * A span may straddle a line break because the files are hard-wrapped. The
   * inline pass runs over the text with the fenced blocks removed and lets a
   * span contain a newline.
   */
  const codeIn = (text: string): string[] => {
    const fenced = text.match(/```[\s\S]*?```/g) ?? [];
    const inline = text.replace(/```[\s\S]*?```/g, '').match(/`[^`]+`/g) ?? [];
    return [...fenced, ...inline];
  };

  /**
   * Everything a stranger's agent reads and then types.
   *
   * `deploy/` is walked whole rather than skill by skill: the plugin's own
   * README is read before any skill is, and new pages under `deploy/` need the
   * same checks.
   */
  const markdownUnder = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? markdownUnder(`${dir}/${e.name}`)
        : e.name.endsWith('.md')
          ? [`${dir}/${e.name}`]
          : [],
    );

  const pages = (): string[] => [
    'README.md',
    'AGENTS.md',
    ...readdirSync(join(ROOT, 'docs'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => `docs/${f}`),
    ...markdownUnder('deploy').sort(),
  ];

  it('reads every page a stranger would follow', () => {
    // The floor: a listing that stopped listing would pass this file's real
    // assertion against nothing at all.
    const found = pages();
    expect(found.length).toBeGreaterThan(12);
    for (const p of [
      'README.md',
      'AGENTS.md',
      'docs/setup.md',
      'docs/hosting.md',
      'deploy/claude-plugin/README.md',
      'deploy/claude-plugin/skills/operate/SKILL.md',
    ]) {
      expect(found, `${p} is not in the list this check walks`).toContain(p);
    }
  });

  it('never invokes the binary as anything but `ocmgr`', () => {
    const wrong: string[] = [];
    let invocations = 0;
    for (const page of pages()) {
      for (const span of codeIn(read(page))) {
        if (/\bocmgr\s+[a-z]/.test(span)) invocations += 1;
        // `ocmgr` is also the MCP server's own name (`SERVER_NAME`), so a
        // `claude mcp add OCMGR …` is the same mistake one argument along.
        if (/\b(?:OCMGR|Ocmgr|ocmgR)\s+[a-z-]/.test(span)) {
          wrong.push(`${page}: ${span.replace(/\s+/g, ' ').slice(0, 90)}`);
        }
      }
    }
    expect(invocations, 'no `ocmgr <command>` spans found at all').toBeGreaterThan(20);
    expect(wrong, 'the binary is spelled in a case a shell will not find').toEqual([]);
  });

  /**
   * In prose the company is OCMGR (the product is Datum), an initialism.
   * An initialism beginning with a vowel sound takes `an`.
   */
  it('says `an OCMGR`, because that is how the initialism is read aloud', () => {
    const wrong: string[] = [];
    let mentions = 0;
    for (const page of [...pages(), 'deploy/slack-manifest.yaml']) {
      const text = read(page).replace(/```[\s\S]*?```/g, '');
      mentions += (text.match(/\bOCMGR\b/g) ?? []).length;
      for (const m of text.matchAll(/\b[Aa] OCMGR\b/g)) {
        wrong.push(`${page}: ${flat(text.slice(Math.max(0, m.index - 40), m.index + 40))}`);
      }
    }
    expect(mentions, 'no prose mention of OCMGR found at all').toBeGreaterThan(20);
    expect(wrong, 'the initialism takes `an`').toEqual([]);
  });

  /**
   * The Slack manifest is not documentation, but its two name fields appear
   * in somebody else's UI — the app in their workspace's app directory, and
   * the bot in their member list.
   * Both need the product name, Datum.
   */
  it('names the Slack app the way the product is spelled', () => {
    const manifest = read('deploy/slack-manifest.yaml');
    expect(manifest).toMatch(/^display_information:\n {2}name: Datum$/m);
    expect(manifest).toMatch(/^ {4}display_name: Datum$/m);
  });
});

// ---------------------------------------------------------------------------
// The CSV verification row limit
// ---------------------------------------------------------------------------

describe("verify's row limit", () => {
  it('is the number the connector page states', () => {
    const src = read('packages/connectors/csv/src/report.ts');
    const literal = src.match(/export const VERIFY_ROW_LIMIT = ([\d_]+);/)?.[1];
    expect(literal, 'VERIFY_ROW_LIMIT moved or changed shape; fix this parser').toBeDefined();
    // `10_000` in the source is "10,000" in prose, which is how both pages
    // write it. A cap nobody can see is a count a reader will believe.
    const written = Number((literal as string).replace(/_/g, '')).toLocaleString('en-US');
    for (const page of ['docs/connectors.md']) {
      expect(flat(read(page)), `${page} does not state the ${written}-row verify limit`).toContain(
        written,
      );
    }
    // The counts under a cap are lower bounds, and `truncated` is how verify
    // says so; a page that names the cap and not the flag is half the story.
    expect(flat(read('docs/connectors.md'))).toContain('truncated');
  });
});

// ---------------------------------------------------------------------------
// The CLI startup page
// ---------------------------------------------------------------------------

/**
 * `docs/performance/cli-startup.md` is mostly a measurement record: dated
 * numbers against a named baseline commit, which are history and cannot go
 * stale. What can go stale is the part of it that describes what the repository
 * does — the budget, the modules the startup test guards, and the command
 * that regenerates the checked-in command tree. Those are the three a reader
 * would act on, so they are checked against the source rather than trusted.
 */
describe('the CLI startup page', () => {
  const PAGE = read('docs/performance/cli-startup.md');
  const STARTUP_TEST = read('test/cli-startup.test.ts');

  it('states the budget its test enforces', () => {
    const ceiling = STARTUP_TEST.match(/toBeLessThan\((\d+)\)/)?.[1];
    expect(ceiling, 'the startup ceiling moved or changed shape; fix this parser').toBeDefined();
    const samples = STARTUP_TEST.match(/Array\.from\(\{ length: (\d+) \}/)?.[1];
    expect(samples, 'the sample count moved or changed shape; fix this parser').toBe('5');
    expect(flat(PAGE)).toContain(`**${ceiling} ms median of five fresh processes**`);
  });

  it('names the modules that test keeps out of the startup graph', () => {
    // The page names them the way a reader knows them; the test names the paths
    // those resolve to, which for a workspace package is its directory, because
    // Node resolves pnpm's symlinks before the loader sees a path.
    for (const [written, guarded] of [
      ['`@ocmgr/api`', "'/apps/api/'"],
      ['`@ocmgr/auth`', "'/packages/auth/'"],
      ['`better-auth`', "'/node_modules/better-auth/'"],
      ['`@polar-sh/sdk`', "'/node_modules/@polar-sh/sdk/'"],
      ['`@modelcontextprotocol/sdk`', "'/node_modules/@modelcontextprotocol/sdk/'"],
      ['`@hookdeck/outpost-sdk`', "'/node_modules/@hookdeck/outpost-sdk/'"],
    ]) {
      expect(flat(PAGE), `the page no longer names ${written}`).toContain(written as string);
      expect(STARTUP_TEST, `the test no longer guards ${guarded}`).toContain(guarded as string);
    }
  });

  it('names a regeneration command, and the file it regenerates, that exist', () => {
    expect(PAGE).toContain('pnpm exec tsx scripts/generate-cli-commands.ts');
    expect(exists('scripts/generate-cli-commands.ts')).toBe(true);
    expect(PAGE).toContain('packages/cli/src/command-tree.json');
    expect(exists('packages/cli/src/command-tree.json')).toBe(true);
    expect(read('packages/cli/src/program.ts')).toContain("from './command-tree.json'");
  });

  it('records no run of its own as a result', () => {
    // A recorded pass is true of one commit and of nothing after it. The dated
    // measurement tables say which commit they are; a bare "passed" does not.
    expect(PAGE).not.toContain('## Final gates');
    expect(PAGE).not.toMatch(/^- `[^`]+`: passed/m);
  });
});

// ---------------------------------------------------------------------------
// The analytics SQL vocabulary
// ---------------------------------------------------------------------------

/**
 * `docs/analytics.md` tells a reader which SQL constructs the guard refuses,
 * by name, and what to write instead. The list needs checking against the
 * guard's tests so it stays accurate as the vocabulary changes.
 *
 * The guard itself cannot be imported here — this project does no build and
 * touches no database — so what is checked is that the page and the test that
 * *does* exercise the guard name the same set. `DOC_REFUSED` in
 * `packages/engine/test/analytics-guard.test.ts` runs each one through
 * `validateQuery`; a construct named on the page and missing there is an
 * unasserted promise, and one asserted there and missing from the page is a
 * limit a reader will meet without warning.
 */
/**
 * The words after `lead` up to the end of its sentence, read inside its
 * paragraph.
 *
 * SQL names such as `pg_catalog.pg_sleep` contain periods. Stopping at the
 * first period would silently omit the rest of the list from the comparison.
 * The sentence ends at a period *outside* backticks followed by a space or the
 * end of the paragraph, and the paragraph — never the next one — bounds it
 * when no such period comes.
 */
function sentenceAfter(page: string, lead: string): string | undefined {
  const paragraph = page.split(/\n\s*\n/).find((p) => p.includes(lead));
  if (paragraph === undefined) return undefined;
  const text = flat(paragraph);
  const rest = text.slice(text.indexOf(lead) + lead.length);
  let quoted = false;
  for (let i = 0; i < rest.length; i += 1) {
    const c = rest[i];
    if (c === '`') quoted = !quoted;
    else if (c === '.' && !quoted && (i + 1 === rest.length || rest[i + 1] === ' ')) {
      return rest.slice(0, i).trim();
    }
  }
  return rest.trim();
}

describe('sentenceAfter', () => {
  it('reads past a period inside backticks, and stops at the one that ends the sentence', () => {
    const page =
      'Intro.\n\nIt refuses `EXCEPT`, `pg_catalog.pg_sleep` and `x.y`. Use joins\ninstead.\n\nNext.';
    expect(sentenceAfter(page, 'It refuses ')).toBe('`EXCEPT`, `pg_catalog.pg_sleep` and `x.y`');
  });

  // The case above never needs the toggle: every period in it is followed by a
  // letter, so a parser that ignored backticks would pass it too. A period that
  // *would* end a sentence — followed by a space — sitting inside backticks is
  // what the toggle exists for.
  it('does not end the sentence at a period-and-space inside backticks', () => {
    const page = 'It refuses `a. b`, `c.` and `d`. After.';
    expect(sentenceAfter(page, 'It refuses ')).toBe('`a. b`, `c.` and `d`');
    // Toggled back off after the closing backtick, so a later period ends it.
    expect(sentenceAfter('It refuses `x. y` only. Not `z`.', 'It refuses ')).toBe('`x. y` only');
  });

  it('stops at the end of the paragraph when the sentence has no period', () => {
    const page = 'It refuses `A`,\n`B` and `C`\n\n`D` is fine.';
    expect(sentenceAfter(page, 'It refuses ')).toBe('`A`, `B` and `C`');
  });
});

describe('the analytics SQL vocabulary', () => {
  const PAGE = flat(read('docs/analytics.md'));

  /** The backticked names in the page's "It currently refuses …" sentence. */
  function documented(): string[] {
    const sentence = sentenceAfter(read('docs/analytics.md'), 'It currently refuses ');
    expect(sentence, 'the refused-construct sentence moved; fix this parser').toBeDefined();
    const names = [...(sentence as string).matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
    expect(
      names.length,
      'the sentence names no constructs; fix this parser',
    ).toBeGreaterThanOrEqual(6);
    return names;
  }

  /** The keys of `DOC_REFUSED`, which are the page's own names for them. */
  function asserted(): string[] {
    const source = read('packages/engine/test/analytics-guard.test.ts');
    const block = /const DOC_REFUSED: Record<string, string> = \{([\s\S]*?)\n\};/.exec(source)?.[1];
    expect(block, 'DOC_REFUSED moved or changed shape; fix this parser').toBeDefined();
    const keys = [...(block as string).matchAll(/^ {2}(?:'([^']+)'|"([^"]+)"|(\w+)):/gm)].map(
      (m) => (m[1] ?? m[2] ?? m[3]) as string,
    );
    expect(keys.length, 'DOC_REFUSED parsed as empty; fix this parser').toBeGreaterThanOrEqual(6);
    return keys;
  }

  it('names the same refused constructs as the test that proves them', () => {
    expect(asserted().sort()).toEqual(documented().sort());
  });

  it('does not claim a dollar sign in a string literal is refused', () => {
    // The binder preserves quoted strings exactly.
    expect(PAGE).not.toMatch(/string literal containing `\$` is (also )?refused/);
    expect(read('packages/engine/test/analytics.test.ts')).toContain("select 'a$b' as value");
  });
});

it('keeps delivery-window arguments separate from the paging tool list', () => {
  const api = read('docs/api.md');
  const delivery = api.split(/\n\s*\n/).find((p) => p.includes('accept `window_days`'));
  expect(delivery).toBeDefined();
  const namedTools = [...(delivery ?? '').matchAll(/`((?:list|get|search)_[a-z_]+)`/g)].map(
    (m) => m[1],
  );
  expect(namedTools).toEqual(['list_routing_rules', 'list_destinations', 'list_sinks']);
  const paging = api.split('## Paging\n')[1]?.split('\n## ')[0];
  expect(flat(paging ?? '')).toContain(
    '`list_routing_rules` and `list_routing_deliveries` take `limit`',
  );
});

it('documents scoped reads, reserved staff labels and bounded sandbox admission', () => {
  const api = read('docs/api.md');
  for (const claim of [
    'primaryEmail: null',
    'member.emails_revealed',
    'workspaceLimit: null',
    'ceil(processes / 4)',
    'SAML metadata and OIDC discovery',
    'payloads require admin scope',
    'Imported `team` labels',
  ])
    expect(api).toContain(claim);
  expect(api).toContain('the hosted flag or Polar billing');
  expect(read('packages/mcp/src/explore/config.ts')).toContain('WORKSPACE_PROCESS_SHARE = 4');
});
