/**
 * Small mistakes in SQL, and how to put one in a test run without changing a
 * file. `scripts/planted-mistakes.mjs` uses both halves: it imports this for
 * the list, and preloads it (`node --import`) with `PLANT` set, which changes
 * what reading that one file returns.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/** What a mistake looks for in SQL, and what it puts there. */
const KINDS = [
  ['>= to >', / >= /g, ' > '],
  ['<= to <', / <= /g, ' < '],
  ['> to >=', /(?<=[\w)}]) > (?=[\w($])/g, ' >= '],
  ['< to <=', /(?<=[\w)}]) < (?=[\w($])/g, ' <= '],
  ['is null to is not null', /\bis null\b/g, 'is not null'],
  ['is not null to is null', /\bis not null\b/g, 'is null'],
  ['distinct dropped', /count\(distinct /g, 'count('],
  ['left join to join', /\bleft join\b(?! lateral)/g, 'join'],
  ['condition dropped', /\n\s*and [^\n]*(?=\n)/g, ''],
  ['desc to asc', /\bdesc\b/g, 'asc'],
  ['not exists to exists', /\bnot exists\b/g, 'exists'],
  ['min to max', /\bmin\(/g, 'max('],
  ['max to min', /\bmax\(/g, 'min('],
  ['is distinct from reversed', /is distinct from/g, 'is not distinct from'],
];

/** The text of every sql`…` in a source file, without what is put into it by `${…}`. */
function sqlText(source) {
  const spans = [];
  for (const match of source.matchAll(/\bsql(?:<[^`]*?>)?`/g)) {
    let start = match.index + match[0].length;
    let depth = 0;
    for (let at = start; at < source.length; at++) {
      const char = source[at];
      if (depth === 0 && char === '`') {
        spans.push([start, at]);
        break;
      }
      if (depth === 0 && source.startsWith('${', at)) {
        spans.push([start, at]);
        depth = 1;
        at += 1;
      } else if (depth > 0 && char === '{') depth += 1;
      else if (depth > 0 && char === '}' && --depth === 0) start = at + 1;
    }
  }
  return spans;
}

const balanced = (text) => text.split('(').length === text.split(')').length;

/** Every mistake that could be planted in a file, in order. */
export function mistakesIn(source) {
  const found = new Map();
  for (const [start, end] of sqlText(source)) {
    const text = source.slice(start, end);
    for (const [kind, pattern, put] of KINDS)
      for (const match of text.matchAll(pattern)) {
        // Half a condition would only be a syntax error.
        if (kind === 'condition dropped' && !balanced(match[0])) continue;
        const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
        if (before.includes('--') || /^\n\s*and [^\n]*--/.test(match[0])) continue;
        const from = start + match.index;
        const to = from + match[0].length;
        const line = source.slice(0, from).split('\n').length + (match[0].startsWith('\n') ? 1 : 0);
        const near = source
          .slice(Math.max(0, from - 50), to + 40)
          .replace(/\s+/g, ' ')
          .trim();
        found.set(`${from}:${kind}`, { kind, from, to, put, line, near });
      }
  }
  return [...found.values()].sort((a, b) => a.from - b.from);
}

/** The same `count` of `items` for the same seed. */
export function sample(items, count, seed) {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const left = [...items];
  const out = [];
  while (out.length < count && left.length)
    out.push(...left.splice(Math.floor(random() * left.length), 1));
  return out;
}

// Vitest's own processes only: a test run can build the CLI first, and a
// mistake must not reach what that writes to `dist`.
if (process.env.PLANT && /[\\/]vitest[\\/]/.test(process.argv[1] ?? '')) {
  const { file, from, to, put } = JSON.parse(process.env.PLANT);
  const changed = (path, contents) => {
    const name = path instanceof URL ? path.pathname : String(path);
    if (name.split('?')[0] !== file) return contents;
    const text = contents.toString();
    const planted = text.slice(0, from) + put + text.slice(to);
    return typeof contents === 'string' ? planted : Buffer.from(planted);
  };
  const { readFileSync, readFile } = fs;
  const { readFile: readLater } = fs.promises;
  fs.readFileSync = (path, ...rest) => changed(path, readFileSync(path, ...rest));
  fs.readFile = (path, ...rest) => {
    const done = rest.pop();
    readFile(path, ...rest, (error, contents) =>
      done(error, error ? contents : changed(path, contents)),
    );
  };
  fs.promises.readFile = async (path, ...rest) => changed(path, await readLater(path, ...rest));
  syncBuiltinESMExports();
}
