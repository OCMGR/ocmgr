/**
 * The first-run pages of Outbox, Automations, Links, Tags and Segments
 * (Paper page "App — Empty states", December 2026). Each says what the
 * section does, shows one real row, and gives three steps and the guides.
 *
 * A screen shows its page only while the section has no visible rows and no
 * search or filter is set; an empty filtered view keeps its one muted line.
 * The primary button is left out for anyone who may not take that action.
 */
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import {
  subscriptionAgent,
  subscriptionConnector,
  useEventSubscriptions,
  useSubscriptionKeyName,
} from '../api/event-subscriptions.js';
import { useConnectors } from '../api/session.js';
import { docsUrl } from '../lib/docs.js';
import { DocsLink, EmptyState, guideButtonClass, stepLinkClass } from '../ui/EmptyState.js';
import { Control, controlClass } from '../ui/primitives.js';
import {
  AutomationsPicture,
  LinksPicture,
  OutboxPicture,
  SegmentsPicture,
  TagsPicture,
} from './empty-pictures.js';
import { agentTrigger } from './settings/agent-rule-row.js';

const primaryLinkClass = controlClass('accent');

export function OutboxEmpty({ owner }: { owner: boolean }) {
  return (
    <EmptyState
      testId="outbox-empty"
      kicker="No recent deliveries"
      title="A receipt for everything Datum sends"
      body="See which apps received each update and what to do if a delivery failed."
      actions={
        <>
          {owner && (
            <Link to="/destinations" search={{ add: 'all' }} className={primaryLinkClass}>
              Connect a destination
            </Link>
          )}
          <DocsLink href={docsUrl('events/outbox')} className={guideButtonClass}>
            Read the Outbox guide
          </DocsLink>
        </>
      }
      picture={<OutboxPicture />}
      steps={[
        {
          title: 'Connect a destination',
          body: 'Pick an app from the catalogue, such as HubSpot, BigQuery or a webhook.',
          link: (
            <Link to="/destinations" search={owner ? { add: 'all' } : {}} className={stepLinkClass}>
              {owner ? 'Browse destinations →' : 'View destinations →'}
            </Link>
          ),
        },
        {
          title: 'Choose what to send',
          body: 'Pick the updates each app gets, such as New member or Joined a segment.',
          link: <DocsLink href={docsUrl('events/catalogue')}>See the event catalogue →</DocsLink>,
        },
        {
          title: 'Send a test',
          body: 'Send one sample update. Its receipt appears here in a few seconds.',
          link: <DocsLink href={docsUrl('events/outbox', 'basics')}>How receipts work →</DocsLink>,
        },
      ]}
      guides={[
        { label: 'Outbox', href: docsUrl('events/outbox') },
        { label: 'Destinations', href: docsUrl('events/destinations') },
        {
          label: 'Decide whether to retry',
          href: docsUrl('events/outbox', 'decide-whether-to-retry'),
        },
        { label: 'Events for agents', href: docsUrl('agents/mcp-events') },
      ]}
    />
  );
}

function UnreportedSubscriptions() {
  const [expanded, setExpanded] = useState(false);
  const subscriptions = useEventSubscriptions();
  const rows =
    subscriptions.data?.subscriptions.filter((s) => s.active && s.reporting === false) ?? [];
  const keyNameOf = useSubscriptionKeyName(rows);
  const connectors = useConnectors();
  // A failed refresh can leave a canceled subscription in the query cache.
  if (!subscriptions.isSuccess || subscriptions.fetchStatus !== 'idle' || connectors.isPending)
    return null;
  if (!rows.length) return null;
  return (
    <div className="flex flex-col gap-3 text-base text-ink">
      <p>
        Reporting is off for the subscriptions below. New runs won’t appear here while it’s off.
      </p>
      <ul className="flex flex-col gap-3 break-words">
        {(expanded ? rows : rows.slice(0, 3)).map((subscription) => {
          const agent = subscriptionAgent(
            subscription,
            subscriptionConnector(subscription, connectors.data?.connectors ?? []),
            keyNameOf(subscription),
          );
          return (
            <li key={subscription.id}>
              <Link
                to="/destinations"
                search={{ subscription: subscription.id }}
                hash="workflow-reporting"
                className={stepLinkClass}
              >
                Set up reporting for {agent} ·{' '}
                {subscription.purpose || agentTrigger(subscription.eventName)} →
              </Link>
            </li>
          );
        })}
      </ul>
      {rows.length > 3 && (
        <button
          type="button"
          aria-expanded={expanded}
          className={stepLinkClass}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show fewer subscriptions' : `Show ${rows.length - 3} more`}
        </button>
      )}
    </div>
  );
}

export function AutomationsEmpty() {
  return (
    <EmptyState
      testId="automations-empty"
      kicker="No recent runs"
      title="See what happens after the trigger"
      body="Follow each step your workflow reports and see when it needs your input."
      actions={
        <>
          <Link to="/destinations" hash="agent-subscriptions" className={primaryLinkClass}>
            View agent subscriptions
          </Link>
          <DocsLink href={docsUrl('events/automations')} className={guideButtonClass}>
            Read the Automations guide
          </DocsLink>
        </>
      }
      more={<UnreportedSubscriptions />}
      picture={<AutomationsPicture />}
      steps={[
        {
          title: 'Connect an agent or workflow',
          body: 'Subscribe ChatGPT or Claude to Datum’s events, or start an n8n workflow or a Zap.',
          link: <DocsLink href={docsUrl('agents/mcp-events')}>Events for agents →</DocsLink>,
        },
        {
          title: 'Turn on reporting',
          body: 'Name the workflow and the steps to follow, such as Draft and Approve.',
          link: (
            <DocsLink href={docsUrl('agents/workflow-reporting')}>
              Set up workflow reporting →
            </DocsLink>
          ),
        },
        {
          title: 'Trigger a test run',
          body: 'Trigger a matching event. Ask the agent or workflow to report its progress, then check for updates here.',
          link: <DocsLink href={docsUrl('events/automations', 'basics')}>Check a run →</DocsLink>,
        },
      ]}
      guides={[
        { label: 'Automations', href: docsUrl('events/automations') },
        { label: 'Workflow reporting', href: docsUrl('agents/workflow-reporting') },
        { label: 'Hermes and OpenClaw', href: docsUrl('agents/host-reporting') },
        { label: 'Workflow recipes', href: docsUrl('agents/workflows') },
      ]}
    />
  );
}

export function LinksEmpty({ onCreate }: { onCreate?: (() => void) | undefined }) {
  return (
    <EmptyState
      testId="links-empty"
      kicker="No links yet"
      title="Know who came from each link you share"
      body="Share a short link to count clicks and see which registrations Datum can trace back to it."
      actions={
        <>
          {onCreate && (
            <Control variant="accent" onClick={onCreate}>
              Create your first link
            </Control>
          )}
          <DocsLink href={docsUrl('links')} className={guideButtonClass}>
            Read the Links guide
          </DocsLink>
        </>
      }
      picture={<LinksPicture />}
      steps={[
        {
          title: 'Create a link',
          body: 'Paste the page you want to share. Datum adds the UTM tags for you.',
          link: onCreate ? (
            <button type="button" className={stepLinkClass} onClick={onCreate}>
              Create link →
            </button>
          ) : (
            <DocsLink href={docsUrl('links')}>How links work →</DocsLink>
          ),
        },
        {
          title: 'Share it',
          body: 'Post it in Slack or a newsletter, or put its QR code on a slide.',
          link: (
            <DocsLink href={docsUrl('links', 'personal-links')}>
              Personal links for a segment →
            </DocsLink>
          ),
        },
        {
          title: 'See who signed up',
          body: 'Check which Luma registrations or Typeform responses came from the link.',
          link: <DocsLink href={docsUrl('links', 'attribution')}>How attribution works →</DocsLink>,
        },
      ]}
      guides={[
        { label: 'Links', href: docsUrl('links') },
        { label: 'Attribution report', href: docsUrl('links', 'attribution') },
        { label: 'Personal links and privacy', href: docsUrl('links', 'personal-links') },
        { label: 'QR codes', href: docsUrl('links', 'qr-codes') },
      ]}
    />
  );
}

export function TagsEmpty({ onCreate }: { onCreate?: (() => void) | undefined }) {
  return (
    <EmptyState
      testId="tags-empty"
      kicker="No tags yet"
      title="Label people in your team’s own words"
      body="Tag people, organizations and activity to filter and route updates without changing how Datum matches people."
      actions={
        <>
          {onCreate && (
            <Control variant="accent" onClick={onCreate}>
              Create your first tag
            </Control>
          )}
          <DocsLink href={docsUrl('segments/tags')} className={guideButtonClass}>
            Read the Tags guide
          </DocsLink>
        </>
      }
      more={
        onCreate && (
          <p className="text-base text-muted" data-testid="tags-segment-hint">
            Want this applied automatically?{' '}
            <Link
              to="/segments"
              search={{ open: 'new', tab: 'filter' }}
              className="text-accent-text hover:underline"
            >
              Make it a segment
            </Link>
            .
          </p>
        )
      }
      picture={<TagsPicture />}
      steps={[
        {
          title: 'Create a tag',
          body: 'Give it a short name and a description, so everyone uses it the same way.',
          link: onCreate ? (
            <button type="button" className={stepLinkClass} onClick={onCreate}>
              Create a tag →
            </button>
          ) : (
            <DocsLink href={docsUrl('segments/tags', 'create-a-tag')}>
              How to create a tag →
            </DocsLink>
          ),
        },
        {
          title: 'Apply it',
          body: 'Tag a person from their profile, or select many people in Members at once.',
          link: (
            <DocsLink href={docsUrl('segments/tags', 'apply-a-tag-to-a-person')}>
              Tag people in bulk →
            </DocsLink>
          ),
        },
        {
          title: 'Put it to work',
          body: 'Filter Members by it, build a segment on it, or route their activity to Slack.',
          link: <DocsLink href={docsUrl('segments/filters')}>Use tags in a segment →</DocsLink>,
        },
      ]}
      guides={[
        { label: 'Tags', href: docsUrl('segments/tags') },
        { label: 'The team tag', href: docsUrl('segments/tags', 'the-team-tag') },
        { label: 'Segments', href: docsUrl('segments') },
        { label: 'Routing rules', href: docsUrl('routing/rules') },
      ]}
    />
  );
}

export function SegmentsEmpty({
  canWrite,
  templates,
}: {
  canWrite: boolean;
  /** Template names with their encoded filters, as the toolbar offers them. */
  templates: readonly { name: string; filter: string }[];
}) {
  return (
    <EmptyState
      testId="segments-empty"
      kicker="No segments yet"
      title="Groups that keep themselves up to date"
      body="A segment is a filter you keep, and Datum records who enters or leaves as the results change."
      actions={
        <>
          {canWrite && (
            <Link
              to="/segments"
              search={{ open: 'new', tab: 'filter' }}
              className={primaryLinkClass}
            >
              Create a segment
            </Link>
          )}
          <DocsLink href={docsUrl('segments')} className={guideButtonClass}>
            Read the Segments guide
          </DocsLink>
        </>
      }
      more={
        canWrite &&
        templates.length > 0 && (
          <div className="flex flex-col gap-2 pt-2">
            <span className="text-fine text-muted">Or start from a template</span>
            <div className="flex flex-wrap gap-2">
              {templates.map((template) => (
                <Link
                  key={template.name}
                  to="/segments"
                  search={{ open: 'new', tab: 'filter', filter: template.filter }}
                  className="pressable rounded-full border border-rule px-3 py-1 text-base text-ink hover:bg-wash"
                >
                  {template.name}
                </Link>
              ))}
            </div>
          </div>
        )
      }
      picture={<SegmentsPicture />}
      steps={[
        {
          title: 'Pick who belongs',
          body: 'Use a template, or filter on activity, tags and custom fields.',
          link: <DocsLink href={docsUrl('segments/filters')}>See every filter field →</DocsLink>,
        },
        {
          title: 'Check who is in it',
          body: 'Preview who matches before you save. Add anyone the filter misses by hand.',
          link: (
            <DocsLink href={docsUrl('segments', 'add-and-remove-people-by-hand')}>
              Add people by hand →
            </DocsLink>
          ),
        },
        {
          title: 'Act when people move',
          body: 'Get a Slack card when someone enters, pin it to Home, or sync it to a CRM.',
          link: (
            <DocsLink href={docsUrl('segments', 'receive-membership-notifications')}>
              Membership notifications →
            </DocsLink>
          ),
        },
      ]}
      guides={[
        { label: 'Segments', href: docsUrl('segments') },
        { label: 'Filter reference', href: docsUrl('segments/filters') },
        { label: 'Custom fields', href: docsUrl('segments/custom-fields') },
        { label: 'Statuses', href: docsUrl('segments', 'statuses') },
      ]}
    />
  );
}
