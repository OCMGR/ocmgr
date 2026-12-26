/**
 * Settings: who can reach this workspace, what can reach it without a person,
 * and where activity and events are sent.
 *
 * The two credential sections are owner-only and say so rather than hiding —
 * "there is a members list and you are not allowed to see it" is a fact a
 * member can act on, and an empty screen is one they cannot.
 *
 * A minted API key is shown exactly once, in a panel that stays until it is
 * dismissed. It is never re-fetched and never re-rendered from anywhere else:
 * the list beside it holds prefixes, and a field that can redisplay a secret is
 * a field somebody screenshots.
 */
import { Link, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { useStats } from '../../api/queries.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { docsUrl } from '../../lib/docs.js';
import { settingsSections } from '../../lib/settings.js';
import { SearchInput } from '../../ui/Field.js';
import { cx } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { PageHeader } from '../../ui/Shell.js';
import { Billing } from '../Billing.js';
import { Enrichment } from '../Enrichment.js';
import { Usage } from '../Usage.js';
import { AgentsPrivacy } from './agents-privacy.js';
import { ApiKeys } from './api-keys.js';
import { Connectors } from './connectors.js';
import { Matching } from './matching.js';
import { Members } from './members.js';
import { RoutingSettings } from './routing.js';
import { RunLinks } from './run-links.js';
import { Security } from './security.js';
import { Team } from './team.js';
import '../plumbing-mobile.css';

export function Settings() {
  const session = useSession();
  const workspace = activeWorkspace(session.data);
  const isOwner = workspace?.role === 'owner';
  const search = useSearch({ from: '/settings' });
  const [find, setFind] = useState('');
  const chosen = search.section !== undefined || search.rule === 'new';
  const stats = useStats();
  const billing = stats.data?.billing;
  const hasBilling = billing !== undefined && billing.mode !== 'off';
  const section = search.section ?? (search.rule === 'new' ? 'routing' : 'general');

  const label = (item: (typeof settingsSections)[number]) =>
    item.id === 'billing' && !hasBilling ? 'Usage' : item.label;
  // "Members · Settings", which the Members page's own tab can't be mistaken for.
  const open = chosen ? settingsSections.find((item) => item.id === section) : undefined;
  const tabTitle = open ? `${label(open)} · Settings` : 'Settings';
  const matches = (item: (typeof settingsSections)[number]) =>
    `${item.group} ${label(item)}`.toLowerCase().includes(find.trim().toLowerCase());

  return (
    <>
      <PageHeader
        title="Settings"
        tabTitle={tabTitle}
        summary={workspace?.name ?? ''}
        phoneSummary={null}
        {...(chosen ? { phoneParent: { label: 'Settings', to: '/settings', search: {} } } : {})}
        phoneActions={null}
        actions={
          <span className="hidden text-fine text-muted md:inline">
            Workspace {workspace?.role ?? 'unavailable'}
          </span>
        }
      />
      <div className="min-h-0 grow overflow-y-auto">
        <div className="settings-layout" data-phone-section={chosen}>
          <div className="settings-find md:hidden">
            <SearchInput
              label="Find a setting"
              placeholder="Find a setting"
              value={find}
              onChange={(event) => setFind(event.target.value)}
              className="settings-search"
            />
            {!settingsSections.some(matches) && (
              <p role="status" className="mt-4 text-base text-muted">
                No settings match that search.
              </p>
            )}
          </div>
          <nav aria-label="Settings sections" className="settings-nav">
            {[...new Set(settingsSections.map((item) => item.group))].map((group) => (
              <div
                key={group}
                className={cx(
                  'settings-group flex-col gap-2',
                  settingsSections.some((item) => item.group === group && matches(item))
                    ? 'flex'
                    : 'hidden md:flex',
                )}
              >
                <p className="settings-group-heading px-3 text-row font-semibold text-ink">
                  {group}
                </p>
                <div className="settings-group-links flex flex-wrap gap-1 lg:flex-col">
                  {settingsSections
                    .filter((item) => item.group === group)
                    .map((item) => (
                      <Link
                        key={item.id}
                        aria-label={label(item)}
                        to="/settings"
                        search={{ section: item.id }}
                        activeOptions={{ exact: true, includeSearch: true }}
                        aria-current={section === item.id ? 'page' : undefined}
                        className={cx(
                          'settings-nav-link',
                          !matches(item) && 'settings-search-miss',
                          section === item.id && 'settings-nav-active',
                        )}
                      >
                        <span className="min-w-0 grow">{label(item)}</span>
                        {item.id === 'general' && (
                          <span className="max-w-[50%] truncate text-base text-muted md:hidden">
                            {workspace?.name}
                          </span>
                        )}
                        <span aria-hidden="true" className="text-section-m text-muted md:hidden">
                          ›
                        </span>
                      </Link>
                    ))}
                </div>
              </div>
            ))}
            <div className="hidden flex-col gap-1 px-3 lg:flex">
              <p className="text-fine text-muted">Need a hand?</p>
              <a
                href={docsUrl('getting-started/start-guide')}
                className="text-cell text-ink hover:underline"
              >
                Read the setup guide ↗
              </a>
            </div>
          </nav>
          <div key={section} className="settings-content">
            {section === 'general' && <Team isOwner={isOwner} />}
            {section === 'members' && <Members workspaceId={workspace?.id} isOwner={isOwner} />}
            {section === 'access' && (
              <>
                <SettingsHeading
                  title="Access"
                  description="Manage how scripts and agents reach your community."
                />
                <ApiKeys isOwner={isOwner} />
                <Connectors />
                <RunLinks isOwner={isOwner} />
                <div className="flex items-center justify-between gap-4">
                  <p className="text-fine text-muted">Review recorded changes to this workspace.</p>
                  <Link to="/history" className="shrink-0 text-cell font-medium hover:underline">
                    View history →
                  </Link>
                </div>
              </>
            )}
            {section === 'security' && <Security isOwner={isOwner} />}
            {section === 'agents' && (
              <AgentsPrivacy isOwner={isOwner} workspaceId={workspace?.id} />
            )}
            {section === 'matching' && <Matching isOwner={isOwner} />}
            {section === 'enrichment' && <Enrichment isOwner={isOwner} />}
            {section === 'billing' &&
              (billing !== undefined ? (
                hasBilling ? (
                  <Billing />
                ) : (
                  <Usage />
                )
              ) : (
                /*
                 * `workspace_stats` is what says whether this instance bills at
                 * all, so until it answers there is nothing here to draw. An
                 * empty section is the one thing this must not be: somebody who
                 * came looking for their subscription would read it as "there
                 * is no subscription" rather than as "we could not ask".
                 */
                <SettingsHeading
                  title="Billing"
                  description={
                    stats.isPending
                      ? 'Reading subscription…'
                      : stats.isError
                        ? 'Could not read subscription status.'
                        : 'Billing is not enabled on this instance.'
                  }
                />
              ))}

            {section === 'routing' && <RoutingSettings isOwner={isOwner} />}
          </div>
        </div>
      </div>
    </>
  );
}
