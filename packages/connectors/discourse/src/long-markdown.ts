import { markdownTitles } from '@ocmgr/core';
import { fromMarkdown } from 'mdast-util-from-markdown';

/** Quote marks, list markers and indentation, before a line's own text. */
const CONTAINERS = /(?:[ \t>]|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*/y;
const LINE = /[^\r\n]*(?:\r\n?|\n)?/y;
const LABEL = String.raw`\[((?:\\.|[^\\[\]]){0,999})\]`;
/** The space inside a definition, which can hold one line break. */
const GAP = String.raw`[ \t]*(?:(?:\r\n?|\n)[ \t>]*)?`;
const DEFINITION = new RegExp(String.raw`${LABEL}:${GAP}(<(?:\\.|[^\\<>\r\n])*>|[^\s<]\S*)`, 'y');
const REFERENCE_LABEL = new RegExp(LABEL, 'y');
const BEFORE_TITLE = new RegExp(GAP, 'y');
const LINE_END = /[ \t]*(?:\r\n?|\n|$)/y;
/** A heading, a fence or a rule: a line that no paragraph continues past. */
const CLOSED_LINE = /(?:#{1,6}[ \t]|`{3}|~{3}|(?:=+|(?:[-*_][ \t]*)+)[ \t]*(?:[\r\n]|$))/y;
const BLANK_LINE = /(?:\r\n?|\n)[ \t>]*(?=[\r\n]|$)/g;
const BRACKET = /\\[[\]\\]|[[\]]|(?:\r\n?|\n)[ \t>]*(?=[\r\n]|$)/g;

/** Where `pattern` ends when it matches at `index`. */
function endOf(pattern: RegExp, text: string, index: number): number | undefined {
  pattern.lastIndex = index;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

/** A label as CommonMark compares it. */
function identifier(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, ' ')
    .trim()
    .toLowerCase()
    .toUpperCase();
}

/**
 * The definitions and used reference links of a text too long for the Markdown
 * parser, by the index of their opening bracket, in time that grows with the
 * text's length. A link has its destination and a definition has none.
 *
 * It reads code as prose and does not check that each construct is one the
 * parser would accept in that place.
 */
export function referenceSpans(text: string): Map<number, { end: number; url?: string }> {
  const spans = new Map<number, { end: number; url?: string }>();
  const definitions = readDefinitions(text, spans);
  if (definitions.size === 0) return spans;

  const urls = new Map<string, string | undefined>();
  const urlOf = (label: string): string | undefined => {
    const id = identifier(label);
    const destination = definitions.get(id);
    if (destination === undefined) return undefined;
    if (!urls.has(id)) {
      // The parser decodes escapes and character references in it.
      const node = fromMarkdown(`[x]: ${destination}`).children[0];
      urls.set(id, node?.type === 'definition' ? node.url : undefined);
    }
    return urls.get(id);
  };

  const open: { start: number; nested: boolean }[] = [];
  // A link holds no other link, so a bracket that opened before one opens none.
  let closedLinks = 0;
  BRACKET.lastIndex = 0;
  for (let token = BRACKET.exec(text); token !== null; token = BRACKET.exec(text)) {
    const at = token.index;
    if (token[0] === '[') {
      const definition = spans.get(at);
      if (definition && definition.url === undefined) BRACKET.lastIndex = definition.end;
      else open.push({ start: at, nested: false });
      continue;
    }
    if (token[0] !== ']') {
      if (token[0][0] === '\\') continue;
      open.length = 0;
      closedLinks = 0;
      continue;
    }
    const opening = open.pop();
    if (opening === undefined) continue;
    const parent = open[open.length - 1];
    if (parent) parent.nested = true;
    const image = text[opening.start - 1] === '!';
    const usable = image || open.length >= closedLinks;
    closedLinks = Math.min(closedLinks, open.length);
    if (!usable) continue;
    if (text[at + 1] !== '(') {
      REFERENCE_LABEL.lastIndex = at + 1;
      const second = REFERENCE_LABEL.exec(text);
      // A label with an opening bracket straight after it is not a link by itself.
      if (!second && text[at + 1] === '[') continue;
      const end = second ? REFERENCE_LABEL.lastIndex : at + 1;
      let label = second?.[1];
      if (!label && !opening.nested && at - opening.start <= 1_000) {
        label = text.slice(opening.start + 1, at);
      }
      const url = label ? urlOf(label) : undefined;
      if (url === undefined) continue;
      spans.set(opening.start, { end, url });
      BRACKET.lastIndex = end;
    }
    if (!image) closedLinks = open.length;
  }
  return spans;
}

/** Each label's first destination. Adds every definition to `spans`. */
function readDefinitions(
  text: string,
  spans: Map<number, { end: number; url?: string }>,
): Map<string, string> {
  const definitions = new Map<string, string>();
  const titles = markdownTitles(text);
  let blankLine = -1;
  /** Whether a blank line starts between the two indexes, which only rise. */
  const blankBetween = (start: number, end: number): boolean => {
    if (blankLine < start) {
      BLANK_LINE.lastIndex = start;
      blankLine = BLANK_LINE.exec(text)?.index ?? Number.POSITIVE_INFINITY;
    }
    return blankLine < end;
  };
  // A definition cannot interrupt a paragraph.
  let paragraph = false;
  let quotes = 0;
  for (let line = 0; line < text.length; ) {
    const start = endOf(CONTAINERS, text, line) ?? line;
    const markers = text.slice(line, start);
    const depth = markers.split('>').length - 1;
    if (depth > quotes || /[^ \t>]/.test(markers)) paragraph = false;
    quotes = depth;

    DEFINITION.lastIndex = start;
    const found = paragraph ? null : DEFINITION.exec(text);
    if (found?.[1]?.trim()) {
      const destinationEnd = DEFINITION.lastIndex;
      const beforeTitle = endOf(BEFORE_TITLE, text, destinationEnd) ?? destinationEnd;
      const title = beforeTitle > destinationEnd ? titles(beforeTitle) : beforeTitle;
      let end = title;
      let next =
        title > beforeTitle && !blankBetween(beforeTitle, title)
          ? endOf(LINE_END, text, title)
          : undefined;
      if (next === undefined) {
        end = destinationEnd;
        next = endOf(LINE_END, text, destinationEnd);
      }
      if (next !== undefined) {
        spans.set(start, { end });
        const id = identifier(found[1]);
        if (!definitions.has(id)) definitions.set(id, found[2] as string);
        line = next;
        continue;
      }
    }
    const next = endOf(LINE, text, start) as number;
    paragraph =
      text.slice(start, next).trim().length > 0 && endOf(CLOSED_LINE, text, start) === undefined;
    line = next;
  }
  return definitions;
}
