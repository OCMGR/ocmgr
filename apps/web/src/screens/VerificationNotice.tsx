import { useEffect, useRef } from 'react';

// Presentation only. The setup form supplies fixed local guidance, never a
// provider response. Account discovery can put a lookup summary before the cause.
export function VerificationNotice({
  message,
  onChooseVersion,
}: {
  message: string;
  onChooseVersion: (() => void) | undefined;
}) {
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const sentences = message.split('. ');
  const http = / \((HTTP \d{3})\)\.?$/;
  const causeIndex = Math.max(
    0,
    sentences.findIndex((line) => http.test(line)),
  );
  const cause = sentences[causeIndex] ?? message;
  const status = cause.match(http)?.[1];
  const title = cause.replace(http, '').replace(/\.$/, '');
  const guidance = sentences.slice(causeIndex + 1).join('. ');

  return (
    <div
      ref={notice}
      role="alert"
      className="flex items-start gap-2 rounded-panel border border-rule bg-panel p-3 text-ink"
    >
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 16 16"
        className="shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      >
        <circle cx="8" cy="8" r="6.25" />
        <path d="M8 4.9v3.6M8 11v.1" />
      </svg>
      <div className="flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
        <div className="flex items-baseline justify-between gap-2">
          <strong className="text-base font-semibold">{title}</strong>
          {status && <span className="shrink-0 text-fine text-muted tabular-nums">{status}</span>}
        </div>
        {guidance && <p className="text-fine text-muted">{guidance}</p>}
        {onChooseVersion && (
          <button
            type="button"
            className="mt-1 self-start text-fine font-medium text-accent-text"
            onClick={onChooseVersion}
          >
            Choose version <span aria-hidden="true">↑</span>
          </button>
        )}
      </div>
    </div>
  );
}
