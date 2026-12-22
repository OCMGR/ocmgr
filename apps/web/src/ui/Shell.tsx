/** Shared frame and workspace navigation. */
import { Link, useRouterState } from '@tanstack/react-router';
import {
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { useAttention } from '../api/attention.js';
import { useLinkSettings } from '../api/links.js';
import { useNeedsYou } from '../api/queries/digest.js';
import {
  useConnections,
  useDestinations,
  useSinks,
  useStats,
  useWorkspaceSettings,
} from '../api/queries.js';
import { useReports } from '../api/reports.js';
import { activeWorkspace, useSession, useSignOut, useSwitchWorkspace } from '../api/session.js';
import { isCompletedCsv, isShownSource, sourceHealth } from '../lib/source-health.js';
import { NewWorkspace } from './NewWorkspace.js';
import { Overlay } from './Overlay.js';
import {
  ActivityIcon,
  ChevronUpDown,
  cx,
  DestinationsIcon,
  HistoryIcon,
  HomeIcon,
  LinksIcon,
  MembersIcon,
  MoreIcon,
  moveInMenu,
  NetworkIcon,
  OrgsIcon,
  PersonIcon,
  ReportsIcon,
  RoutingIcon,
  SearchIcon,
  SegmentsIcon,
  SettingsIcon,
  SignOutIcon,
  SourcesIcon,
  TagIcon,
  TickIcon,
} from './primitives.js';
import { Tooltip } from './Tooltip.js';
import { UserAvatar } from './UserAvatar.js';
import { usePopover } from './usePopover.js';

/** Every path that opens Members' sub-links in the sidebar. */
const MEMBERS_SECTION = ['/members', '/import', '/review', '/merges', '/network'];
const REPORTS_SECTION = ['/reports', '/outcomes'];

/** `18,402`. The sidebar's counts are read at a glance, never parsed. */
export const grouped = (n: number): string => n.toLocaleString('en-GB');

/** Shared by the sidebar and the phone tabs, including section sub-routes. */
function sectionActive(path: string, to: string, match?: string | string[], exact = false) {
  const targets = match === undefined ? [to] : Array.isArray(match) ? match : [match];
  return exact
    ? path === to
    : targets.some((target) => path === target || path.startsWith(`${target}/`));
}

function activityCount(needs: NonNullable<ReturnType<typeof useNeedsYou>['data']>['needs_you']) {
  const unanswered = needs?.items.find((item) => item.kind === 'unanswered');
  const questions =
    unanswered?.kind === 'unanswered' && 'count' in unanswered ? unanswered : undefined;
  return {
    questions,
    activity: questions?.capped ? `${grouped(questions.count - 1)}+` : questions?.count,
  };
}

// Only the small, mutually exclusive navigation chrome observes the breakpoint.
// Routes, screen trees and their data hooks are identical at every width.
const phoneQuery = '(max-width: 767px)';
function subscribePhone(notify: () => void) {
  const media = window.matchMedia?.(phoneQuery);
  media?.addEventListener('change', notify);
  return () => media?.removeEventListener('change', notify);
}
const phoneSnapshot = () => window.matchMedia?.(phoneQuery).matches ?? false;
const MobileShellContext = createContext<{
  phone: boolean;
  openSearch: () => void;
  actionNode: HTMLDivElement | null;
  registerActionBar: () => () => void;
  actionBars: number;
  setActionNode: (node: HTMLDivElement | null) => void;
} | null>(null);

/** Frame owns the search opener, navigation and portal destination. */
export function MobileShellProvider({
  children,
  openSearch,
}: {
  children: ReactNode;
  openSearch: () => void;
}) {
  const phone = useSyncExternalStore(subscribePhone, phoneSnapshot, () => false);
  const [actionNode, setActionNode] = useState<HTMLDivElement | null>(null);
  const [actionBars, setActionBars] = useState(0);
  const registerActionBar = useCallback(() => {
    setActionBars((count) => count + 1);
    return () => setActionBars((count) => count - 1);
  }, []);
  return (
    <MobileShellContext.Provider
      value={{ phone, openSearch, actionNode, registerActionBar, actionBars, setActionNode }}
    >
      {children}
    </MobileShellContext.Provider>
  );
}

/**
 * The phone's bottom bars: the tab bar, and the slot a screen's
 * `MobileActionBar` renders into. Frame places them inside its fixed frame so
 * they share a stacking context with the screens' dialogs, which then open
 * above them rather than under the tabs.
 */
export function MobileBars() {
  const shell = useContext(MobileShellContext);
  const tabs = useRef<HTMLElement>(null);
  const phone = shell?.phone;
  const actionBars = shell?.actionBars;
  const actionNode = shell?.actionNode;
  useLayoutEffect(() => {
    const root = document.documentElement;
    const bar = phone ? (actionBars ? actionNode : tabs.current) : null;
    if (!bar) {
      root.style.removeProperty('--mobile-bottom-bar-h');
      return;
    }
    // The border box includes the safe-area padding, even for taller bulk bars.
    const measure = () =>
      root.style.setProperty('--mobile-bottom-bar-h', `${bar.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    // Safe-area padding can change with the viewport without resizing the content box.
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      root.style.removeProperty('--mobile-bottom-bar-h');
    };
  }, [phone, actionBars, actionNode]);
  if (!shell) return null;
  return (
    <>
      {shell.phone && <MobileTabBar hidden={shell.actionBars > 0} barRef={tabs} />}
      <div
        ref={shell.setActionNode}
        hidden={!shell.phone || shell.actionBars === 0}
        className="mobile-bottom-bar md:hidden"
      />
    </>
  );
}

/**
 * Whether the phone layout is showing. For small, mutually exclusive pieces
 * of markup only: a screen keeps one tree, one route and the same hooks at
 * every width, and CSS (`md:hidden`, `hidden md:…`) is the first choice.
 */
export function usePhone(): boolean {
  return useContext(MobileShellContext)?.phone ?? false;
}

/**
 * A screen lends its buttons to the shell: while this is mounted on a phone
 * the bar takes the tab bar's place, and unmounting restores the tabs.
 */
export function MobileActionBar({
  children,
  className,
  expanded = false,
  desktopFallback = false,
}: {
  children: ReactNode;
  /** Replaces the bar's own layout classes. */
  className?: string;
  /** Taller than the tab bar: a summary line above the buttons. */
  expanded?: boolean;
  /**
   * Render `children` in place at md+ instead of nothing, so one existing
   * toolbar moves into the phone slot without being written twice.
   */
  desktopFallback?: boolean;
}) {
  const shell = useContext(MobileShellContext);
  const register = shell?.registerActionBar;
  useEffect(() => register?.(), [register]);
  if (shell?.phone && shell.actionNode)
    return createPortal(
      <div
        className={
          className ??
          cx(
            'flex items-center justify-between gap-2 px-4',
            expanded ? 'min-h-tabs-m py-3' : 'h-tabs-m',
          )
        }
      >
        {children}
      </div>,
      shell.actionNode,
    );
  return desktopFallback ? children : null;
}

export function MobileTabBar({
  hidden = false,
  barRef,
}: {
  hidden?: boolean;
  barRef?: Ref<HTMLElement>;
}) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const location = useRouterState({ select: (s) => s.location.href });
  const [more, setMore] = useState(false);
  const digest = useNeedsYou();
  const { activity } = activityCount(digest.isError ? undefined : digest.data?.needs_you);
  useEffect(() => {
    if (location) setMore(false);
  }, [location]);
  useEffect(() => {
    if (hidden) setMore(false);
  }, [hidden]);
  // Network and Import are reached from More on phones, so More, not Members,
  // owns them here.
  const phoneMembers = MEMBERS_SECTION.filter((p) => p !== '/network' && p !== '/import');
  const tabs = [
    { to: '/', label: 'Home', icon: <HomeIcon /> },
    { to: '/activity', label: 'Activity', icon: <ActivityIcon /> },
    { to: '/members', label: 'Members', icon: <MembersIcon /> },
    { to: '/organisations', label: 'Orgs', icon: <OrgsIcon /> },
  ];
  const inMore =
    more ||
    !tabs.some((tab) =>
      sectionActive(
        path === '/attention' ? '/' : path,
        tab.to,
        tab.to === '/members' ? phoneMembers : undefined,
        tab.to === '/',
      ),
    );
  const tabClass =
    'relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.75 text-tab-m';
  return (
    <>
      <nav
        ref={barRef}
        aria-label="Phone navigation"
        hidden={hidden}
        className="mobile-bottom-bar md:hidden"
      >
        <div className="flex h-tabs-m px-1.5">
          {tabs.map((tab) => {
            const active = sectionActive(
              path === '/attention' ? '/' : path,
              tab.to,
              tab.to === '/members' ? phoneMembers : undefined,
              tab.to === '/',
            );
            return (
              <Link
                key={tab.to}
                to={tab.to}
                aria-current={active ? 'page' : undefined}
                className={cx(tabClass, active ? 'font-semibold text-ink' : 'text-muted')}
              >
                <span className={cx('[&_svg]:size-tab-icon-m', active && 'text-accent')}>
                  {tab.icon}
                </span>
                {tab.label}
                {tab.to === '/activity' && !!activity && (
                  <span
                    className="absolute left-[calc(50%+4px)] top-1 flex h-4 min-w-4.5 items-center justify-center rounded-full bg-accent px-1.25 text-unread-m font-bold text-on-accent"
                    role="img"
                    aria-label={`${activity} unanswered questions`}
                  >
                    {activity}
                  </span>
                )}
              </Link>
            );
          })}
          <button
            type="button"
            className={cx(tabClass, inMore ? 'font-semibold text-ink' : 'text-muted')}
            aria-expanded={more}
            aria-haspopup="dialog"
            onClick={() => setMore(true)}
          >
            <span className={cx('[&_svg]:size-tab-icon-m', inMore && 'text-accent')}>
              <MoreIcon />
            </span>
            More
          </button>
        </div>
      </nav>
      {more && <MoreSheet onClose={() => setMore(false)} />}
    </>
  );
}

function MoreSheet({ onClose }: { onClose: () => void }) {
  const links = useLinkSettings();
  const sources = useConnections();
  const unhappy = sources.isError
    ? []
    : (sources.data?.connections ?? [])
        .filter(isShownSource)
        .filter((c) => sourceHealth(c).state === 'attention');
  const one = unhappy.length === 1 ? unhappy[0] : undefined;
  const workflows = useSession().data?.workflows;
  const tiles = [
    { label: 'Reports', to: '/reports', icon: <ReportsIcon /> },
    { label: 'Outcomes', to: '/outcomes', icon: <ReportsIcon /> },
    ...(workflows ? [{ label: 'Automations', to: '/automations', icon: <RoutingIcon /> }] : []),
    { label: 'Outbox', to: '/outbox', icon: <DestinationsIcon /> },
    { label: 'Network', to: '/network', icon: <NetworkIcon /> },
    { label: 'Segments', to: '/segments', icon: <SegmentsIcon /> },
    { label: 'Tags', to: '/tags', icon: <TagIcon /> },
    ...(links.enabled ? [{ label: 'Links', to: '/links', icon: <LinksIcon /> }] : []),
    {
      label: 'Routing',
      to: '/settings',
      search: { section: 'routing' as const },
      icon: <RoutingIcon />,
    },
    { label: 'Sources', to: '/sources', icon: <SourcesIcon /> },
    {
      label: 'Destinations',
      to: '/destinations',
      icon: <DestinationsIcon />,
    },
    { label: 'History', to: '/history', icon: <HistoryIcon /> },
  ];
  return (
    <Overlay title="More" onClose={onClose} mobile="sheet" hideMobileHeading>
      {unhappy.length > 0 && (
        <div className="flex items-center gap-2.5 rounded-sheet bg-accent-wash p-3 text-base">
          <span className="size-1.5 shrink-0 rounded-full bg-danger" aria-hidden="true" />
          <span className="min-w-0 grow">
            {one ? `${one.name} needs attention` : `${unhappy.length} sources need attention`}
          </span>
          {one ? (
            <Link
              to="/sources/$id"
              params={{ id: one.id }}
              className="text-accent-text"
              onClick={onClose}
            >
              Fix
            </Link>
          ) : (
            <Link to="/sources" className="text-accent-text" onClick={onClose}>
              Fix
            </Link>
          )}
        </div>
      )}
      <div className="grid grid-cols-3 gap-2">
        {tiles.flatMap((tile) => [
          tile.label === 'Segments' ? (
            <h2 key="admin" className="col-span-3 mt-2 text-cell text-muted">
              Admin
            </h2>
          ) : null,
          <Link
            key={tile.label}
            to={tile.to}
            {...(tile.search ? { search: tile.search } : {})}
            onClick={onClose}
            className="flex h-more-tile-m flex-col items-start justify-center gap-2 rounded-more-tile-m bg-panel px-3 text-row font-medium hover:bg-wash"
          >
            <span className="relative text-muted [&_svg]:size-tab-icon-m">
              {tile.icon}
              {tile.label === 'Sources' && unhappy.length > 0 && (
                <span
                  className="absolute -right-1 top-0 size-1.5 rounded-full bg-danger"
                  role="img"
                  aria-label="Needs attention"
                />
              )}
            </span>
            {tile.label}
          </Link>,
        ])}
      </div>
      <div className="flex flex-col">
        {[
          { to: '/import', label: 'Import a file' },
          { to: '/settings', label: 'Settings' },
        ].map((row) => (
          <Link
            key={row.to}
            to={row.to}
            onClick={onClose}
            className="flex h-topbar-m items-center justify-between border-b border-rule text-title last:border-0"
          >
            {row.label}
            <span className="text-muted" aria-hidden="true">
              ›
            </span>
          </Link>
        ))}
      </div>
    </Overlay>
  );
}

// Back can collapse the group while its link still has keyboard focus.
function restoreReportsFocus(group: HTMLDivElement | null) {
  if (!group) return;
  return () => {
    if (!group.contains(document.activeElement)) return;
    const reports = group.previousElementSibling;
    if (reports instanceof HTMLAnchorElement) reports.focus({ preventScroll: true });
  };
}

export function Sidebar({ onSearch }: { onSearch?: () => void }) {
  const reports = useReports();
  const stats = useStats();
  // The community, not everyone: the same number the Members header shows.
  // Two counts of "members" that disagree by the size of the team is a bug
  // somebody has to work out for themselves.
  const members = stats.data?.members.community;
  const digest = useNeedsYou();
  const needs = digest.isError ? undefined : digest.data?.needs_you;
  const { questions, activity } = activityCount(needs);
  const review = stats.isError ? undefined : stats.data?.review.open;
  // Absent rather than disabled while OCMGR_LINKS is off (ADR 0046), as Billing is.

  const links = useLinkSettings();
  // Review & merge and Network are views of Members, so they sit under it and
  // only while you are somewhere in Members: the top level stays one row per
  // thing you look at. Outcomes sits under Reports the same way.
  const path = useRouterState({ select: (s) => s.location.pathname });
  const home = path === '/' || path === '/attention';
  const work = useAttention(home).data;
  const open = work ? work.issues + work.requests : 0;
  const workflows = useSession().data?.workflows;
  const inMembers = sectionActive(path, '/members', MEMBERS_SECTION);
  const inReports = sectionActive(path, '/reports', REPORTS_SECTION);

  return (
    <div className="flex w-full shrink-0 flex-col md:w-sidebar gap-1.5 bg-chrome px-3 py-3.5">
      <WorkspaceSwitcher />

      <button
        type="button"
        onClick={onSearch}
        title="Search (⌘K)"
        aria-keyshortcuts="Meta+K"
        className="pressable flex items-center gap-2.5 rounded-control border border-rule bg-raised px-2.5 py-2 text-left"
      >
        <span className="text-muted">
          <SearchIcon />
        </span>
        <span className="grow text-base text-muted">Search</span>
      </button>

      <nav className="flex flex-col gap-0.5 pt-2.5" aria-label="Sections">
        <NavItem to="/" icon={<HomeIcon />} label="Home" exact />
        {home && open > 0 && (
          <NavItem
            to="/attention"
            label="Needs attention"
            sub
            count={open}
            countLabel="open issues and requests"
          />
        )}
        <NavItem
          to="/members"
          icon={<MembersIcon />}
          label="Members"
          count={members}
          match={['/members', '/import']}
        />
        {inMembers && (
          <div className="flex flex-col gap-0.5" data-testid="members-subnav">
            <NavItem
              to="/review"
              label="Review & merge"
              count={review}
              countLabel="pairs to review"
              match={['/review', '/merges']}
              sub
            />
            <NavItem to="/network" label="Network" sub />
          </div>
        )}
        <NavItem
          to="/organisations"
          icon={<OrgsIcon />}
          label="Organizations"
          count={stats.data?.organisations}
        />
        <NavItem
          to="/activity"
          icon={<ActivityIcon />}
          label="Activity"
          count={activity || undefined}
          {...(questions && {
            countLabel: `unanswered ${activity === 1 ? 'question' : 'questions'} in the last ${questions.window_days} days`,
            tooltip: `Unanswered questions from the last ${questions.window_days} days that are past your reply window. Handled questions are excluded.`,
          })}
        />

        <NavItem
          to="/reports"
          icon={<ReportsIcon />}
          label="Reports"
          count={reports.data?.reports.length}
        />
        {inReports && (
          <div ref={restoreReportsFocus} className="flex flex-col gap-0.5">
            <NavItem to="/outcomes" label="Outcomes" sub />
          </div>
        )}
        {workflows && <NavItem to="/automations" label="Automations" icon={<RoutingIcon />} />}
        <NavItem to="/outbox" icon={<DestinationsIcon />} label="Outbox" />
        <h2 className="mx-3 mt-4 mb-1 text-fine font-medium text-muted">Admin</h2>
        <NavItem to="/segments" icon={<SegmentsIcon />} label="Segments" />
        <NavItem to="/tags" icon={<TagIcon />} label="Tags" />
        {links.enabled && <NavItem to="/links" icon={<LinksIcon />} label="Links" />}
      </nav>

      <div className="grow" />
      <span className="mx-2.5 my-1 h-px shrink-0 bg-rule" aria-hidden="true" />
      <SourcesHealth />
      <DestinationsHealth />
      <NavItem to="/settings" icon={<SettingsIcon />} label="Settings" muted />
    </div>
  );
}

const ROLE_LABEL = { owner: 'Owner', member: 'Member', viewer: 'Viewer' } as const;

/**
 * The workspace this session is looking at, and the ones it could look at
 * instead. Only workspaces: who is signed in, Account and Sign out live on the
 * avatar at the top right (`AccountMenu`).
 *
 * Switching writes the session's active organisation and empties the cache —
 * every query in it was about the workspace that is no longer active, and a
 * stale render under a new name is one community's members shown under
 * another community's heading.
 *
 * Owners can create another workspace even when there is only one to list.
 */
function WorkspaceSwitcher({ compact = false }: { compact?: boolean }) {
  const settings = useWorkspaceSettings();
  const stats = useStats();
  const [creating, setCreating] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const session = useSession();
  const switching = useSwitchWorkspace();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const position = usePopover(open, trigger, menu, close, 'left', 'below', {
    matchAnchorWidth: true,
    anchorParent: true,
    viewport: 'phone',
  });

  const current = activeWorkspace(session.data);
  const all = session.data?.workspaces ?? [];
  const owner = current?.role === 'owner';
  const limit = settings.data?.workspaceLimit;
  const atCap = !!limit && limit.used >= limit.max;
  const newRow = (
    <button
      type="button"
      role="menuitem"
      // At the cap the row says why, so it stays in reach. Otherwise it only waits.
      disabled={!atCap && (switching.isPending || !settings.data)}
      aria-disabled={atCap || undefined}
      onClick={() => {
        if (atCap) return;
        setOpen(false);
        setCreating(true);
      }}
      className={cx(
        'flex h-thead w-full items-center gap-2.5 rounded-control px-2 text-left text-base',
        atCap ? 'text-muted' : 'text-ink hover:bg-wash',
      )}
    >
      <span
        className={cx(
          'flex size-5 shrink-0 items-center justify-center rounded-chip ring-1 ring-inset text-muted',
          atCap ? 'ring-rule' : 'ring-faint',
        )}
        aria-hidden="true"
      >
        <svg
          aria-hidden="true"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        >
          <path d="M6 2.5v7M2.5 6h7" />
        </svg>
      </span>
      <span className="grow truncate">New workspace</span>
      <span className="w-14 shrink-0 text-right text-fine text-muted">
        {limit ? `${limit.used} of ${limit.max}` : ''}
      </span>
      <span className="w-4 shrink-0" />
    </button>
  );
  const name = (
    <>
      <span
        className={cx(
          'inline-block shrink-0 bg-clay',
          compact ? 'size-workspace-m rounded-control' : 'size-[22px] rounded-chip',
        )}
        aria-hidden="true"
      />
      <span
        className={cx('grow truncate font-semibold text-ink', compact ? 'text-title' : 'text-nav')}
      >
        {current?.name ?? 'Workspace'}
      </span>
    </>
  );

  if (all.length <= 1 && !owner)
    return (
      <div className={cx('flex min-w-0 items-center gap-2.5 py-2', !compact && 'w-full px-2.5')}>
        {name}
      </div>
    );

  return (
    <div className="relative min-w-0">
      <button
        ref={trigger}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cx(
          'pressable flex w-full items-center gap-2.5 rounded-control py-2 text-left hover:bg-wash',
          !compact && 'px-2.5',
          open && 'bg-wash',
        )}
      >
        {name}
        <span className="text-muted">
          <ChevronUpDown />
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            style={position}
            className="popover-enter floating fixed z-40 max-md:overflow-y-auto flex min-w-[264px] flex-col rounded-panel bg-panel p-1.5"
            role="menu"
            tabIndex={-1}
            onKeyDown={(e) => moveInMenu(e, menu.current)}
          >
            {all.map((w) => (
              <button
                key={w.id}
                type="button"
                role="menuitemradio"
                aria-checked={w.id === current?.id}
                disabled={switching.isPending}
                onClick={() => {
                  setOpen(false);
                  if (w.id !== current?.id) switching.mutate(w.id);
                }}
                className="flex h-thead items-center gap-2.5 rounded-control px-2 text-left text-base text-ink hover:bg-wash"
              >
                <span
                  className="inline-block size-5 shrink-0 rounded-chip bg-clay"
                  aria-hidden="true"
                />
                <span
                  className={cx('grow truncate', w.id === current?.id && 'font-semibold')}
                  title={w.name}
                >
                  {w.name}
                </span>
                <span className="w-14 shrink-0 text-right text-fine text-muted">
                  {ROLE_LABEL[w.role] ?? w.role}
                </span>
                <span className="flex w-4 shrink-0 justify-center text-accent-text">
                  {w.id === current?.id && <TickIcon />}
                </span>
              </button>
            ))}
            {owner && (
              <>
                <div className="px-0.5 py-1.5">
                  <hr className="border-0 h-px bg-rule" />
                </div>
                {atCap && limit ? (
                  <Tooltip
                    placement="right"
                    mark="none"
                    content={
                      <div className="flex w-[216px] flex-col gap-1">
                        <span className="font-medium">
                          {stats.data?.billing.mode === 'polar'
                            ? `Your plan includes ${limit.max} workspaces`
                            : `This instance allows ${limit.max} workspaces`}
                        </span>
                        <span>
                          {stats.data?.billing.mode === 'polar'
                            ? 'Ask OCMGR support for more.'
                            : 'Raise OCMGR_MAX_WORKSPACES to add more.'}
                        </span>
                      </div>
                    }
                  >
                    {newRow}
                  </Tooltip>
                ) : (
                  newRow
                )}
              </>
            )}
          </div>,
          document.body,
        )}
      {/* Portalled: on phones the switcher sits in the sticky top bar, whose
          stacking context would otherwise keep this dialog under the tabs. */}
      {creating &&
        createPortal(
          <NewWorkspace
            onClose={() => {
              setCreating(false);
              trigger.current?.focus();
            }}
          />,
          document.body,
        )}
    </div>
  );
}

const rowBase = 'flex h-[30px] items-center gap-2.5 rounded-control';

function NavRow({
  to,
  active,
  current,
  icon,
  label,
  count,
  countLabel,
  muted = false,
  sub = false,
  tooltip,
}: {
  to: string;
  active: boolean;
  /** `page` when this row's own destination is where you are; see `NavItem`. */
  current?: 'page' | 'true' | undefined;
  icon?: ReactNode;
  label: ReactNode;
  count?: number | string | undefined;
  countLabel?: string;
  muted?: boolean;
  /** A sub-link under its section: no icon, its label lined up with the section's. */
  sub?: boolean;
  tooltip?: string;
}) {
  const className = cx(
    rowBase,
    sub ? 'pr-2.5 pl-[35px]' : 'px-2.5',
    active ? 'raised bg-raised' : 'hover:bg-wash',
  );
  const inner = (
    <>
      {icon !== undefined && (
        <span
          className={cx(
            'flex w-[15px] shrink-0 justify-center',
            active ? 'text-accent' : 'text-muted',
          )}
        >
          {icon}
        </span>
      )}
      <span
        className={cx(
          'grow truncate text-nav',
          active ? 'font-semibold text-ink' : muted ? 'text-muted' : 'text-ink',
        )}
      >
        {label}
      </span>
      {count !== undefined && (
        <span
          aria-hidden={(typeof count === 'string' && !countLabel) || undefined}
          className={cx(
            'min-w-[44px] shrink-0 text-right font-mono text-cap',
            active ? 'text-ink' : 'text-muted',
          )}
        >
          {typeof count === 'number' ? grouped(count) : count}
          {countLabel && <span className="sr-only"> {countLabel}</span>}
        </span>
      )}
    </>
  );
  const row = (
    <Link
      to={to}
      className={className}
      aria-current={current}
      aria-label={
        countLabel && count !== undefined
          ? `${label} ${typeof count === 'number' ? grouped(count) : count} ${countLabel}`
          : undefined
      }
    >
      {inner}
    </Link>
  );
  return tooltip ? (
    <Tooltip content={tooltip} mark="none">
      {row}
    </Tooltip>
  ) : (
    row
  );
}

function NavItem({
  to,
  icon,
  label,
  count,
  countLabel,
  match,
  exact = false,
  tooltip,
  muted = false,
  sub = false,
}: {
  to: string;
  icon?: ReactNode;
  label: string;
  count?: number | string | undefined;
  countLabel?: string;
  /** Every path this section owns, when it owns more than its own route. */
  match?: string | string[];
  exact?: boolean;
  tooltip?: string;
  muted?: boolean;
  sub?: boolean;
}) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const active = sectionActive(path, to, match, exact);
  const current = active ? 'page' : undefined;
  return (
    <NavRow
      to={to}
      active={active}
      current={current}
      icon={icon}
      label={label}
      count={count}
      {...(countLabel ? { countLabel } : {})}
      {...(tooltip && count !== undefined ? { tooltip } : {})}
      muted={muted}
      sub={sub}
    />
  );
}

function DestinationsHealth() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const active = path === '/destinations' || path.startsWith('/destinations/');
  // Only refresh delivery data in the integration screens. Never contact
  // the external delivery service just to render unrelated pages.
  const enabled = active || path === '/sources' || path.startsWith('/sources/');
  const events = useDestinations(enabled);
  const sinks = useSinks(true, enabled);
  const known = events.isSuccess && sinks.isSuccess;
  const liveEvents =
    events.data?.destinations.filter((d) => !d.archivedAt && d.disabledAt === null) ?? [];
  const liveSinks = sinks.data?.sinks.filter((s) => !s.archivedAt && s.enabled) ?? [];
  const count = liveEvents.length + liveSinks.length;
  const failing =
    liveEvents.some((d) => d.recentFailures || d.lastAttemptStatus === 'failed') ||
    liveSinks.some((s) => s.deliveryStats?.counts.failed);
  return (
    <NavRow
      to="/destinations"
      active={active}
      current={active ? 'page' : undefined}
      label="Destinations"
      muted
      count={known && count ? (failing ? 'Check' : count + ' active') : undefined}
      // The count is hidden from assistive technology, as Sources' is, so
      // the tooltip carries the state in words rather than only in colour.
      // Always set: adding the tooltip later would remount the link.
      tooltip={
        events.isError || sinks.isError
          ? "Couldn't check destinations."
          : !known
            ? 'Where your community data goes.'
            : !count
              ? 'No destinations switched on.'
              : failing
                ? 'A destination has failed deliveries.'
                : `${count} ${count === 1 ? 'destination' : 'destinations'} active.`
      }
      icon={
        <span
          aria-hidden="true"
          className={cx(
            'inline-block size-1.5 shrink-0 rounded-full',
            !known || !count ? 'bg-faint' : failing ? 'bg-danger' : 'bg-healthy',
          )}
        />
      }
    />
  );
}

function SourcesHealth() {
  const { data, isPending, isError } = useConnections();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const active = path === '/sources' || path.startsWith('/sources/');
  // The rows the Sources page shows, and no others: a provenance row is not a
  // source, so it cannot be the reason this dot is red.
  const connections = (data?.connections ?? []).filter(isShownSource);
  const unhappy = connections.filter((c) => sourceHealth(c).state === 'attention');
  const healthy =
    connections.length > 0 &&
    connections.every(
      (c) => isCompletedCsv(c) || ['healthy', 'ingesting'].includes(sourceHealth(c).state),
    );

  return (
    <NavRow
      to="/sources"
      active={active}
      current={active ? 'page' : undefined}
      label="Sources"
      count={
        isError || isPending || !connections.length
          ? undefined
          : unhappy.length
            ? 'Check'
            : healthy
              ? connections.length + ' healthy'
              : undefined
      }
      muted
      tooltip={
        isPending || isError
          ? "Couldn't check sources."
          : unhappy.length > 0
            ? `${unhappy.length} ${unhappy.length === 1 ? 'source needs' : 'sources need'} attention.`
            : healthy
              ? `All ${connections.length} sources healthy.`
              : connections.length === 0
                ? 'No sources connected.'
                : 'Sources paused, waiting or without recent data.'
      }
      icon={
        <span
          className={cx(
            'inline-block size-1.5 shrink-0 rounded-full',
            isPending || isError
              ? 'bg-faint'
              : unhappy.length > 0
                ? 'bg-danger'
                : healthy
                  ? 'bg-healthy'
                  : 'bg-faint',
          )}
          aria-hidden="true"
        />
      }
    />
  );
}

/**
 * The 56px band above every page: where you are, one line of what is true
 * there, and at most three things to do about it.
 *
 * A list page's title is the page title: 22px semibold, the largest type in
 * the chrome (DESIGN.md rule 2), with the summary beside it in muted 14px.
 * A detail page names its room with a small breadcrumb instead and lets its
 * own hero carry the name at 24px, so the two never compete.
 *
 * On phones it is also the 48px top bar: the workspace switcher, search and
 * avatar on a list page; a pink back link and the page's `phoneActions` on a
 * detail page. Every `phone*` prop changes the phone only.
 */
export function PageHeader({
  title,
  parent,
  summary,
  actions,
  phoneActions = actions,
  phoneParent,
  phoneBack,
  phoneBarTitle,
  phoneTitle = title,
  phoneSummary,
  inlinePhoneActions = false,
}: {
  title: string;
  /**
   * The list this page belongs to, for a detail page: drawn as one breadcrumb
   * ("Segments / Champions"), parent muted and linked, the page's own name in
   * ink.
   */
  parent?: { label: string; to: string; search?: Record<string, string> };
  summary?: ReactNode;
  actions?: ReactNode;
  /**
   * The actions on phones. On a detail page they sit in the top bar beside
   * the back link: usually its one `⋯` menu, with the primary actions moved
   * into the hero. On a list page they sit under the title (or beside it,
   * with `inlinePhoneActions`); `null` drops that row. Defaults to `actions`.
   */
  phoneActions?: ReactNode;
  /**
   * A back link on phones for a page that has no breadcrumb on desktop (a
   * settings section, Account, Review). Like `parent`, it puts the page in
   * detail mode on phones: no title block, the hero carries the name.
   */
  phoneParent?: { label: string; to: string; search?: Record<string, string> };
  /** Replaces the top bar's left side on phones, such as an editor's Cancel. */
  phoneBack?: ReactNode;
  /** A title centred in the top bar on phones ("Review & merge"). */
  phoneBarTitle?: ReactNode;
  /** The list page title on phones, when it differs from desktop's. */
  phoneTitle?: string;
  /** The summary on phones; `null` drops it. Defaults to `summary`. */
  phoneSummary?: ReactNode;
  /** Put a list page's phone actions to the right of its title, not under it. */
  inlinePhoneActions?: boolean;
}) {
  const viewer = activeWorkspace(useSession().data)?.role === 'viewer';
  const shell = useContext(MobileShellContext);
  const phone = shell?.phone ?? false;
  const back = phoneParent ?? parent;
  const detail = back !== undefined || phoneBack !== undefined;
  const shownSummary = phone && phoneSummary !== undefined ? phoneSummary : summary;
  return (
    <>
      {phone && (
        <div className="sticky top-0 z-20 flex h-topbar-m shrink-0 items-center justify-between gap-3 bg-ground pl-4 pr-3 md:hidden">
          {phoneBack ??
            (back ? (
              <Link
                to={back.to}
                {...(back.search ? { search: back.search } : {})}
                className="flex min-w-0 items-center gap-1 text-title text-accent-text"
              >
                <span aria-hidden="true">‹</span>
                <span className="truncate">{back.label}</span>
              </Link>
            ) : (
              <WorkspaceSwitcher compact />
            ))}
          {phoneBarTitle !== undefined && (
            <span className="pointer-events-none absolute inset-x-24 truncate text-center text-title font-semibold text-ink">
              {phoneBarTitle}
            </span>
          )}
          <div className={cx('flex shrink-0 items-center', detail ? 'gap-2' : 'gap-0')}>
            {detail ? (
              phoneActions
            ) : (
              <button
                type="button"
                aria-label="Search"
                onClick={shell?.openSearch}
                className="flex size-row-compact items-center justify-center text-muted [&_svg]:size-5"
              >
                <SearchIcon />
              </button>
            )}
            {!detail && <AccountMenu compact />}
          </div>
        </div>
      )}
      <header
        className={cx(
          'shrink-0 gap-4 border-rule px-4 md:flex md:items-center md:justify-between md:border-b md:px-6',
          parent
            ? 'hidden md:h-[52px]'
            : cx(
                'py-3 md:min-h-[68px] md:flex-row',
                detail ? 'hidden' : 'flex',
                inlinePhoneActions ? 'items-start justify-between' : 'flex-col',
              ),
        )}
      >
        <div
          className={cx(
            'flex min-w-0 md:items-center',
            parent ? 'items-center gap-2' : 'flex-col gap-1 md:flex-row md:gap-3',
          )}
        >
          {parent !== undefined && (
            <>
              <Link
                to={parent.to}
                {...(parent.search ? { search: parent.search } : {})}
                className="shrink-0 text-base text-muted hover:text-ink"
              >
                {parent.label}
              </Link>
              <span aria-hidden="true" className="text-base text-faint">
                /
              </span>
            </>
          )}
          <h1
            className={cx(
              'text-ink',
              parent
                ? 'truncate text-base font-medium'
                : 'shrink-0 text-title-m font-semibold md:text-head md:tracking-[-0.015em]',
            )}
          >
            {phone && !parent ? phoneTitle : title}
          </h1>
          {shownSummary !== undefined && shownSummary !== null && (
            <p className="text-base text-muted md:truncate md:text-row" data-testid="page-summary">
              {shownSummary}
            </p>
          )}
        </div>
        <div
          className={cx(
            'flex shrink-0 flex-wrap items-center gap-2 md:w-auto md:flex-nowrap',
            inlinePhoneActions ? 'w-auto' : 'w-full',
            phone && phoneActions === null && !viewer && 'max-md:hidden',
          )}
        >
          {viewer && <span className="text-fine text-muted">View only</span>}
          {phone ? !detail && phoneActions : actions}
          {!phone && <AccountMenu />}
        </div>
      </header>
    </>
  );
}

/**
 * A detail page's body as one scroll: the hero, the tabs and the list under
 * them move together, so a tall hero cannot pin the list into the bottom third
 * of the screen. Lists drawn to scroll on their own (`grow overflow-y-auto`)
 * grow to their content inside it (theme.css, `.page-scroll`).
 */
export function ScrollPage({ children }: { children: ReactNode }) {
  return (
    <div className="page-scroll flex min-h-0 grow flex-col overflow-y-auto overscroll-contain">
      {children}
    </div>
  );
}

/** Underline tabs under a detail page's hero; they stay put while it scrolls. */
export const DETAIL_TABS =
  'sticky top-0 z-10 flex h-[42px] shrink-0 items-center gap-5 border-b border-rule bg-ground px-6';

/** The body of a page that is not the two-pane queue: scrolls, breathes. */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('flex grow flex-col gap-5 overflow-y-auto px-4 py-6 md:px-6', className)}>
      {children}
    </div>
  );
}

/**
 * The avatar at the top right, and what it opens: who is signed in, Account
 * and Sign out. The photo is the person's upload, their GitHub or Slack photo,
 * or their Gravatar, served from this origin; their initial otherwise.
 */
function AccountMenu({ compact = false }: { compact?: boolean }) {
  const session = useSession();
  const signingOut = useSignOut();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const position = usePopover(open, trigger, menu, close, 'right', 'below', {
    gap: 8,
    anchorParent: true,
    viewport: 'phone',
  });
  const user = session.data?.user;
  if (user === undefined)
    return (
      <UserAvatar
        user={undefined}
        size={28}
        className={cx('opacity-60', compact && 'size-account-m')}
      />
    );
  const item =
    'flex h-8 items-center gap-2.5 rounded-control px-2 text-left text-base hover:bg-wash';
  return (
    <div className="relative">
      <button
        ref={trigger}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Your account"
        title={user.email}
        className={cx(
          'pressable flex rounded-full',
          compact && 'size-row-compact items-center justify-center',
          open && 'ring-2 ring-rule ring-offset-2 ring-offset-ground',
        )}
      >
        <UserAvatar user={user} size={28} className={compact ? 'size-account-m' : ''} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            style={position}
            className="popover-enter floating fixed z-40 max-md:overflow-y-auto flex w-[264px] flex-col rounded-panel bg-panel"
            role="menu"
          >
            <div className="flex items-center gap-3 px-3.5 pt-3 pb-3">
              <UserAvatar user={user} size={40} />
              <div className="flex min-w-0 flex-col gap-0.5">
                {user.name !== '' && (
                  <p className="truncate text-row font-semibold text-ink">{user.name}</p>
                )}
                <p className="truncate text-fine text-muted" title={user.email}>
                  {user.email}
                </p>
              </div>
            </div>
            <span className="h-px bg-rule" />
            <div className="flex flex-col p-1.5">
              <Link to="/account" role="menuitem" onClick={close} className={cx(item, 'text-ink')}>
                <PersonIcon />
                Account
              </Link>
              <button
                type="button"
                role="menuitem"
                disabled={signingOut.isPending}
                onClick={() => signingOut.mutate()}
                className={cx(item, 'text-muted hover:text-ink')}
              >
                <SignOutIcon />
                Sign out
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
