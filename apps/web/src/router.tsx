/**
 * The route tree, written out rather than generated from the filesystem.
 *
 * This keeps search-parameter validators next to the screens that read them.
 * Saved views are search parameters, so a link with a shape the screen cannot
 * read should fail at the router rather than three components deep.
 */

import type { ShownTone } from '@ocmgr/core/tone-confidence';
import { useQueryClient } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  notFound,
  Outlet,
  parseSearchWith,
  redirect,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import { type ComponentType, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { browserSessionChanged } from './api/browser-session.js';
import { activeWorkspace, useSession } from './api/session.js';
import { importRouteChunk } from './lib/chunk-reload.js';
import { routingDraftSearch, uuidParam } from './lib/routing-draft.js';
import { settingsSection } from './lib/settings.js';
import { localDate } from './lib/since.js';
import { SOURCE_TABS } from './lib/source-tabs.js';
import { AuthErrorPage, authErrorCode } from './screens/AuthErrorPage.js';
import { Home } from './screens/Home.js';
import { HostingBanner } from './screens/Hosting.js';
import { AcceptInvitation, NoWorkspace, SignIn } from './screens/SignIn.js';
import { RequiredTwoFactor, TwoFactorChallenge } from './screens/TwoFactor.js';
import { WorkspacePicker } from './screens/WorkspacePicker.js';
import { Boundary, NoSuchScreen, ScreenFailure } from './ui/Boundary.js';
import { useThemeSwitchGuard } from './ui/motion.js';
import { Search } from './ui/Search.js';
import { MobileBars, MobileShellProvider, Sidebar } from './ui/Shell.js';
import { ToastHost } from './ui/Toast.js';

/**
 * The gate, above every route.
 *
 * It is a wrapper rather than a `/signin` route because a person who followed a
 * link to `/members/8f3a…` should land on that member once they are signed in,
 * and a redirect to a sign-in *route* loses the address they asked for. The
 * whole app is behind one question, asked once, cached.
 *
 * The three answers are three screens, and the middle one is the one that gets
 * forgotten: signed in, and a member of no workspace. It is a real state on a
 * fresh install, the person did nothing wrong, and showing them an empty
 * members list would be a confident lie about somebody's community.
 */
function Frame() {
  const session = useSession();
  const client = useQueryClient();
  useThemeSwitchGuard();
  const [factorSetupStarted, setFactorSetupStarted] = useState(false);
  useEffect(() => {
    if (session.data?.twoFactorRequired) setFactorSetupStarted(true);
  }, [session.data?.twoFactorRequired]);
  const [searching, setSearching] = useState(false);
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const locationKey = useRouterState({ select: (s) => s.location.href });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const main = useRef<HTMLElement>(null);
  // On phones the shell scrolls, so a new page would inherit the previous
  // page’s offset. Keep the position for filter changes on the same path.
  useEffect(() => {
    if (path && main.current) main.current.scrollTop = 0;
  }, [path]);

  // ⌘K from anywhere, including from inside the queue's own key handler — which
  // ignores modified keys for exactly this reason. `preventDefault` stops
  // Safari taking the chord for its own find bar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearching(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /*
   * Nothing at all while the first answer is in flight. A sign-in form that
   * flashes for 80ms and vanishes is worse than a blank screen for 80ms, and
   * this is the only request the app makes before it can draw anything.
   */
  if (browserSessionChanged(client))
    return <div role="status">Your session changed. Reloading…</div>;
  if (session.isPending) return <div className="min-h-screen bg-ground" />;
  if (session.isError && !session.data)
    return <ScreenFailure reset={() => void session.refetch()} />;
  /*
   * The one route that renders in every session state, and has to: an
   * invitation link is followed by somebody who is not signed in yet, and once
   * they are they are a member of nothing until they accept — so both of the
   * gates below would send them somewhere that tells them to get invited.
   */
  /*
   * A failed sign-in or agent authorization: Better Auth redirects to
   * `/?error=…`. Signed in or not, say so rather than drawing Home as if
   * nothing had happened.
   */
  const authError = path === '/' ? authErrorCode(searchStr) : null;
  if (authError !== null) return <AuthErrorPage code={authError} search={searchStr} />;
  if (path.startsWith('/invitations/')) {
    return (
      <Boundary resetKey={locationKey}>
        <Outlet />
      </Boundary>
    );
  }
  /*
   * The authorization endpoint sends somebody here when they are not signed in,
   * carrying the signed authorization request in the query string (ADR 0009).
   * Signing in has to put them back where they were, or connecting an agent
   * ends on the members list with nothing having happened — so the sign-in form
   * is told to come back to `/auth/oauth2/authorize` with the request intact,
   * and the endpoint takes it from there. Nothing here reads the parameters:
   * they are signed, and this only has to carry them.
   */
  if (path === '/two-factor') return <TwoFactorChallenge />;
  if (
    session.data?.signedIn &&
    (session.data.twoFactorRequired || factorSetupStarted || path === '/two-factor/setup')
  )
    return <RequiredTwoFactor />;
  if (session.data?.signedIn !== true) {
    const query = globalThis.location?.search ?? '';
    const connecting = path === '/' && /(^|[?&])client_id=/.test(query);
    return connecting ? (
      <SignIn
        note="Sign in to allow an agent to reach your community. You will be shown what it is asking for before anything is connected."
        next={`/auth/oauth2/authorize${query}`}
      />
    ) : (
      <SignIn />
    );
  }
  if (activeWorkspace(session.data) === undefined) {
    return session.data.workspaces?.length ? (
      <WorkspacePicker workspaces={session.data.workspaces} />
    ) : (
      <NoWorkspace email={session.data.user?.email ?? 'this account'} />
    );
  }

  return (
    <ToastHost>
      <MobileShellProvider openSearch={() => setSearching(true)}>
        {/*
         * The shell uses one product accent across all screens so sidebar
         * selection keeps the same colour. Per-screen palette classes would
         * redefine `--color-accent` for the whole shell.
         */}
        {/* Chrome on grey, content on a sheet (DESIGN.md rule 1): the sidebar
          sits on --color-chrome and the screen is a raised sheet beside it. */}
        <div className="fixed inset-0 flex w-full flex-col overflow-hidden bg-chrome md:flex-row">
          <div id="workspace-navigation" className="hidden shrink-0 md:flex">
            <Sidebar onSearch={() => setSearching(true)} />
          </div>
          <main
            ref={main}
            className="mobile-main flex min-h-0 min-w-0 grow flex-col overflow-y-auto md:overflow-hidden bg-ground md:my-2 md:mr-2 md:rounded-sheet md:[box-shadow:var(--shadow-raised)]"
          >
            {/* Above every screen, and only when a payment is owed or the hosted
              subscription has ended. Nothing on a self-hosted instance. */}
            <HostingBanner />
            {/* Reset by the full location: a section that throws must
              not follow you to the next one. */}
            <Boundary resetKey={locationKey}>
              <Outlet />
            </Boundary>
          </main>
          <MobileBars />
        </div>
        <Search
          open={searching}
          onClose={() => setSearching(false)}
          onPick={(pick) => {
            setSearching(false);
            if (pick.kind === 'organisation') {
              void navigate({ to: '/organisations/$key', params: { key: pick.key } });
            } else {
              void navigate({ to: '/members/$id', params: { id: pick.id } });
            }
          }}
        />
      </MobileShellProvider>
    </ToastHost>
  );
}

// Keep the shell, authentication and Home ready at startup. Defer secondary
// screens and share the same stale-deployment reload guard as the entry point.
// Each screen has its own boundary, so a route change drops the previous screen,
// including any revealed profile fields, while the next one downloads. A
// boundary keyed by pathname in the frame remounts the outgoing screen instead.
function screen(load: () => Promise<ComponentType>) {
  const Loaded = lazy(async () => ({ default: await importRouteChunk(load) }));
  return function Screen() {
    return (
      <Suspense
        fallback={
          <div role="status" className="p-6 text-muted">
            Loading…
          </div>
        }
      >
        <Loaded />
      </Suspense>
    );
  };
}

const rootRoute = createRootRoute({ component: Frame, notFoundComponent: NoSuchScreen });

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: Home,
  beforeLoad: ({ location }) => {
    const q = new URLSearchParams(location.searchStr);
    if (q.get('attention') === 'open')
      throw redirect({ to: '/attention', search: Object.fromEntries(q), replace: true });
  },
  validateSearch: (search: Record<string, unknown>): { period?: 'week' | '28d' | 'quarter' } => ({
    period: search.period === '28d' || search.period === 'quarter' ? search.period : 'week',
  }),
});

/** Database UUIDs have one spelling; opaque references and names keep theirs. */
function uuidReference(value: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : value;
}

// URL values can also be JSON arrays. A single-element array stringifies to
// the same spelling as its element, but is never a valid menu selection.
function isChoice(value: unknown, choices: readonly string[]): value is string {
  return typeof value === 'string' && choices.includes(value);
}

const attentionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/attention',
  component: screen(() => import('./screens/Attention.js').then((m) => m.Attention)),
  validateSearch: discarding(
    ['area', 'kind', 'state', 'assignee', 'service', 'preferences'],
    (search: Record<string, unknown>) => ({
      ...uuidParam(search, 'item'),
      ...uuidParam(search, 'connection_id'),
      ...(isChoice(search.area, ['sources', 'automations', 'deliveries', 'access'])
        ? { area: search.area }
        : {}),
      ...(isChoice(search.kind, ['issue', 'request']) ? { kind: search.kind } : {}),
      ...(isChoice(search.state, ['active', 'closed', 'open', 'in_progress', 'needs_input'])
        ? { state: search.state }
        : {}),
      ...(text(search.assignee) ? { assignee: text(search.assignee)?.slice(0, 220) } : {}),
      ...(text(search.service) ? { service: text(search.service)?.slice(0, 256) } : {}),
      ...(search.preferences === true ? { preferences: true } : {}),
    }),
  ),
});
const automationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/automations',
  component: screen(() => import('./screens/Automations.js').then((m) => m.Automations)),
  validateSearch: discarding(
    ['view', 'workflow', 'executor', 'since', 'until', 'origin', 'state'],
    (search: Record<string, unknown>) => ({
      ...uuidParam(search, 'dispatch'),
      ...uuidParam(search, 'run'),
      ...uuidParam(search, 'item'),
      ...(search.view === 'actions' ? { view: 'actions' as const } : {}),
      ...(text(search.workflow)?.trim()
        ? { workflow: text(search.workflow)?.trim().slice(0, 128) }
        : {}),
      ...(text(search.executor)?.trim()
        ? { executor: text(search.executor)?.trim().slice(0, 256) }
        : {}),
      ...dayRange(search),
      ...(isChoice(search.origin, ['datum', 'slack', 'tightknit'])
        ? { origin: search.origin }
        : {}),
      ...(isChoice(search.state, [
        'running',
        'stalled',
        'waiting',
        'failed',
        'completed',
        'skipped',
        'unknown',
        'no_update',
      ])
        ? { state: search.state }
        : {}),
    }),
  ),
});
const outboxSearch = discarding(
  ['destination', 'view', 'event', 'item', 'delivery', 'kind', 'state', 'assignee', 'service'],
  (search: Record<string, unknown>) => ({
    ...(text(search.destination) ? { destination: text(search.destination) } : {}),
    ...(text(search.item) ? { item: text(search.item) } : {}),
    ...(search.kind === 'issue' || search.kind === 'request' ? { kind: String(search.kind) } : {}),
    ...(typeof search.state === 'string' &&
    ['active', 'closed', 'open', 'in_progress', 'needs_input'].includes(search.state)
      ? { state: search.state }
      : {}),
    ...(text(search.assignee) ? { assignee: text(search.assignee)?.slice(0, 220) } : {}),
    ...(text(search.service) ? { service: text(search.service)?.slice(0, 256) } : {}),
    ...(text(search.delivery) ? { delivery: text(search.delivery) } : {}),
    ...(text(search.event) ? { event: text(search.event) } : {}),
    ...(search.view === 'events' ||
    search.view === 'outcomes' ||
    search.view === 'attempts' ||
    (search.view === 'skipped' && text(search.destination)) ||
    search.view === 'attention'
      ? { view: String(search.view) }
      : {}),
  }),
);
const outboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/outbox',
  component: screen(() => import('./screens/Outbox.js').then((m) => m.Outbox)),
  validateSearch: outboxSearch,
  beforeLoad: ({ search }) => {
    if (search.view === 'attention') {
      const { view: _, destination: _d, delivery: _r, event: _e, item, ...rest } = search;
      const q = { ...rest, ...(item ? { item } : {}) };
      throw redirect({ to: '/attention', search: q, replace: true });
    }
    if (search.view === 'attempts') {
      const { view: _, ...q } = search;
      throw redirect({ to: '/outbox', search: q, replace: true });
    }
  },
});

const outcomesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/outcomes',
  component: screen(() => import('./screens/Outcomes.js').then((m) => m.Outcomes)),
  validateSearch: (s: Record<string, unknown>) => ({
    ...uuidParam(s, 'plan'),
    ...uuidParam(s, 'member'),
  }),
});
const hooksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/destinations/webhooks',
  component: screen(() => import('./screens/Webhooks.js').then((m) => m.Webhooks)),
  validateSearch: discarding(['issues'], (s: Record<string, unknown>) =>
    s.issues === true ? { issues: true } : {},
  ),
});
const hookHistoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/outbox/webhooks',
  component: screen(() => import('./screens/Webhooks.js').then((m) => m.WebhookHistory)),
  validateSearch: (s: Record<string, unknown>) => ({ ...uuidParam(s, 'hook') }),
});
const reportsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reports',
  component: screen(() => import('./screens/Reports.js').then((m) => m.Reports)),
  validateSearch: discarding(['open'], (search: Record<string, unknown>): { open?: string } => {
    const open = text(search.open);
    return open !== undefined ? { open: uuidReference(open) } : {};
  }),
});

const STATUSES = ['open', 'skipped', 'accepted', 'rejected', 'linked', 'stale'] as const;

const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/review',
  component: screen(() => import('./review/Review.js').then((m) => m.Review)),
  validateSearch: discarding(['status', 'min', 'item'], (search: Record<string, unknown>) => {
    // A score floor is 0–1, matching `min_score`.
    const min = decimal(search.min);
    const item = text(search.item);
    return {
      ...(typeof search.status === 'string' &&
      (STATUSES as readonly string[]).includes(search.status)
        ? { status: search.status as (typeof STATUSES)[number] }
        : {}),
      ...(min !== undefined && min >= 0 && min <= 1 ? { min } : {}),
      /*
       * One item, selected on arrival. It is how a member's page deep-links the
       * pending account it is showing — "Review" there has to land on *that*
       * pair, not on whatever happens to be top of the queue.
       */
      ...(item !== undefined ? { item: uuidReference(item) } : {}),
    };
  }),
});

/**
 * The Members table's whole state is its search parameters, so a filtered list
 * is a link somebody can send.
 *
 * The default scope is the community without the workspace's own staff. Saved
 * views use the table's filters: `?seen=90` and `?sort=last_seen`.
 */
const MEMBER_SORTS = ['last_seen', 'most_active', 'name', 'first_seen', 'impact'] as const;

const MEMBERS_KEYS = [
  'q',
  'source',
  'connection',
  'organisation',
  'tag',
  'team',
  'seen',
  'active',
  'sort',
  'segment',
  'filter',
] as const;

const membersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/members',
  component: screen(() => import('./screens/Members.js').then((m) => m.Members)),
  validateSearch: discarding(MEMBERS_KEYS, (search: Record<string, unknown>) => {
    const q = filterText(search.q);
    const source = text(search.source);
    const connection = text(search.connection);
    const organisation = text(search.organisation);
    const tag = filterText(search.tag);
    const segment = text(search.segment);
    const filter = filterParam(search.filter);
    // Whole days back from today, capped at a century so `daysAgo` stays within
    // the range of `Date`.
    const seen = decimal(search.seen);
    const active = decimal(search.active);
    return {
      ...(q !== undefined ? { q } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(connection !== undefined ? { connection } : {}),
      ...(organisation !== undefined ? { organisation } : {}),
      ...(tag !== undefined ? { tag } : {}),
      ...(search.team === true ? { team: true as const } : {}),
      ...(search.team === 'only' ? { team: 'only' as const } : {}),
      ...(active !== undefined && Number.isInteger(active) && active >= 1 && active <= 36_500
        ? { active }
        : {}),
      ...(seen !== undefined && Number.isInteger(seen) && seen >= 1 && seen <= 36_500
        ? { seen }
        : {}),
      ...(typeof search.sort === 'string' &&
      (MEMBER_SORTS as readonly string[]).includes(search.sort)
        ? { sort: search.sort as (typeof MEMBER_SORTS)[number] }
        : {}),
      /*
       * A segment (by id) and a filter tree (base64url JSON, `lib/filter-url.ts`)
       * — decision 1 and decision 2 of ADR 0036. Both are handed to the API as
       * they stand; whether the tree means anything is the compiler's to say.
       */
      ...(segment !== undefined ? { segment } : {}),
      ...(filter !== undefined ? { filter } : {}),
    };
  }),
});

const MEMBER_TABS = ['overview', 'activity', 'accounts', 'history'] as const;

const memberRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/members/$id',
  component: screen(() => import('./screens/Member.js').then((m) => m.Member)),
  params: { parse: ({ id }) => ({ id: uuidReference(id) }) },
  validateSearch: discarding(['tab'], (search: Record<string, unknown>) => ({
    // The tab is in the URL so "look at their accounts" is a link, not an
    // instruction to click something after following one.
    ...(typeof search.tab === 'string' && (MEMBER_TABS as readonly string[]).includes(search.tab)
      ? { tab: search.tab as (typeof MEMBER_TABS)[number] }
      : {}),
  })),
});

const ORGANISATION_SORTS = ['members', 'growth', 'activity', 'name', 'impact', 'warming'] as const;

// Named, so its type is settled before `beforeLoad` reads it.
const organisationsSearch = discarding(
  ['filter', 'q', 'min', 'corporate', 'tag', 'team', 'open', 'sort'],
  (search: Record<string, unknown>) => {
    const filter = filterParam(search.filter);
    const q = filterText(search.q);
    const tag = filterText(search.tag);
    const open = text(search.open);
    // A finite whole number of people, as `min_members` requires.
    const min = decimal(search.min);
    return {
      ...(filter !== undefined ? { filter } : {}),
      ...(q !== undefined ? { q } : {}),
      ...(min !== undefined && Number.isSafeInteger(min) && min >= 0 ? { min } : {}),
      ...(typeof search.corporate === 'boolean' ? { corporate: search.corporate } : {}),
      ...(tag !== undefined ? { tag } : {}),
      /*
       * Present only when somebody switched "Not a team member" off: the
       * default — staff out of every count — is spelled by its absence, as it is
       * on Members (ADR 0036, decision 7).
       */
      ...(search.team === true ? { team: true as const } : {}),
      /** Keep legacy drawer links pointing to the organisation's page. */
      ...(open !== undefined ? { open } : {}),
      ...(typeof search.sort === 'string' &&
      (ORGANISATION_SORTS as readonly string[]).includes(search.sort)
        ? { sort: search.sort as (typeof ORGANISATION_SORTS)[number] }
        : {}),
    };
  },
);

const organisationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/organisations',
  component: screen(() => import('./screens/Organisations.js').then((m) => m.Organisations)),
  validateSearch: organisationsSearch,
  beforeLoad: ({ search }) => {
    if (typeof search.open === 'string') {
      throw redirect({
        to: '/organisations/$key',
        params: { key: search.open },
        search: search.team ? { team: true as const } : {},
        replace: true,
      });
    }
  },
});

const ORGANISATION_PAGE_TABS = ['people', 'activity', 'notes', 'about'] as const;

/**
 * One organisation (ADR 0036). The key is the path — `domain:acme.io` is stable
 * across rebuilds — and the tab is a search parameter, so "look at their
 * activity" is a link.
 */
const organisationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/organisations/$key',
  component: screen(() => import('./screens/Organisation.js').then((m) => m.Organisation)),
  validateSearch: discarding(['tab', 'team'], (search: Record<string, unknown>) => ({
    ...(typeof search.tab === 'string' &&
    (ORGANISATION_PAGE_TABS as readonly string[]).includes(search.tab)
      ? { tab: search.tab as (typeof ORGANISATION_PAGE_TABS)[number] }
      : {}),
    // "Everyone", as on the Organizations list: the community is its absence.
    ...(search.team === true || search.team === 'true' ? { team: true as const } : {}),
  })),
});

/**
 * Segments, and the one that is open.
 *
 * `?open=<id>` keeps the detail within this list so the list's state survives
 * returning from it. The literal `new` is the create form: a state of this
 * screen that somebody can link to.
 */
const SEGMENT_TABS = ['filter', 'members', 'activity', 'history', 'notes'] as const;

const segmentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/segments',
  component: screen(() => import('./screens/Segments.js').then((m) => m.Segments)),
  validateSearch: discarding(
    ['open', 'tab', 'filter', 'team'],
    (search: Record<string, unknown>) => {
      const open = text(search.open);
      const filter = filterParam(search.filter);
      return {
        ...(open !== undefined ? { open } : {}),
        ...(typeof search.tab === 'string' &&
        (SEGMENT_TABS as readonly string[]).includes(search.tab)
          ? { tab: search.tab as (typeof SEGMENT_TABS)[number] }
          : {}),
        /*
         * "Save as segment" from Members: the tree that was on screen, as
         * base64url JSON, to seed the create form. Read only when `open=new`.
         */
        ...(filter !== undefined ? { filter } : {}),
        ...(search.team === true || search.team === 'true' ? { team: true as const } : {}),
        ...(search.team === 'only' ? { team: 'only' as const } : {}),
      };
    },
  ),
});

/**
 * Tags, and the form for a new one. `?new` is a state of this screen the way
 * `?open=new` is for segments: a link somebody can be sent, not a second page.
 */
const tagsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tags',
  component: screen(() => import('./screens/Tags.js').then((m) => m.Tags)),
  validateSearch: discarding(['tab', 'new'], (search: Record<string, unknown>) => ({
    ...(search.tab === 'archived' ? { tab: 'archived' as const } : {}),
    ...(search.new === true || search.new === 'true' ? { new: true as const } : {}),
  })),
});

/**
 * Tracked links (ADR 0046). `?new` opens the create dialog, as it does for
 * tags; `?archived` lists archived links beside the live ones.
 */
const linksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/links',
  component: screen(() => import('./screens/Links.js').then((m) => m.Links)),
  validateSearch: discarding(['archived', 'new'], (search: Record<string, unknown>) => ({
    ...(search.archived === true || search.archived === 'true' ? { archived: true as const } : {}),
    ...(search.new === true || search.new === 'true' ? { new: true as const } : {}),
  })),
});

const linkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/links/$id',
  component: screen(() => import('./screens/LinkDetail.js').then((m) => m.LinkDetail)),
  params: { parse: ({ id }) => ({ id: uuidReference(id) }) },
});

/**
 * Presence is a view of Activity: both answer what the community has been
 * doing, from contributions or from visits. `?view=presence` makes it a
 * linkable state of that screen. The legacy address redirects so links in
 * people's notes and `https://ocmgr.com/docs/activity/presence-imports` keep working.
 */
const presenceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/presence',
  beforeLoad: ({ location }) => {
    throw redirect({
      to: '/activity',
      search: { view: 'presence' as const, ...presenceSearch(location.search) },
      replace: true,
    });
  },
});
/**
 * A route's validator that discards what it refuses.
 *
 * TanStack Router lays validated search over the parent's raw query string.
 * Omitting an invalid key would therefore leave the raw value available to the
 * screen. Set every key the route reads to `undefined` unless the validator
 * keeps it, as `uuidParam` does for one key.
 */
function discarding<T extends object>(
  keys: readonly string[],
  validate: (search: Record<string, unknown>) => T,
): (search: Record<string, unknown>) => T {
  return (search) => {
    const kept = validate(search);
    const refused = keys.filter((key) => key in search && !(key in kept));
    return { ...Object.fromEntries(refused.map((key) => [key, undefined])), ...kept } as T;
  };
}

/**
 * `YYYY-MM-DD` naming a day that exists. Shape alone admits invalid dates such
 * as `2026-13-40`, which throws in `toISOString()`, and `2026-02-30`, which
 * `Date` quietly reads as 2 March.
 */
function calendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000'))
    return false;
  // The numeric Date constructor interprets 00–99 as 1900–1999.
  return localDate(new Date(`${value}T00:00:00`)) === value;
}

// Both screens send the midnight *after* the last day as an exclusive
// bound. It must still fit a four-digit year. A reversed pair is unusable.
function dayRange({ since, until }: Record<string, unknown>): { since?: string; until?: string } {
  const range: { since?: string; until?: string } = {};
  if (calendarDay(since)) range.since = since;
  if (calendarDay(until) && until < '9999-12-31') range.until = until;
  return range.since && range.until && range.since > range.until ? {} : range;
}

/**
 * A free-text or id parameter, kept as typed text. `parseSearch` preserves
 * numeric strings; booleans such as `?q=true` still need converting back to
 * text before a screen calls `.trim()`. Arrays and objects are not text-box
 * values, and an empty or blank value says nothing.
 */
function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  return undefined;
}

// In free-text filters, ?q=null names the literal word. Keep null out of
// navigation IDs and leave structured filters to their own parser.
function filterText(value: unknown) {
  return value === null ? 'null' : text(value);
}

// The router parses JSON before validation. Keep an object-shaped filter for
// the screen's own language parser, and let it warn about other supplied values
// (including duplicate parameters) instead of treating them as absent.
function filterParam(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** A finite number: the one the router parsed, or a quoted one. */
function decimal(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
}

const ACTIVITY_KEYS = [
  'tone',
  'member',
  'organisation',
  'segment',
  'actor_tag',
  'tag',
  'team',
  'started',
  'first',
  'exclude_activity_tag',
  'sort',
  'until',
  'source',
  'reply',
  'type',
  'since',
  'title',
  'view',
  'item',
  'days',
  'from',
  'to',
  'connection',
] as const;
const networkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/network',
  component: screen(() => import('./screens/Network.js').then((m) => m.Network)),
});
/** Presence's member, scope, source and range: a preset, or a custom pair of days. */
function presenceSearch(search: Record<string, unknown>) {
  const connection = text(search.connection);
  const days = decimal(search.days);
  return {
    ...uuidParam(search, 'member'),
    ...(search.team === true ? { team: true as const } : {}),
    ...(days === 7 || days === 90 ? { days: days as 7 | 90 } : {}),
    ...(calendarDay(search.from) &&
    calendarDay(search.to) &&
    search.from <= search.to &&
    Date.parse(search.to) - Date.parse(search.from) <= 365 * 86400000
      ? { from: search.from, to: search.to }
      : {}),
    ...(connection !== undefined ? { connection } : {}),
  };
}

const activitySearch = discarding(ACTIVITY_KEYS, (search: Record<string, unknown>) => {
  // Typed text stays text: `?title=404` searches "404" and `?tag=2024` is
  // the tag 2024, though the router read both as numbers.
  const organisation = text(search.organisation);
  const segment = text(search.segment);
  const actorTag = filterText(search.actor_tag);
  const tag = filterText(search.tag);
  const excludedTag = filterText(search.exclude_activity_tag);
  const source = text(search.source);
  const type = filterText(search.type);
  const title = filterText(search.title);
  return {
    ...(isChoice(search.tone, ['positive', 'neutral', 'negative', 'mixed', 'unclear'])
      ? { tone: search.tone as ShownTone }
      : {}),
    // A UUID or nothing, as the routing draft reads it: a malformed id would
    // reach `/v1/activity` and fail, and the draft would drop it.
    ...presenceSearch(search),
    ...(organisation !== undefined ? { organisation } : {}),
    ...(segment !== undefined ? { segment } : {}),
    ...(actorTag !== undefined ? { actor_tag: actorTag } : {}),
    ...(tag !== undefined ? { tag } : {}),
    /*
     * The team tri-state (ADR 0036, decision 4). Absent is the community;
     * `true` is everybody, preserving the meaning of existing links; `only`
     * is the team alone.
     */
    ...(search.team === 'only' ? { team: 'only' as const } : {}),
    ...(typeof search.started === 'boolean' ? { started: search.started } : {}),
    ...(search.first === true ? { first: true as const } : {}),
    ...(excludedTag !== undefined ? { exclude_activity_tag: excludedTag } : {}),
    ...(search.sort === 'oldest' || search.sort === 'newest'
      ? { sort: search.sort as 'oldest' | 'newest' }
      : {}),
    ...dayRange(search),
    ...(source !== undefined ? { source } : {}),
    // Triage: the unanswered questions, a type, a day, and a title's words.
    ...(search.reply === true ? { reply: true as const } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(title !== undefined ? { title } : {}),
    // Contributions is the default and is spelled by its absence: `/activity`
    // is the feed, and only the other view needs saying.
    ...uuidParam(search, 'item'),
    ...(isChoice(search.view, ['presence', 'milestones', 'threads', 'reply', 'first', 'all'])
      ? { view: search.view as 'presence' | 'milestones' | 'threads' | 'reply' | 'first' | 'all' }
      : {}),
  };
});
const activityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/activity',
  component: screen(() => import('./screens/Activity.js').then((m) => m.Activity)),
  validateSearch: activitySearch,
  beforeLoad: ({ search, location }) => {
    if (new URLSearchParams(location.searchStr).get('view') === 'actions')
      throw redirect({
        to: '/automations',
        search: { view: 'actions', ...(search.item ? { item: search.item } : {}) },
        replace: true,
      });
  },
});

const importRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/import',
  component: screen(() => import('./screens/Import.js').then((m) => m.Import)),
});

/** Where `packages/auth`'s invitation email points. */
const invitationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invitations/$id',
  component: function Invitation() {
    return <AcceptInvitation id={invitationRoute.useParams().id} />;
  },
});

// Named, so its type is settled before `beforeLoad` reads it.
const sourcesSearch = discarding(
  ['open', 'connected', 'error'],
  (search: Record<string, unknown>) => {
    const open = text(search.open);
    const connected = text(search.connected);
    const error = text(search.error);
    return {
      ...(open !== undefined ? { open: uuidReference(open) } : {}),
      ...(connected !== undefined ? { connected: uuidReference(connected) } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  },
);

const sourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sources',
  component: screen(() => import('./screens/Sources.js').then((m) => m.Sources)),
  validateSearch: sourcesSearch,
  // Keep legacy `?open=` links pointing to the source's page.
  beforeLoad: ({ search, location }) => {
    if (typeof search.open === 'string') {
      throw redirect({
        to: '/sources/$id',
        params: { id: search.open },
        search: connectionTab(location.search),
        replace: true,
      });
    }
  },
});

const connectionTab = discarding(['tab', 'intake'], (search: Record<string, unknown>) => ({
  ...(search.tab === 'intake' ? uuidParam(search, 'intake') : {}),
  ...(typeof search.tab === 'string' && (SOURCE_TABS as readonly string[]).includes(search.tab)
    ? { tab: search.tab as (typeof SOURCE_TABS)[number] }
    : {}),
}));

/** One source: Overview, its runs (or intake log) and Settings, the tab in the URL. */
const sourceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sources/$id',
  component: screen(() => import('./screens/Source.js').then((m) => m.Source)),
  params: { parse: ({ id }) => ({ id: uuidReference(id) }) },
  validateSearch: connectionTab,
});

const destinationSearch = discarding(
  ['destination', 'agent', 'subscriber', 'grant', 'subscription', 'add', 'through'],
  (search: Record<string, unknown>) => ({
    ...(text(search.destination) ? { destination: text(search.destination) } : {}),
    ...(text(search.agent) ? { agent: text(search.agent) } : {}),
    ...(text(search.subscriber) ? { subscriber: text(search.subscriber) } : {}),
    ...(text(search.grant) ? { grant: text(search.grant) } : {}),
    ...(text(search.subscription) ? { subscription: text(search.subscription) } : {}),
    ...(text(search.add) ? { add: text(search.add) } : {}),
    ...(text(search.through) ? { through: text(search.through) } : {}),
  }),
);
const destinationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/destinations',
  validateSearch: destinationSearch,
  component: screen(() => import('./screens/Destinations.js').then((m) => m.Destinations)),
});

// Keep bookmarks, previously issued OAuth links and connection tabs working.
const legacyDestinationConnection = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/destinations/connections/$id',
  validateSearch: connectionTab,
  beforeLoad: ({ params, search, location }) => {
    throw redirect({
      to: '/destinations/connections/$id',
      params,
      search,
      hash: location.hash,
      replace: true,
    });
  },
});
const legacyDestinationConnect = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/destinations/connect/$kind',
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: '/destinations/connect/$kind',
      params,
      hash: location.hash,
      replace: true,
    });
  },
});

/**
 * A write-only connection (Amplitude, Snowflake, Salesforce…): the same screen
 * as a source's, filed under Destinations because nothing is read from it.
 */
const destinationConnectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/destinations/connections/$id',
  component: screen(() => import('./screens/Source.js').then((m) => m.DestinationConnection)),
  params: { parse: ({ id }) => ({ id: uuidReference(id) }) },
  validateSearch: connectionTab,
});

/** Connect the account a destination writes through, from the sink form. */
const destinationConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/destinations/connect/$kind',
  component: screen(() => import('./screens/SourceConnect.js').then((m) => m.DestinationConnect)),
});

const sourceConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sources/connect',
  component: screen(() => import('./screens/SourceConnect.js').then((m) => m.SourceConnect)),
});
const sourceSetupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sources/connect/$kind',
  component: screen(() => import('./screens/SourceConnect.js').then((m) => m.SourceSetup)),
});

/** What Settings and its routing form read. */
const SETTINGS_KEYS = [
  'billing',
  'routing_view',
  'agent',
  'subscriber',
  'grant',
  'subscription',
  'section',
  'destination',
  'rule',
  'source',
  'type',
  'tone',
  'tag',
  'actor_tag',
  'segment',
  'member',
  'team',
  'uncarried',
  'gateway',
  'gateway_result',
  'privacy_view',
] as const;

const settingsSearch = discarding(SETTINGS_KEYS, (search: Record<string, unknown>) => {
  const agent = text(search.agent);
  const subscriber = text(search.subscriber);
  const grant = text(search.grant);
  const subscription = text(search.subscription);
  const gateway = text(search.gateway);
  // Old bookmarks and checkout returns now land on Usage.
  const requested =
    search.section === 'billing' || search.billing !== undefined ? 'usage' : search.section;
  const section =
    requested === 'destinations'
      ? 'destinations'
      : (settingsSection(requested) ?? (requested !== undefined ? 'general' : undefined));
  return {
    ...(section ? { section } : {}),
    ...(section === 'destinations' ? destinationSearch(search) : {}),
    ...(agent ? { agent } : {}),
    ...(subscriber ? { subscriber } : {}),
    ...(grant ? { grant } : {}),
    ...(subscription ? { subscription } : {}),
    ...(search.routing_view === 'agents' ? { routing_view: 'agents' as const } : {}),
    ...(gateway ? { gateway } : {}),
    ...(search.gateway_result === 'connected' || search.gateway_result === 'denied'
      ? { gateway_result: search.gateway_result }
      : {}),
    ...(search.privacy_view === 'disclosures' ? { privacy_view: 'disclosures' as const } : {}),
    ...(search.rule === 'new' ? { rule: 'new' as const } : {}),
    ...routingDraftSearch(search),
  };
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: screen(() => import('./screens/Settings.js').then((m) => m.Settings)),
  /*
   * `?rule=new` is how "Save as routing rule" arrives from the Activity feed,
   * carrying the filters that were on screen. It is in the URL rather than in
   * component state so the hand-off is a link — the feed does not have to know
   * how the form works, and somebody can send the link to a colleague who has
   * the Slack connection.
   */
  validateSearch: settingsSearch,
  beforeLoad: ({ search, location }) => {
    if (search.section === 'destinations')
      throw redirect({
        to: '/destinations',
        search: destinationSearch(search),
        hash: location.hash,
        replace: true,
      });
  },
});

const historyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/history',
  component: screen(() => import('./screens/History.js').then((m) => m.History)),
});

const settingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/$section',
  beforeLoad: ({ params, location }) => {
    if (params.section === 'destinations')
      throw redirect({
        to: '/destinations',
        search: destinationSearch(location.search),
        hash: location.hash,
        replace: true,
      });
    const section = settingsSection(params.section);
    if (!section) throw notFound();
    throw redirect({
      to: '/settings',
      search: { ...location.search, section },
      hash: location.hash,
      replace: true,
    });
  },
});

const mergesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/merges',
  component: screen(() => import('./screens/Merges.js').then((m) => m.Merges)),
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/account',
  component: screen(() => import('./screens/Account.js').then((m) => m.Account)),
});
const factorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/two-factor',
  component: TwoFactorChallenge,
});
const factorSetupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/two-factor/setup',
  component: RequiredTwoFactor,
});

export const routeTree = rootRoute.addChildren([
  accountRoute,
  factorRoute,
  factorSetupRoute,
  homeRoute,
  reportsRoute,
  outcomesRoute,
  hooksRoute,
  hookHistoryRoute,
  attentionRoute,
  automationsRoute,
  outboxRoute,
  reviewRoute,
  membersRoute,
  memberRoute,
  segmentsRoute,
  tagsRoute,
  organisationsRoute,
  organisationRoute,
  activityRoute,
  linksRoute,
  linkRoute,
  networkRoute,
  presenceRoute,
  importRoute,
  settingsRoute,
  settingsSectionRoute,
  sourcesRoute,
  sourceRoute,
  sourceConnectRoute,
  sourceSetupRoute,
  destinationsRoute,
  legacyDestinationConnection,
  legacyDestinationConnect,
  destinationConnectionRoute,
  destinationConnectRoute,
  invitationRoute,
  historyRoute,
  mergesRoute,
]);

/**
 * The query string as the router reads it: JSON, as TanStack does by default,
 * except numeric values stay as typed text. Otherwise `?tag=1.0` would become
 * the tag `1`, `?q=1e3` the search `1000`, and long digit strings could lose
 * precision before `text()` sees them. Numeric validators (`decimal()`) parse
 * the text themselves. Exported so the test router reads URLs the same way.
 */
export const parseSearch = parseSearchWith((value) => {
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === 'number' ? value : parsed;
});

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  parseSearch,
  defaultErrorComponent: ScreenFailure,
  disableGlobalCatchBoundary: true,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
