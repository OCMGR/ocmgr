import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { recordOptions } from '../lib/sink-mappings.js';
import {
  CatalogueToolbar,
  type Integration,
  IntegrationGrid,
  IntegrationTile,
  prioritize,
} from '../ui/IntegrationCatalogue.js';
import { IntegrationIcon } from '../ui/IntegrationIcon.js';
import { cx } from '../ui/primitives.js';
import { automationNames } from './AutomationSetup.js';

// Labels and descriptions only. Supported transports always come from the instance.
const copy: Record<string, [string, string, string]> = {
  'piece:hubspot': ['HubSpot', 'Sync members to contacts and organizations to companies.', 'CRM'],
  'piece:salesforce': [
    'Salesforce',
    'Keep contacts and accounts up to date as your community changes.',
    'CRM',
  ],
  'piece:google-sheets': [
    'Google Sheets',
    'Keep a spreadsheet of members or organizations up to date.',
    'Storage',
  ],
  bigquery: [
    'BigQuery',
    'Write members, organizations or activity to a BigQuery table.',
    'Storage',
  ],
  'piece:snowflake': [
    'Snowflake',
    'Sync community records to tables in your data warehouse.',
    'Storage',
  ],
  'piece:postgres': [
    'Postgres',
    'Write member, organization or activity rows to your database.',
    'Storage',
  ],
  'piece:s3': [
    'Amazon S3',
    'Archive community records as compressed JSON files in a bucket.',
    'Storage',
  ],
  amplitude: ['Amplitude', 'Track community activity alongside product usage.', 'Analytics'],
  'posthog-analytics': [
    'PostHog',
    'Send community events and member properties to your project.',
    'Analytics',
  ],
  mixpanel: [
    'Mixpanel',
    'See how community participation relates to product retention.',
    'Analytics',
  ],
  segment: [
    'Segment',
    'Send events and user traits to the tools connected to Segment.',
    'Analytics',
  ],
  claude_routine: [
    'Claude routine',
    'Run a Claude routine when a community event matches your filters.',
    'AI routine',
  ],
  chatgpt_workspace_agent: [
    'ChatGPT workspace agent',
    'Start a ChatGPT workspace agent and follow the run in Automations.',
    'Automation',
  ],
  n8n: ['n8n', 'Start an n8n workflow and report each step back to Datum.', 'Automation'],
  zapier: ['Zapier', 'Trigger a Zap and report its progress back to Datum.', 'Automation'],
  discourse_workflows: [
    'Discourse Workflows',
    'Start a workflow in your Discourse forum and report each step back to Datum.',
    'Automation',
  ],
  webhook: ['Webhook', 'Send selected events as signed HTTP requests to your endpoint.', 'HTTP'],
  rabbitmq: ['RabbitMQ', 'Publish community events to a RabbitMQ exchange.', 'Message broker'],
  aws_sqs: ['Amazon SQS', 'Queue events for your workers to process at their own pace.', 'Queue'],
  aws_kinesis: [
    'Amazon Kinesis',
    'Stream events to a Kinesis data stream for real-time processing.',
    'Stream',
  ],
  aws_eventbridge: [
    'Amazon EventBridge',
    'Route events to other AWS services through an event bus.',
    'Event bus',
  ],
  aws_s3: ['Amazon S3', 'Save event payloads as objects in an S3 bucket.', 'Object storage'],
  gcp_pubsub: [
    'Google Cloud Pub/Sub',
    'Publish events to a topic for your subscribers to process.',
    'Pub/Sub',
  ],
  azure_servicebus: [
    'Azure Service Bus',
    'Forward events to your Service Bus for downstream processing.',
    'Message broker',
  ],
  kafka: ['Apache Kafka', 'Stream community events to a topic in your Kafka cluster.', 'Stream'],
  cloudflare_queues: [
    'Cloudflare Queues',
    'Queue events for a Cloudflare Worker to process.',
    'Queue',
  ],
  hookdeck: [
    'Hookdeck',
    'Forward events to Hookdeck for routing, inspection and replay.',
    'Webhook gateway',
  ],
};
const groups = ['CRM', 'Storage', 'Analytics', 'Events'];
export function destinationOptions(
  configured: boolean,
  types: { webhooksOnly: boolean; types: { type: string; label: string }[] } | undefined,
  connected: Set<string>,
): Integration[] {
  const records = recordOptions.map(({ kind, name, family }) => ({
    kind,
    name: copy[kind]?.[0] ?? name,
    description: copy[kind]?.[1] ?? 'Sync community records to ' + name + '.',
    category: family === 'crm' ? 'CRM' : family === 'warehouse' ? 'Storage' : 'Analytics',
    connected: connected.has(kind),
  }));
  const events = [
    { type: 'claude_routine', label: 'Claude routine' },
    // Datum delivers automations itself, so they are always available.
    ...Object.entries(automationNames).map(([type, label]) => ({ type, label })),
    { type: 'webhook', label: 'Webhook' },
    ...(configured && types?.types
      ? types.types.filter(
          (t) =>
            t.type !== 'webhook' &&
            t.type !== 'claude_routine' &&
            !Object.hasOwn(automationNames, t.type) &&
            (t.type !== 'hookdeck' || types.webhooksOnly === false),
        )
      : []),
  ];
  return prioritize(
    [
      ...records,
      ...events.map(({ type: kind, label }) => ({
        kind,
        name: kind === 'aws_s3' ? label + ' events' : label,
        description: copy[kind]?.[1] ?? 'Send selected community events to ' + label + '.',
        category: 'Events',
        credential: copy[kind]?.[2] ?? 'Events',
        connected: connected.has(kind),
        ...(kind === 'webhook' && !configured
          ? { disabledReason: 'Switch on delivery first' }
          : {}),
      })),
    ],
    Object.keys(copy),
  );
}

export function DestinationCatalogue({
  items,
  selected,
  onSelect,
  children,
  notice,
}: {
  items: Integration[];
  selected: Integration | undefined;
  onSelect: (item: Integration) => void;
  children: ReactNode;
  notice: ReactNode;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const category = selected?.category ?? filter;
  const options = items.filter(
    (item) =>
      (!category || item.category === category) &&
      (selected ||
        [item.name, item.kind, item.description, item.category, item.credential]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase())),
  );
  return (
    <div className="flex min-h-0 grow">
      <div
        key={selected?.kind}
        className={cx(
          'min-w-0 overflow-auto px-4 py-6 md:px-7',
          selected
            ? 'hidden w-[38%] max-w-[454px] shrink-0 border-r border-rule bg-panel xl:block'
            : 'grow',
        )}
      >
        {selected ? (
          <div className="mb-5 flex justify-between gap-2">
            <h2 className="text-row font-semibold">
              {category} · {options.length}
            </h2>
            <Link
              to="/destinations"
              search={{ add: 'all' }}
              className="text-base font-medium text-accent-text"
            >
              ← All destinations
            </Link>
          </div>
        ) : (
          <CatalogueToolbar
            area="destinations"
            groups={[
              { key: '', label: 'All', count: items.length },
              ...groups.map((label) => ({
                key: label,
                label,
                count: items.filter((i) => i.category === label).length,
              })),
            ]}
            category={filter}
            onCategory={setFilter}
            search={search}
            onSearch={setSearch}
          />
        )}
        {!selected && notice}
        {!options.length && <p className="text-muted">No destinations match this search.</p>}
        {selected ? (
          <div className="flex flex-col gap-3.5">
            {prioritize(options, [selected.kind]).map((item) => (
              <IntegrationTile
                key={item.kind}
                item={item}
                selected={selected.kind === item.kind}
                filtered
                compact
                onSelect={() => {
                  if (selected.kind !== item.kind) onSelect(item);
                }}
              />
            ))}
          </div>
        ) : (
          <IntegrationGrid>
            {options.map((item) => (
              <IntegrationTile
                key={item.kind}
                item={item}
                filtered={!!filter}
                onSelect={() => onSelect(item)}
              />
            ))}
          </IntegrationGrid>
        )}
      </div>
      {selected && (
        <aside
          key={selected.category}
          aria-label={'Set up ' + selected.name}
          className="min-w-0 grow overflow-auto px-4 py-6 md:px-9"
        >
          <Link
            to="/destinations"
            search={{ add: 'all' }}
            className="mb-4 block text-accent-text xl:hidden"
          >
            ← All destinations
          </Link>
          <div className="mb-6 flex items-center gap-3">
            <IntegrationIcon kind={selected.kind} size={32} />
            <div>
              <h2 className="text-[20px] font-semibold">Set up {selected.name}</h2>
              <p className="mt-1 text-cell text-muted">{selected.description}</p>
            </div>
          </div>
          {children}
        </aside>
      )}
    </div>
  );
}
