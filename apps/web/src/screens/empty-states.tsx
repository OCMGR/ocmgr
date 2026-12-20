/**
 * The first-run pages of Outbox, Automations, Links, Tags and Segments
 * (Paper page "App — Empty states", December 2026). Each says what the
 * section does, shows one real row, and gives three steps and the guides.
 *
 * A screen shows its page only while the section has never had a row and no
 * search or filter is set; an empty filtered view keeps its one muted line.
 * The primary button is left out for anyone who may not take that action.
 */
import { Link } from '@tanstack/react-router';
import { docsUrl } from '../lib/docs.js';
import { DocsLink, EmptyState, guideButtonClass, stepLinkClass } from '../ui/EmptyState.js';
import { Control } from '../ui/primitives.js';
import {
  AutomationsPicture,
  LinksPicture,
  OutboxPicture,
  SegmentsPicture,
  TagsPicture,
} from './empty-pictures.js';

const primaryLinkClass =
  'pressable inline-flex items-center whitespace-nowrap rounded-control bg-accent px-2.5 py-[7px] text-base font-semibold text-on-accent hover:opacity-90';

export function OutboxEmpty({ owner }: { owner: boolean }) {
  return (
    <EmptyState
      testId="outbox-empty"
      kicker="No deliveries yet"
      title="A receipt for everything Datum sends"
      body="When a member joins or a contact changes, Datum tells your other apps. Outbox shows whether each app got the update, and what to do if one did not."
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
          body: 'Pick an app from the catalogue, such as HubSpot, ChatGPT or BigQuery.',
          link: (
            <Link to="/destinations" search={{ add: 'all' }} className={stepLinkClass}>
              Browse destinations →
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

export function AutomationsEmpty({ owner }: { owner: boolean }) {
  return (
    <EmptyState
      testId="automations-empty"
      kicker="No runs yet"
      title="See what happens after the trigger"
      body="When Datum starts a workflow in ChatGPT, Claude, n8n or Zapier, each run shows here: the step it reached, and where it needs a person."
      actions={
        <>
          {owner && (
            <Link to="/destinations" search={{ add: 'all' }} className={primaryLinkClass}>
              Connect an agent
            </Link>
          )}
          <DocsLink href={docsUrl('events/automations')} className={guideButtonClass}>
            Read the Automations guide
          </DocsLink>
        </>
      }
      picture={<AutomationsPicture />}
      steps={[
        {
          title: 'Connect an agent or workflow',
          body: 'Pick ChatGPT, a Claude routine, n8n or Zapier from the catalogue.',
          link: (
            <Link to="/destinations" search={{ add: 'all' }} className={stepLinkClass}>
              Browse agents and workflows →
            </Link>
          ),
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
          body: 'Send a test event. The run appears here with every step it reports.',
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
      body="Make a short link for an event, a sign-up page or a newsletter. Datum counts the clicks and credits each registration to the member who made it."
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
          body: 'Registrations from Luma or Typeform are credited to the link.',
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
      body="Tags are your own labels, such as champion, speaker or at risk. Put them on people, organizations and conversations, then filter and route by them. Tags never change matching."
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
            <DocsLink href={docsUrl('segments/tags', 'create-a-tag')}>Create a tag →</DocsLink>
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
      body="A segment is a filter you keep, such as people who joined this month. People enter and leave on their own, and Datum records who moved."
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
