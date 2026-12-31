import { extractUrls } from '@ocmgr/core';
import { fromMarkdown } from 'mdast-util-from-markdown';

/**
 * The Markdown parser's time can grow with the square of the text, and a forum
 * post can hold 32,000 characters: one post held a worker for ten seconds.
 */
const MAX_PARSED_LENGTH = 8_000;

/** Resolve CommonMark reference links before giving a profile's claims or a
 * post's mentions to the URL scanner. Reference definitions are never claims
 * in their own right, and an unused definition must not leak its destination.
 *
 * Text too long for the parser gives no URL if it holds a Markdown link. Only
 * the parser can tell where such a link goes, and a claim that is missing does
 * less harm than one for the wrong account. */
export function markdownUrls(text: string): string[] {
  const hasLinks = text.includes(']:') || text.includes('](');
  if (text.length > MAX_PARSED_LENGTH) return hasLinks ? [] : extractUrls(text);
  if (!hasLinks && (!text.includes('/') || !/[*_]/.test(text))) return extractUrls(text);
  let visible: string[] | undefined;
  const nodes = fromMarkdown(text).children.slice().reverse();
  const definitions = new Map<string, string>();
  const references: { start: number; end: number; id: string }[] = [];
  const spans = new Map<number, { end: number; url?: string }>();
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === 'emphasis' || node.type === 'strong') {
        // Blank only actual emphasis delimiters at a prose boundary. Keep
        // UTF-16 offsets stable for the spans below and leave URI paths alone.
        const previous = visible?.[start - 1] ?? text[start - 1];
        const startsWord =
          previous === undefined ||
          /\s/.test(previous) ||
          (/[("'>]/.test(previous) && (start === 1 || /\s/.test(text[start - 2] ?? '')));
        const next = visible?.[end] ?? text[end];
        const endsWord = next === undefined || /[\s.,;:!?)\]}>"']/.test(next);
        if (startsWord && endsWord) {
          const width = node.type === 'strong' ? 2 : 1;
          visible ??= text.split('');
          visible.fill(' ', start, start + width);
          visible.fill(' ', end - width, end);
        }
      } else if (node.type === 'definition') {
        spans.set(start, { end });
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      } else if (node.type === 'link' || node.type === 'image') {
        // CommonMark decodes escapes and character references in destinations.
        // Autolinks have no bracket and are already consumed by the URI scanner.
        const bracket = node.type === 'image' ? start + 1 : start;
        if (text[bracket] === '[') spans.set(bracket, { end, url: node.url });
      } else if (node.type === 'linkReference' || node.type === 'imageReference') {
        // The scanner visits the bracket after an image's exclamation mark.
        references.push({
          start: node.type === 'imageReference' ? start + 1 : start,
          end,
          id: node.identifier,
        });
      }
    }
    if ('children' in node) {
      for (const child of node.children.slice().reverse()) nodes.push(child);
    }
  }
  for (const { start, end, id } of references) {
    const url = definitions.get(id);
    if (url !== undefined) spans.set(start, { end, url });
  }
  return extractUrls(visible?.join('') ?? text, spans);
}
