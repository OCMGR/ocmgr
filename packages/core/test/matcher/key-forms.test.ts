/**
 * Key forms move only with `BLOCKING_KEY_VERSION`.
 *
 * Stored keys and their counts are what candidates and rarity are read from,
 * so a normaliser change that moves a key form must bump the version the
 * engine rebuilds on. This pins the forms of a corpus that exercises every
 * normaliser behind a key, and every entry of every table those normalisers
 * read: the corpus is generated from the tables themselves, so dropping
 * `tech` from `HANDLE_SUFFIXES` or the `googlemail.com` fold moves a form
 * here instead of passing unnoticed. When it fails:
 *
 * - the forms changed and the version did not: bump `BLOCKING_KEY_VERSION`,
 *   then regenerate with `KEY_FORMS=write pnpm exec vitest run --project
 *   @ocmgr/core test/matcher/key-forms.test.ts`. Write mode refuses to
 *   record moved forms under the version already in the file;
 * - the version changed: regenerate the same way.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BLOCKING_KEY_VERSION, blockingKeys } from '../../src/blocking.js';
import {
  FREEMAIL_DOMAINS,
  GITHUB_RESERVED,
  GMAIL_DOMAINS,
  HANDLE_SUFFIXES,
  HONORIFICS,
  LEADING_THE,
  NAME_SUFFIXES,
  PLATFORM_ROOTS,
  ROLE_ADDRESSES,
  SEPARATED_HANDLE_SUFFIXES,
  TRANSLITERATION,
  TWITTER_HOSTS,
  TWITTER_RESERVED,
} from '../../src/normalise/index.js';
import type { ObservationField } from '../../src/types.js';
import { ident } from '../helpers.js';

const GOLDEN = fileURLToPath(new URL('./key-forms.golden.json', import.meta.url));

type Case = ReadonlyArray<readonly [ObservationField, string]>;

/** Hand-picked cases covering every script the normaliser supports. */
const FIXED: readonly Case[] = [
  [['handle', 'jsmith']],
  [['handle', '@Jane_Doe-dev99']],
  [['handle', 'pixelio']],
  [['handle', 'antonio']],
  [['handle', 'weizheng']],
  [['handle', 'theodore']],
  [['handle', 'TheJSmith']],
  [['handle', 'JSmithCode']],
  [['handle', '𝐉𝐚𝐧𝐞𝐃𝐨𝐞']],
  [['handle', 'İsmail']],
  [['handle', 'अमित']],
  [['name', 'John Smith']],
  [['name', 'José García']],
  [['name', 'Dr. John Smith Jr.']],
  [['name', 'Prof. Dr. Ada Lovelace, M.D., Ph.D.']],
  [['name', 'Ada Lovelace ❤️']],
  [['name', '❤️ 🛠️']],
  [['handle', 'pilot🛠️']],
  [['name', 'अमित शर्मा']],
  [['name', 'ปิติ สุข']],
  [['name', 'குமார் ராஜ்']],
  [['name', 'ガク タロウ']],
  [['name', 'مُحَمَّد علي']],
  [['name', 'מֹשֶׁה כֹּהֵן']],
  [['name', 'Владимир Путин']],
  [['name', 'İsmail Yıldız']],
  [['name', '𠮷野 Kenji']],
  [['name', '𞤀 Bah']],
  [['name', '𐓏𐓘𐓻𐓘𐓻𐓟 Smith']],
  [['handle', 'ab\ud800cd']],
  [['handle', `j${'s'.repeat(2999)}`]],
  [['handle', `j${'s'.repeat(169)}`]],
  [['url', `https://twitter.com/#!/${'a'.repeat(3000)}`]],
  [['url', 'https://forum.acme.org/member.php?u=12']],
  [['profile_url', 'https://forum.acme.org/index.php?action=profile;u=3']],
  [['email', `${'a'.repeat(600)}@acme.com`]],
  [['name', `${'अ'.repeat(200)} शर्मा`]],
  [['email', '<mailto:jane@acme.com>']],
  [['email', '<mailto:jane@acme.com|jane@acme.com>']],
  [['email', 'jane@acme.com.']],
  [['email', 'jsmith@acme.com']],
  [
    ['name', 'Jane Doe'],
    ['email', 'jane@AcMe。JP'],
  ],
  [
    ['name', 'Jane Doe'],
    ['email', 'jane@ｇｍａｉｌ.com'],
  ],
  [
    ['name', 'Jane Doe'],
    ['email', 'jane@gmai\u00adl.com。'],
  ],
  [['email', '12345678@acme.com']],
  [['commit_email', '1234+JaneDoe@users.noreply.github.com']],
  [['commit_email', 'janedoe@users.noreply.github.com']],
  [['email', '123+Jane_Acme@users.noreply.github.com']],
  [['url', 'https://github.com./JaneDoe']],
  [['xref_mention', 'site:docs.google.com./document/d/1']],
  [['url', 'https://github.com/JaneDoe']],
  [['url', 'https://github.com/Jane-Doe_Acme']],
  [['url', 'https://github.com/JaneDoe/project']],
  [['profile_url', 'https://x.com/JaneDoe/status/123']],
  [['url', 'https://github.com/12345']],
  [['xref', 'github:12345']],
  [['xref', 'github-id:12345']],
  [['url', 'https://gist.github.com/JaneDoe']],
  [['url', 'https://twitter.com/#!/alice']],
  [['url', 'https://www.linkedin.com/in/Jane-Doe/']],
  [['url', 'https://uk.linkedin.com/company/acme']],
  [['url', 'jsmith77@gmail.com']],
  [['url', 'https://jane.dev/']],
  [['url', 'https://medium.com/@jane']],
  [['xref', 'github:janedoe']],
  [['xref', 'claim:github:janedoe']],
  [['xref', 'sso-v2:okta@acme:Jane%20Doe']],
  [['xref', 'sso:okta:legacy']],
  [['xref_mention', 'github:janedoe']],
  [['avatar_hash', '0f0f0f0f0f0f0f0f']],
  [
    ['avatar_kind', 'identicon'],
    ['avatar_hash', '0f0f0f0f0f0f0f0f'],
  ],
  [
    ['name', 'Jane Doe'],
    ['email', 'jane@acme.com'],
  ],
];

/** One or more cases per entry of every table a key-producing normaliser reads. */
function generated(): Case[] {
  const out: Case[] = [];
  for (const s of HANDLE_SUFFIXES) {
    out.push([['handle', `jsmith${s}`]], [['handle', `jsmith_${s}`]], [['handle', s]]);
  }
  for (const s of SEPARATED_HANDLE_SUFFIXES) {
    out.push([['handle', `jsmith${s}`]], [['handle', `jsmith-${s}`]]);
  }
  out.push([['handle', `${LEADING_THE}jsmith`]], [['handle', `${LEADING_THE}_jsmith`]]);
  for (const h of HONORIFICS) out.push([['name', `${h} John Smith`]]);
  for (const s of NAME_SUFFIXES) out.push([['name', `John Smith ${s}`]]);
  for (const from of Object.keys(TRANSLITERATION)) {
    out.push([['name', `J${from}n Sm${from}th`]], [['handle', `j${from}smith`]]);
  }
  for (const d of GMAIL_DOMAINS) out.push([['email', `Jane.Doe+news@${d}`]]);
  for (const local of ROLE_ADDRESSES.localParts) out.push([['email', `${local}@acme.com`]]);
  out.push(
    [['email', 'noreply-alerts@acme.com']],
    [['email', 'donotreply2@acme.com']],
    [['email', 'jane@noreply.acme.com']],
    [['email', 'jane@mail.no-reply.acme.com']],
  );
  for (const d of FREEMAIL_DOMAINS) {
    out.push([
      ['name', 'Jane Doe'],
      ['email', `jane.doe@${d}`],
    ]);
  }
  for (const r of GITHUB_RESERVED) out.push([['url', `https://github.com/${r}`]]);
  for (const r of TWITTER_RESERVED) out.push([['url', `https://twitter.com/${r}`]]);
  for (const h of TWITTER_HOSTS) out.push([['url', `https://${h}/alice`]]);
  for (const r of PLATFORM_ROOTS) out.push([['url', `https://${r}/`]]);
  return out;
}

function forms(): string[] {
  return [...FIXED, ...generated()].map((obs, i) => {
    const keys = blockingKeys(
      ident(
        `k${i}`,
        'slack',
        obs.map(([f, v]) => [f, v]),
      ),
    );
    const input = obs.map(([f, v]) => `${f} ${JSON.stringify(v)}`).join(' + ');
    return `${input} -> ${keys.map((k) => `${k.kind}:${k.value}`).join(' | ')}`;
  });
}

interface Golden {
  version: number;
  forms: string[];
}

function readGolden(): Golden {
  return JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;
}

/**
 * The write mode's guard: regenerating is how a version bump is recorded, and
 * never how a moved form is accepted without one.
 */
function refuseUnversionedWrite(golden: Golden, now: readonly string[]): void {
  if (golden.version !== BLOCKING_KEY_VERSION) return;
  // By input, so widening the corpus is a write and moving a form is not.
  const split = (line: string): [string, string] => {
    const at = line.lastIndexOf(' -> ');
    return [line.slice(0, at), line.slice(at + 4)];
  };
  // A case that disappears moved too: the corpus is generated from the
  // tables, so a dropped entry drops its case.
  const before = new Map(golden.forms.map(split));
  const after = new Map(now.map(split));
  const moved = [...before].filter(([input, out]) => after.get(input) !== out);
  if (moved.length === 0) return;
  throw new Error(
    `key forms changed and BLOCKING_KEY_VERSION is still ${BLOCKING_KEY_VERSION}: bump it in packages/core/src/blocking.ts before regenerating (${moved.map(([input]) => input).join('; ')})`,
  );
}

describe('blocking key forms (review of PR #72, H1)', () => {
  it('change only with BLOCKING_KEY_VERSION', () => {
    const now = forms();
    if (process.env.KEY_FORMS === 'write') {
      refuseUnversionedWrite(readGolden(), now);
      writeFileSync(
        GOLDEN,
        `${JSON.stringify({ version: BLOCKING_KEY_VERSION, forms: now }, null, 2)}\n`,
      );
    }
    const golden = readGolden();
    expect(
      golden.version,
      'BLOCKING_KEY_VERSION changed: regenerate key-forms.golden.json (KEY_FORMS=write)',
    ).toBe(BLOCKING_KEY_VERSION);
    expect(
      now,
      'a key form changed without a BLOCKING_KEY_VERSION bump: bump it, then regenerate (KEY_FORMS=write)',
    ).toEqual(golden.forms);
  });

  it('write mode refuses moved forms under an unchanged version', () => {
    const golden: Golden = { version: BLOCKING_KEY_VERSION, forms: ['a -> b'] };
    expect(() => refuseUnversionedWrite(golden, ['a -> c'])).toThrow(/BLOCKING_KEY_VERSION/);
    expect(() => refuseUnversionedWrite(golden, ['a -> c', 'd -> e'])).toThrow(/still/);
    // A table entry removed removes its generated case: refused as well.
    expect(() => refuseUnversionedWrite(golden, ['d -> e'])).toThrow(/still/);
    expect(() => refuseUnversionedWrite(golden, ['a -> b'])).not.toThrow();
    // A wider corpus under the same version is fine: no recorded form moved.
    expect(() => refuseUnversionedWrite(golden, ['a -> b', 'd -> e'])).not.toThrow();
    expect(() =>
      refuseUnversionedWrite({ version: BLOCKING_KEY_VERSION - 1, forms: ['a -> b'] }, ['a -> c']),
    ).not.toThrow();
  });
});
