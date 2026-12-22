import { Link } from '@tanstack/react-router';
import type { LinkExplanation } from '../../api/client.js';
import { useCanWrite } from '../../api/permissions.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { docsUrl } from '../../lib/docs.js';
import { linkProvenance, percent } from '../../lib/language.js';
import { Control, cx, Panel, Pill } from '../../ui/primitives.js';
import { SectionHeading } from '../../ui/SectionHeading.js';
import { Tooltip } from '../../ui/Tooltip.js';

// ---------------------------------------------------------------------------
// One link
// ---------------------------------------------------------------------------

export function LinkRow({
  link,
  last,
  onUndo,
}: {
  link: LinkExplanation;
  last: boolean;
  onUndo?: () => void;
}) {
  const canWrite = useCanWrite();
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  return (
    <div className={cx('flex items-start gap-3 px-4 py-3', !last && 'border-b border-rule')}>
      <span className="flex min-w-0 grow flex-col gap-1 [overflow-wrap:anywhere]">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-cell text-ink">{link.aLabel}</span>
          <span className="text-muted">+</span>
          <span className="font-mono text-cell text-ink">{link.bLabel}</span>
          <Pill dim={link.confidence < 0.9}>{percent(link.confidence)}</Pill>
          {link.pinned && <Pill dim>pinned</Pill>}
        </span>
        <span className="text-fine text-muted">{linkProvenance(link)}</span>
        {link.evidence.length > 0 && (
          <span className="flex flex-col gap-0.5 pt-0.5 text-fine text-muted">
            {link.evidence.slice(0, 4).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </span>
        )}
        {link.reason !== undefined && <span className="text-fine text-ink">“{link.reason}”</span>}
      </span>
      {canWrite && onUndo !== undefined && (
        <Tooltip
          content={
            link.pinned && !owner
              ? 'Only an owner can undo a pinned merge.'
              : 'Removes this link and records that the accounts are different people.'
          }
          disabledReason={link.pinned && !owner}
          docsHref={docsUrl('members/matching')}
        >
          <Control variant="ghost" onClick={onUndo} disabled={link.pinned && !owner}>
            Undo this merge
          </Control>
        </Tooltip>
      )}
    </div>
  );
}

export function HistoryTab({
  open,
  removed,
  pending = false,
  error,
}: {
  open: LinkExplanation[];
  removed: LinkExplanation[];
  pending?: boolean;
  /** A failed read is not an empty history. */
  error?: Error | null;
}) {
  return (
    <section className="flex flex-col gap-3">
      <SectionHeading title="History" />
      {error != null && (
        <p role="alert" className="text-base text-ink">
          Could not read this member’s merges: {error.message}
        </p>
      )}
      {!pending && error == null && removed.length === 0 && open.length === 0 && (
        <p className="text-base text-muted">Nothing has been merged or undone here.</p>
      )}
      <Panel>
        {[...open, ...removed]
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map((link, index, all) => (
            <LinkRow key={link.linkId} link={link} last={index === all.length - 1} />
          ))}
      </Panel>
      <p className="text-fine text-muted">
        <Link to="/history" className="text-accent-text hover:underline">
          History →
        </Link>
      </p>
    </section>
  );
}
