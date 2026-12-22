import { Fragment } from 'react';

/** The three inline marks shared descriptions use: `code`, **strong** and *emphasis*. */
const mark = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;

/**
 * Text written once for the CLI, the docs and agents, shown here with its
 * inline Markdown formatted. Anything else in the text stays as written.
 */
export function InlineMarkdown({ children }: { children: string }) {
  const parts = [];
  let end = 0;
  for (const match of children.matchAll(mark)) {
    const [whole, code, strong, emphasis] = match;
    parts.push(
      <Fragment key={match.index}>
        {children.slice(end, match.index)}
        {code !== undefined ? (
          <code className="font-mono">{code}</code>
        ) : strong !== undefined ? (
          <strong className="font-semibold">{strong}</strong>
        ) : (
          <em>{emphasis}</em>
        )}
      </Fragment>,
    );
    end = match.index + whole.length;
  }
  return (
    <>
      {parts}
      {children.slice(end)}
    </>
  );
}
