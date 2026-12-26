import { extractUrls } from '@ocmgr/core';
import { fromMarkdown } from 'mdast-util-from-markdown';

/**
 * The Markdown parser's time grows with the square of some short repeated
 * patterns (`1. 1. 1. …`), and a forum post can hold 32,000 characters: one post
 * held a worker for ten seconds. Longer text is scanned without the parser.
 */
const MAX_PARSED_LENGTH = 8_000;
/** A reference definition's first line: its destination alone is never a claim or a mention. */
const DEFINITION_LINE = /^[ \t>]*\[[^\]\n]*\]:.*$/gm;

/** Resolve CommonMark reference links before giving a profile's claims or a
 * post's mentions to the URL scanner. Reference definitions are never claims
 * in their own right, and an unused definition must not leak its destination. */
export function markdownUrls(text: string): string[] {
  if (!text.includes(']:') && !text.includes('](')) return extractUrls(text);
  if (text.length > MAX_PARSED_LENGTH) return extractUrls(text.replace(DEFINITION_LINE, ''));
  const nodes = fromMarkdown(text).children.slice().reverse();
  const definitions = new Map<string, string>();
  const references: { start: number; end: number; id: string }[] = [];
  const spans = new Map<number, { end: number; url?: string }>();
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === 'definition') {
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
  return extractUrls(text, spans);
}
