import { Link } from '@tanstack/react-router';
import type { Member as MemberView } from '../../api/client.js';
import { docsUrl } from '../../lib/docs.js';
import { grouped } from '../../ui/Shell.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { railHeading, railSection } from './parts.js';

export function Organisations({ member }: { member: MemberView | undefined }) {
  const organisations = member?.organisations ?? [];
  if (organisations.length === 0) return null;
  return (
    <section className={railSection}>
      <h2 className={railHeading}>
        <Tooltip
          content="Derived from email domains and GitHub orgs, not reported by a source."
          docsHref={docsUrl('members/organisations')}
        >
          Organization
        </Tooltip>
      </h2>
      {organisations.map((o) => (
        <Link
          key={o.id}
          to="/organisations/$key"
          params={{ key: o.key ?? o.id }}
          className="flex items-center gap-2.5 hover:underline"
        >
          <span
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-chip bg-clay text-cap font-semibold text-solid-ink"
            aria-hidden="true"
          >
            {(o.name ?? o.id).slice(0, 2).toUpperCase()}
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-ink">{o.name ?? o.id}</span>
            <span className="truncate text-fine text-muted">
              <Tooltip content="Excludes your team." docsHref={docsUrl('members/organisations')}>
                {`${grouped(o.members)} community ${o.members === 1 ? 'member' : 'members'}`}
              </Tooltip>
            </span>
          </span>
        </Link>
      ))}
    </section>
  );
}
