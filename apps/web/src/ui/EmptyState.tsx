/**
 * The first-run page of a section: what it does, a small picture of a real
 * row, three steps to get started and the guides (Paper page "App — Empty
 * states", December 2026).
 *
 * It is shown only while a section has never had anything in it. A view that
 * is empty because of a search or a filter keeps its one muted line, because
 * the reader already knows what the section is for.
 *
 * Every colour is a theme token, so the dark scheme needs nothing here.
 */
import {
  type CSSProperties,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { cx } from './primitives.js';

export type EmptyStep = { title: string; body: string; link: ReactNode };
export type EmptyGuide = { label: string; href: string };

/** A step's one link: accent type, with the arrow the designs give it. */
export const stepLinkClass = 'self-start text-base font-medium text-accent-text hover:underline';

/** The secondary hero action: an outline control that opens a guide. */
export const guideButtonClass =
  'pressable inline-flex items-center whitespace-nowrap rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash';

/** A link to the docs site, opened beside the app. */
export function DocsLink({
  href,
  className = stepLinkClass,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={className}>
      {children}
    </a>
  );
}

export function EmptyState({
  kicker,
  title,
  body,
  actions,
  more,
  picture,
  steps,
  guides,
  testId,
}: {
  /** One short line above the headline: "No links yet". */
  kicker: string;
  title: string;
  /** One or two sentences: what the section does. */
  body: string;
  /** The primary action (only for those who may take it) and the guide. */
  actions: ReactNode;
  /** Anything that belongs under the actions, such as template chips. */
  more?: ReactNode;
  /** A 560 × 300 picture of a real row. Decorative; scaled to fit, hidden below `lg`. */
  picture: ReactNode;
  steps: readonly [EmptyStep, EmptyStep, EmptyStep];
  guides: readonly EmptyGuide[];
  testId?: string;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className="flex w-full max-w-[1192px] flex-col gap-10 px-4 py-8 md:gap-12 md:px-8 md:pt-14 md:pb-12 xl:px-12 2xl:px-24"
    >
      <div className="flex items-center gap-10 xl:gap-16">
        <div className="flex w-full max-w-[376px] flex-col gap-4 lg:shrink-0">
          <p className="text-fine text-muted">{kicker}</p>
          <h2 id={id} className="text-figure font-semibold text-ink">
            {title}
          </h2>
          <p className="text-row leading-[21px] text-muted">{body}</p>
          <div className="flex flex-wrap items-center gap-2 pt-2">{actions}</div>
          {more}
        </div>
        <Picture>{picture}</Picture>
      </div>

      <div className="flex flex-col gap-4 border-t border-rule pt-7">
        <h3 className="text-section font-semibold text-ink">Get started</h3>
        <ol className="grid gap-6 md:grid-cols-3 md:gap-10">
          {steps.map((step, index) => (
            <li key={step.title} className="flex gap-3">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-faint text-fine font-semibold text-ink">
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-row font-semibold text-ink">{step.title}</span>
                <p className="text-base leading-[19px] text-muted">{step.body}</p>
                {step.link}
              </div>
            </li>
          ))}
        </ol>
      </div>

      <nav
        aria-label="Guides"
        className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-panel bg-chrome px-4 py-3 text-base"
      >
        <span className="flex items-center gap-2 text-muted">
          <BookIcon />
          Guides
        </span>
        {guides.map((guide) => (
          <DocsLink
            key={guide.href}
            href={guide.href}
            className="text-ink underline decoration-faint underline-offset-[3px] hover:decoration-ink"
          >
            {guide.label}
          </DocsLink>
        ))}
      </nav>
    </section>
  );
}

/**
 * The picture is drawn at 560 × 300 and scaled down to the room beside the
 * copy, so a laptop keeps it in the row rather than pushing the steps below
 * it. Below the `lg` breakpoint there is no room, and it is left out.
 */
function Picture({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (width > 0) setScale(Math.min(1, width / 560));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={frame}
      aria-hidden="true"
      className="hidden min-w-[280px] max-w-[560px] grow basis-0 lg:block"
    >
      <div
        className="relative h-[300px] w-[560px] overflow-hidden rounded-[12px] bg-chrome"
        style={{ zoom: scale }}
      >
        {children}
      </div>
    </div>
  );
}

/** A card inside a picture: the raised surface, placed by the caller. */
export function PictureCard({
  className,
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div
      className={cx(
        'absolute rounded-[10px] bg-raised [box-shadow:var(--shadow-raised)]',
        className,
      )}
      style={style}
    >
      {children}
    </div>
  );
}

function BookIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 19.5V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2Zm0 0A2 2 0 0 0 6 22h14v-4" />
    </svg>
  );
}
