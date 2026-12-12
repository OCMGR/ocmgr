import { transientBody } from '@ocmgr/core';
import { type DefaultTreeAdapterTypes, html, parseFragment } from 'parse5';

/** Normalise source HTML into transient message words before it reaches the domain. */
export function transientHtmlBody(value: unknown): { body?: string } {
  return typeof value === 'string' ? transientBody(htmlText(value)) : {};
}

const ENTITY = /&(?:[a-z][a-z0-9]{1,31}|#\d{1,7}|#x[0-9a-f]{1,6});/i;

/**
 * Anything that could be markup: `<` followed by a letter, `/`, `!` or `?`
 * with a `>` somewhere after it, an opened comment, or an entity. Such a body
 * always goes through the parser, so a script, a style block or a comment is
 * dropped even when there are no text tags.
 */
function maybeMarkup(value: string): boolean {
  // The first possible tag opening has a `>` after it iff any does; two linear
  // scans rather than a backtracking pattern over a long description.
  const open = value.search(/<[a-z/!?]/i);
  if (open !== -1 && value.indexOf('>', open) !== -1) return true;
  return value.includes('<!--') || ENTITY.test(value);
}

/**
 * Every HTML element name, current and obsolete (WHATWG's index plus the
 * parser's own special names); anything else is not a tag but a `<word>`.
 */
const KNOWN_TAGS: ReadonlySet<string> = new Set([
  ...Object.values(html.TAG_NAMES),
  ...'a abbr acronym address applet area article aside audio b base basefont bdi bdo bgsound big blink blockquote body br button canvas caption center cite code col colgroup data datalist dd del details dfn dialog dir div dl dt em embed fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins isindex kbd keygen label legend li link listing main map mark marquee math menu menuitem meta meter multicol nav nextid nobr noembed noframes noscript object ol optgroup option output p param picture plaintext pre progress q rb rp rt rtc ruby s samp script search section select slot small source spacer span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track tt u ul var video wbr xmp'.split(
    ' ',
  ),
]);

/**
 * For a field a vendor fills with HTML *or* plain text (Circle's description,
 * Meetup's event description). What might be markup is parsed; a `<word>` the
 * parser does not know as an element is kept as the literal text it was, so a
 * plain description's `<generics>` or `<T>` stays in the transient tone text
 * rather than being swallowed as an element. Nothing here is stored.
 */
export function transientMaybeHtmlBody(value: unknown): { body?: string } {
  if (typeof value !== 'string') return {};
  return maybeMarkup(value)
    ? transientBody(htmlText(value, { keepUnknownTags: true }))
    : transientBody(value);
}

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'td',
  'th',
  'tr',
  'ul',
]);

/**
 * Decode entities and read text nodes, omitting attributes, comments, scripts,
 * styles and templates. With `keepUnknownTags`, an element that is really a
 * plain-text `<word>` (`plainWord`) is written back as the source text of its
 * tags, around its children.
 */
function htmlText(value: string, options: { keepUnknownTags?: boolean } = {}): string {
  const keep = options.keepUnknownTags === true;
  const parts: string[] = [];
  const pending: (DefaultTreeAdapterTypes.Node | string)[] = [
    parseFragment(value, { sourceCodeLocationInfo: keep }),
  ];
  while (pending.length) {
    const node = pending.pop();
    if (typeof node === 'string') {
      parts.push(node);
    } else if (node && 'value' in node) {
      parts.push(node.value);
    } else if (node && 'childNodes' in node) {
      const tag = 'tagName' in node ? node.tagName : '';
      if (['script', 'style', 'template'].includes(tag)) continue;
      const block = BLOCK_TAGS.has(tag);
      if (block) {
        parts.push(' ');
        pending.push(' ');
      }
      const location =
        keep && 'tagName' in node && plainWord(node) ? literalTags(node, value) : null;
      if (location) {
        parts.push(location.start);
        if (location.end) pending.push(location.end);
      }
      for (let index = node.childNodes.length - 1; index >= 0; index--)
        pending.push(node.childNodes[index] as DefaultTreeAdapterTypes.Node);
    }
  }
  return parts.join('');
}

/**
 * Whether an element the parser built is really a plain-text `<word>`: a name
 * that is not an HTML element, not a custom element (a vendor's
 * `<action-text-attachment>` is markup, and a name with a hyphen is how
 * one is spelled), and no attribute with a value. Anything else is markup,
 * and its attributes (a Circle attachment's signed id, URL and filename) never
 * become tone text. `<T extends Foo>` stays a word.
 */
function plainWord(node: DefaultTreeAdapterTypes.Element): boolean {
  return (
    !KNOWN_TAGS.has(node.tagName) &&
    !node.tagName.includes('-') &&
    node.attrs.every((attr) => attr.value === '')
  );
}

/** The source text of an element's start and end tags, when the parser recorded them. */
function literalTags(
  node: DefaultTreeAdapterTypes.Element,
  value: string,
): { start: string; end?: string } | null {
  const location = node.sourceCodeLocation;
  if (!location?.startTag) return null;
  const { startTag, endTag } = location;
  return {
    start: value.slice(startTag.startOffset, startTag.endOffset),
    ...(endTag ? { end: value.slice(endTag.startOffset, endTag.endOffset) } : {}),
  };
}
