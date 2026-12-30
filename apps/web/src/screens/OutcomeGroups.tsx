import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { useScreenScope } from '../api/screen-request.js';
import { Callout } from '../ui/Callout.js';
import { Confirm } from '../ui/Confirm.js';
import { Select } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { CrossIcon, IconButton, textLink } from '../ui/primitives.js';
import { RadioCard } from '../ui/RadioCard.js';
import { Tile } from '../ui/Tile.js';
import { useToast } from '../ui/Toast.js';
import {
  canCompare,
  type Definition,
  duration,
  isTest,
  letter,
  type Options,
  span,
} from './outcome-model.js';

export type Forecast = NonNullable<Json200<'preview_outcome'>['forecast']>;
type Groups = NonNullable<Definition['groups']>;
type Update = (change: Partial<Definition>, drop?: (keyof Definition)[]) => void;

/** Points a test looks for until somebody chooses another size. */
export const usualChange = 20;
/** Past this, following everyone is likely to teach more, sooner. */
const longTest = 240;

/** Track everyone, or compare groups that each get a different action. */
export function LearnChoice({ d, o, update }: { d: Definition; o: Options; update: Update }) {
  const comparing = isTest(d);
  const only = o.starts.length === 1 ? o.starts[0]?.id : undefined;
  return (
    <fieldset className="grid gap-2 md:grid-cols-2">
      <legend className="sr-only">What do you want to learn?</legend>
      <RadioCard
        name="outcome-learn"
        title="Track everyone"
        description="See if results improve over time"
        checked={!comparing}
        onChange={() => update({}, ['groups', 'change', 'people'])}
      />
      <RadioCard
        name="outcome-learn"
        title="Compare groups"
        description={
          canCompare(d)
            ? 'Test actions on random groups'
            : 'Needs a contribution, activity or segment start'
        }
        checked={comparing}
        disabled={!canCompare(d)}
        // An empty workflow is a choice still to make, not "No action".
        onChange={() =>
          update({ groups: [{}, { workflow: only ?? '' }], change: usualChange, once: true }, [
            'follow',
          ])
        }
      />
    </fieldset>
  );
}

function WorkflowSelect({
  label,
  value,
  o,
  none,
  onChange,
}: {
  label: string;
  value: string | undefined;
  o: Options;
  none: string;
  onChange: (workflow: string | undefined) => void;
}) {
  return (
    <Select
      label={label}
      className="min-w-0 grow"
      value={value ?? 'none'}
      onChange={(e) => onChange(e.target.value === 'none' ? undefined : e.target.value)}
    >
      {value === '' && (
        <option value="" disabled>
          Choose a workflow
        </option>
      )}
      <option value="none">{none}</option>
      <HeldOption
        value={value ?? ''}
        choices={o.starts.map((s) => s.id)}
        unavailable="Unavailable"
      />
      {o.starts.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </Select>
  );
}

/** The one workflow an outcome starts for everybody, once a test has ended. */
export function EveryoneWorkflow({ d, o, update }: { d: Definition; o: Options; update: Update }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-fine text-muted">Starts for everyone who qualifies</span>
      <WorkflowSelect
        label="Workflow for everyone"
        value={d.groups?.[0]?.workflow}
        o={o}
        none="No workflow"
        onChange={(workflow) =>
          workflow ? update({ groups: [{ workflow }] }) : update({}, ['groups'])
        }
      />
    </div>
  );
}

const events = {
  'activity.created': 'new activity',
  'segment.member_entered': 'segment entries',
} as const;

export function GroupsField({
  d,
  o,
  clashes,
  update,
}: {
  d: Definition;
  o: Options;
  clashes: Forecast['clashes'];
  update: Update;
}) {
  const groups: Groups = d.groups ?? [];
  const cache = useQueryClient();
  const current = useScreenScope();
  const toast = useToast();
  const [asking, ask] = useState(false);
  const clash = clashes.find((c) => groups.some((g) => g.workflow === c.workflow));
  const name = o.starts.find((s) => s.id === clash?.workflow)?.name ?? 'This workflow';
  const event = events[clash?.topic as keyof typeof events] ?? 'its own events';
  const without = groups.findIndex((g) => !g.workflow);
  const stop = useMutation({
    mutationFn: async ({ workflow, topic }: Forecast['clashes'][number]) => {
      const path = { params: { path: { id: workflow } } };
      const { topics, filters } = unwrap(await api.GET('/v1/destinations/{id}', path));
      if (topics.includes('*'))
        throw new Error('This workflow runs on every event. Choose its events in Destinations.');
      const keep = topics.filter((t) => t !== topic);
      const { [topic]: _, ...others } = filters ?? {};
      return unwrap(
        await api.PATCH('/v1/destinations/{id}', {
          ...path,
          body: { topics: keep as Exclude<typeof keep, '*'> as never, filters: others },
        }),
      );
    },
    onSuccess: () => {
      if (current()) toast({ message: `${name} no longer runs on ${event}` });
    },
    onError: (error) => {
      if (current()) toast({ tone: 'error', message: error.message });
    },
    onSettled: () => {
      ask(false);
      if (!current()) return;
      for (const key of ['outcome-preview', 'destinations', 'destination'])
        void cache.invalidateQueries({ queryKey: [key] });
    },
  });
  const set = (i: number, workflow: string | undefined) =>
    update({
      groups: groups.map((g, n) => {
        const next =
          n === i ? workflow : g.workflow === workflow ? groups[i]?.workflow : g.workflow;
        // Two groups cannot get the same thing, so they swap.
        return next === undefined ? {} : { workflow: next };
      }),
    });
  const share = `${Math.round(100 / groups.length)}%`;
  const spare = o.starts.length + 1 > groups.length && groups.length < 4;
  if (!o.starts.length)
    return (
      <Callout
        title="Connect a workflow first"
        detail="Datum starts it for the people in its group."
        action={
          <Link className={textLink} to="/destinations">
            Open Destinations →
          </Link>
        }
      />
    );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-between text-fine text-muted">
        <span>What each group gets</span>
        <span>Share</span>
      </div>
      {groups.map((g, i) => (
        <div key={letter(i)} className="flex items-center gap-2.5">
          <Tile name={letter(i)} />
          <WorkflowSelect
            label={`Group ${letter(i)}`}
            value={g.workflow}
            o={o}
            none="No action"
            onChange={(workflow) => set(i, workflow)}
          />
          {groups.length > 2 && (
            <IconButton
              label={`Remove group ${letter(i)}`}
              icon={<CrossIcon />}
              variant="ghost"
              onClick={() => update({ groups: groups.filter((_, n) => n !== i) })}
            />
          )}
          <span className="w-9 shrink-0 text-right text-base tabular-nums text-ink">{share}</span>
        </div>
      ))}
      {clash && (
        <Callout
          tone="accent"
          title={`${name} already runs on ${event}`}
          detail={
            groups.length === 2 && without >= 0
              ? `Group ${letter(without)} would get it too.`
              : 'Every group would get it.'
          }
          action={
            <button type="button" className={textLink} onClick={() => ask(true)}>
              Start it from this test
            </button>
          }
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {spare ? (
          <button
            type="button"
            className={textLink}
            onClick={() => update({ groups: [...groups, { workflow: '' }] })}
          >
            + Add group
          </button>
        ) : (
          <span />
        )}
        <span className="text-fine text-muted">Picked at random. People stay in their group.</span>
      </div>
      {asking && clash && (
        <Confirm
          title={`Start “${name}” from this test only?`}
          action="Start it from this test"
          busy={stop.isPending}
          onClose={() => ask(false)}
          onConfirm={() => stop.mutate(clash)}
        >
          It stops running on {event} now, before the test starts. You can add the event back in
          Destinations.
        </Confirm>
      )}
    </div>
  );
}

/** How many people a test needs, and how long that takes here. */
export function SizeCheck({
  forecast,
  d,
  update,
}: {
  forecast: Forecast;
  d: Definition;
  update: Update;
}) {
  const { baseline, monthly, sizes } = forecast;
  const count = d.groups?.length ?? 2;
  const change = d.change ?? usualChange;
  const size = sizes.find((s) => s.change === change);
  const quicker = sizes.find((s) => s.change > change && s.days !== null && s.days <= longTest);
  const savedTarget = d.people !== size?.people ? d.people : undefined;
  const long = size && (size.days === null || size.days > longTest);
  const rows = size && [
    [
      'People needed',
      `${size.people.toLocaleString()}, or ${(size.people / count).toLocaleString()} in each group`,
    ],
    ['Time for them to join', size.joinDays === null ? '—' : span(size.joinDays)],
    ['Then wait for the last person', duration(d.hours)],
  ];
  return (
    <div className="flex flex-col gap-2">
      <p className="text-row font-semibold text-ink">
        {!size
          ? 'No estimate for this change'
          : size.days === null
            ? 'Nobody has qualified in the last 60 days'
            : savedTarget
              ? `Current estimate for ${size.people.toLocaleString()} people is about ${span(size.days)}`
              : `You’d have an answer in about ${span(size.days)}`}
      </p>
      <p className="text-fine text-muted">
        {!!monthly &&
          `${monthly.toLocaleString()} ${monthly === 1 ? 'person' : 'people'} a month qualify. `}
        {baseline === null
          ? 'Too few have finished to know how many succeed, so this uses a conservative estimate.'
          : `${Math.round(baseline * 100)}% succeed today.`}
      </p>
      <div className="flex items-center justify-between gap-3 text-base text-ink">
        Smallest change worth finding
        <Select
          label="Smallest change worth finding"
          className="w-[116px]"
          value={change}
          onChange={(e) => update({ change: Number(e.target.value) })}
        >
          {!size && <option value={change}>{change} points</option>}
          {sizes.map((s) => (
            <option key={s.change} value={s.change}>
              {s.change} points
            </option>
          ))}
        </Select>
      </div>
      {savedTarget && (
        <p className="text-fine text-muted">
          Saved target of {savedTarget.toLocaleString()} people. Changing the test will recalculate
          it.
        </p>
      )}
      <dl>
        {rows?.map(([label, value]) => (
          <div key={label} className="flex min-h-8 items-center justify-between gap-3 text-base">
            <dt className="text-muted">{label}</dt>
            <dd className="text-right tabular-nums text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      {long && (
        <>
          <Callout
            tone="accent"
            title="Small numbers for a test"
            detail={`You could see results in ${duration(d.hours)}.`}
            action={
              <button
                type="button"
                className={textLink}
                onClick={() => update({}, ['groups', 'change', 'people'])}
              >
                Track everyone
              </button>
            }
          />
          {quicker?.days && (
            <p className="text-fine text-muted">
              Or look for a {quicker.change}-point change, which takes about {span(quicker.days)}.
            </p>
          )}
        </>
      )}
    </div>
  );
}
