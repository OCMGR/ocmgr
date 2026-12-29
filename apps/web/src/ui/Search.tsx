/**
 * ⌘K.
 *
 * One field, one list, and nothing clever: it searches members, because that is
 * what a person opening a search box in this app is looking for — and
 * organisations beneath them (ADR 0036), because "who is at Acme" is the other
 * thing people type into it. Commands and navigation are not in here — the
 * sidebar already provides those destinations, and a palette offering them
 * would be a longer way to click one.
 *
 * `scope: 'members'` is the same palette asked one question only: "Merge
 * with…" opens it to pick a person, and an organisation there would be an
 * answer to a question nobody asked.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMembers, useOrganisations } from '../api/queries.js';
import { sourceName } from '../lib/language.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { Overlay } from './Overlay.js';
import { Avatar, CrossIcon, cx, Kbd, SearchIcon } from './primitives.js';

export type SearchPick = { kind: 'member'; id: string } | { kind: 'organisation'; key: string };

function pickKey(pick: SearchPick) {
  return pick.kind === 'member' ? `member:${pick.id}` : `org:${pick.key}`;
}

export function Search({
  open,
  onClose,
  onPick,
  scope = 'all',
  title = 'Search members',
  exclude,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (pick: SearchPick) => void;
  scope?: 'all' | 'members';
  title?: string;
  /** A member not to offer — the one "Merge with…" was opened from. */
  exclude?: string | undefined;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState('');
  const [settled, setSettled] = useState('');
  const [highlight, setHighlight] = useState<string>();
  /*
   * The field is `term`; the query uses `settled` after a 180ms delay.
   * Putting every keystroke into the query key would create a cache entry and
   * trigram search for each prefix. The delay is below the roughly 200ms that
   * feels instant but above a fast typist's inter-key gap, so a word usually
   * costs one request.
   */
  const query = useMembers(settled, {});
  const searchingOrgs = scope === 'all' && open && settled !== '';
  const orgQuery = useOrganisations({ query: settled, sort: 'members' }, searchingOrgs);
  const members = useMemo(
    () =>
      (query.data?.pages[0]?.members ?? [])
        .filter((m) => m.memberId !== exclude)
        .slice(0, scope === 'all' ? 6 : 8),
    [query.data, exclude, scope],
  );
  const orgs = useMemo(
    () =>
      scope === 'all' && settled !== ''
        ? (orgQuery.data?.pages[0]?.organisations ?? []).slice(0, 4)
        : [],
    [orgQuery.data, scope, settled],
  );
  /** One list for the arrow keys: the people, then the companies. */
  const picks = useMemo<SearchPick[]>(
    () => [
      ...members.map((m) => ({ kind: 'member' as const, id: m.memberId })),
      ...orgs.map((o) => ({ kind: 'organisation' as const, key: o.key ?? o.id })),
    ],
    [members, orgs],
  );

  // Members can arrive after organizations and shift every company down.
  // Keep an explicit selection on the same row as the list fills in. A row that
  // appears under a resting pointer is not a selection, so rows listen for
  // movement: browsers fire mouseenter there without the mouse having moved.
  const selected = picks.findIndex((pick) => pickKey(pick) === highlight);
  const current = Math.max(0, selected);
  function highlightRow(index: number) {
    const pick = picks[index];
    if (term !== settled || !pick) return;
    setHighlight(pickKey(pick));
  }

  useEffect(() => {
    if (term === settled) return;
    const timer = setTimeout(() => setSettled(term), 180);
    return () => clearTimeout(timer);
  }, [term, settled]);

  /*
   * When Enter is pressed before typing settles, the visible list still
   * answers the previous term. Settle the current term and wait for its first
   * answer so a quick "grace⏎" cannot open somebody from the previous list.
   */
  const [enterPending, setEnterPending] = useState(false);
  const answered =
    !query.isPending && (members.length > 0 || !searchingOrgs || !orgQuery.isPending);
  useEffect(() => {
    if (!open || !enterPending || term !== settled || !answered) return;
    setEnterPending(false);
    const pick = picks[0];
    if (pick !== undefined) onPick(pick);
  }, [open, enterPending, term, settled, answered, picks, onPick]);

  useEffect(() => {
    if (!open) {
      setTerm('');
      setSettled('');
      setHighlight(undefined);
      setEnterPending(false);
    }
  }, [open]);

  if (!open) return null;

  return (
    <Overlay title={title} onClose={onClose} width="max-w-[560px]" instant mobile="fullscreen">
      <div className="flex items-center gap-3 md:contents">
        <div className="flex h-search-m min-w-0 grow items-center gap-2 rounded-sheet bg-wash px-3 md:contents">
          <span className="text-muted md:hidden">
            <SearchIcon />
          </span>
          <input
            ref={input}
            value={term}
            onChange={(e) => {
              setTerm(e.target.value);
              setHighlight(undefined);
              setEnterPending(false);
            }}
            onCompositionStart={() => setEnterPending(false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setEnterPending(false);
                highlightRow(Math.min(picks.length - 1, current + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setEnterPending(false);
                highlightRow(Math.max(0, current - 1));
              } else if (e.key === 'Enter') {
                // With no explicit selection, wait for members before assuming
                // that a company appearing first is the best match.
                if (term !== settled || (selected < 0 && !answered)) {
                  setSettled(term);
                  setEnterPending(true);
                  return;
                }
                setEnterPending(false);
                const pick = picks[current];
                if (pick !== undefined) onPick(pick);
              }
            }}
            placeholder={
              scope === 'all'
                ? 'Name, handle, company, email or organization'
                : 'Name, handle, company or email'
            }
            aria-label={title}
            // biome-ignore lint/a11y/noAutofocus: the overlay exists to take this one field.
            autoFocus
            className="min-w-0 w-full bg-transparent text-title text-ink outline-none md:rounded-control md:border md:border-rule md:bg-ground md:px-3 md:py-2.5 md:text-nav md:focus:border-accent"
          />
          {term && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setTerm('');
                setSettled('');
                setHighlight(undefined);
                setEnterPending(false);
                input.current?.focus();
              }}
              className="flex size-control shrink-0 items-center justify-center text-muted md:hidden"
            >
              <CrossIcon />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="h-row-compact shrink-0 text-section text-accent-text md:hidden"
        >
          Cancel
        </button>
      </div>
      <div className="flex flex-col">
        {members.length > 0 && (
          <p className="py-1 text-base text-muted md:hidden">
            Members ·{' '}
            {!exclude && query.data?.pages[0]
              ? memberTotalLabel(query.data.pages[0], false)
              : members.length.toLocaleString('en-GB')}
          </p>
        )}
        {members.map((member, index) => (
          <button
            key={member.memberId}
            type="button"
            onClick={() => onPick({ kind: 'member', id: member.memberId })}
            onMouseMove={() => highlightRow(index)}
            className={cx(
              'flex min-h-row items-center gap-3 border-b border-rule py-2 text-left truncate md:min-h-0 md:items-baseline md:gap-2 md:rounded-control md:border-0 md:px-3',
              index === current && 'bg-wash',
            )}
          >
            <span className="md:hidden">
              <Avatar
                name={member.name ?? member.handle ?? 'Unnamed'}
                memberId={member.memberId}
                hasAvatar={member.hasAvatar}
              />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5 md:contents">
              <span className="truncate text-title text-ink md:text-base">
                <SearchName name={member.name ?? member.handle ?? 'Unnamed'} term={settled} />
              </span>
              <span className="truncate text-base text-muted md:font-mono md:text-fine">
                {member.sources.map(sourceName).join(', ')}
              </span>
            </span>
            <span className="grow" />
            {index === current && (
              <span className="hidden md:contents">
                <Kbd>↵</Kbd>
              </span>
            )}
          </button>
        ))}
        {orgs.length > 0 && (
          <p className="pt-5 pb-1 text-base text-muted md:px-3 md:pt-2 md:text-fine">
            Organizations
            <span className="md:hidden">
              {' '}
              · {(orgQuery.data?.pages[0]?.total ?? orgs.length).toLocaleString('en-GB')}
            </span>
          </p>
        )}
        {orgs.map((o, n) => {
          const index = members.length + n;
          return (
            <button
              key={o.id}
              type="button"
              onClick={() => onPick({ kind: 'organisation', key: o.key ?? o.id })}
              onMouseMove={() => highlightRow(index)}
              className={cx(
                'flex min-h-row items-center gap-3 border-b border-rule py-2 text-left truncate md:min-h-0 md:items-baseline md:gap-2 md:rounded-control md:border-0 md:px-3',
                index === current && 'bg-wash',
              )}
            >
              <span className="md:hidden">
                <Avatar name={o.name ?? o.id} organisationId={o.id} hasLogo={o.hasLogo} />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5 md:contents">
                <span className="truncate text-title text-ink md:text-base">
                  <SearchName name={o.name ?? o.id} term={settled} />
                </span>
                <span className="truncate text-base text-muted md:font-mono md:text-fine">
                  {o.domain ?? `github.com/${o.githubLogin ?? ''}`}
                </span>
              </span>
              <span className="grow" />
              {index === current && (
                <span className="hidden md:contents">
                  <Kbd>↵</Kbd>
                </span>
              )}
            </button>
          );
        })}
        {/* Only once the typing has settled *and* the answer is in. "Nobody
            matches" flashing between keystrokes is a lie told 180ms at a
            time. */}
        {settled !== '' && term === settled && query.isError && (
          <p role="alert" className="px-3 py-2 text-base text-ink">
            Could not search: {query.error.message}
          </p>
        )}
        {/* A failed search is not an empty one: it is said above instead. */}
        {settled !== '' &&
          term === settled &&
          picks.length === 0 &&
          !query.isPending &&
          !query.isError && (
            <p className="px-3 py-2 text-base text-muted">Nobody matches “{settled}”.</p>
          )}
        {term === '' && (
          <p className="px-3 py-2 text-base text-muted">
            Type a name, a handle, a company or an email address.
          </p>
        )}
      </div>
    </Overlay>
  );
}

/** Literal matching, with no query text interpreted as markup or a regex. */
function SearchName({ name, term }: { name: string; term: string }) {
  if (!term || term.length > name.length) return name;
  // Lowercasing can change the length of a name. Match in the original string.
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(literal, 'iu').exec(name);
  if (!match) return name;
  return (
    <>
      {name.slice(0, match.index)}
      <span className="font-semibold md:font-normal">{match[0]}</span>
      {name.slice(match.index + match[0].length)}
    </>
  );
}
