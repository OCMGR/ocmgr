import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useSessionScope } from '../api/screen-request.js';
import { localFormatter } from '../lib/since.js';
import { ActionMenu } from '../ui/ActionMenu.js';
import { Confirm } from '../ui/Confirm.js';
import { Meter } from '../ui/Meter.js';
import { SplitIcon, TrendIcon } from '../ui/primitives.js';
import { usePhone } from '../ui/Shell.js';
import { StatusWord } from '../ui/StatusWord.js';
import {
  CellAnchor,
  PhoneTableHead,
  phoneGutter,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { Tile } from '../ui/Tile.js';
import { useToast } from '../ui/Toast.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { useWidth } from '../ui/useWidth.js';
import { textLink } from './OutcomeBuilder.js';
import { testStatus } from './OutcomeTest.js';
import {
  audience,
  type Counts,
  type Definition,
  goal,
  groupName,
  isTest,
  measured,
  type Options,
  type Plan,
  rate,
} from './outcome-model.js';

/** The change in a success rate, in points, with the one word style every delta uses. */
export function Change({
  now,
  last,
  unit,
}: {
  now: number | null;
  last: number | null;
  unit: string;
}) {
  if (now === null || last === null) return <span className="text-muted">—</span>;
  const points = Math.abs(now - last);
  return points ? (
    <StatusWord
      family="delta"
      state={now > last ? 'up' : 'down'}
      value={`${points} ${points === 1 ? unit : `${unit}s`}`}
    />
  ) : (
    <StatusWord family="delta" state="flat" />
  );
}

const done = {
  active: 'Tracking started',
  paused: 'Tracking paused',
  archived: 'Outcome archived',
  draft: 'Outcome saved',
} as const;

/**
 * Pause, resume or archive an outcome, from its row or its own page. Draw
 * `dialog` outside the table: inside a cell it would take the cell's one line
 * and alignment, and it would close when its row leaves the list.
 */
export function useOutcomeActions() {
  const cache = useQueryClient();
  const current = useSessionScope();
  const toast = useToast();
  const [archiving, setArchiving] = useState<Plan>();
  const save = useMutation({
    mutationFn: async ({
      plan,
      state,
      definition,
    }: {
      plan: Plan;
      state: Plan['state'];
      /** Set only when it changes, which starts a new version. */
      definition?: Definition;
    }) =>
      unwrap(
        await api.POST('/v1/outcomes', {
          body: {
            id: plan.id,
            revision: plan.revision,
            name: plan.name,
            definition: definition ?? plan.definition,
            state,
            request_key: crypto.randomUUID(),
          },
        }),
      ),
    onSuccess: (_, { plan, state, definition }) => {
      if (current())
        toast({
          message: definition
            ? 'Test ended. Tracking everyone.'
            : isTest(plan.definition) && state !== 'archived'
              ? state === 'active'
                ? 'Test started'
                : 'Test stopped'
              : done[state],
        });
    },
    onError: (error) => {
      if (current()) toast({ tone: 'error', message: error.message });
    },
    onSettled: () => {
      setArchiving(undefined);
      // A refused change can mean that someone else changed the outcome first.
      if (current()) return cache.invalidateQueries({ queryKey: ['outcomes'] });
    },
  });
  /** `shown` is a change the page already has a button for. */
  const menu = (plan: Plan, shown?: Plan['state']) => {
    const test = isTest(plan.definition);
    const to = (label: string, state: Plan['state']) => ({
      label,
      disabled: save.isPending,
      onSelect: () => save.mutate({ plan, state }),
    });
    const items = [
      plan.state === 'active'
        ? to(test ? 'Stop test' : 'Pause', 'paused')
        : // An archived outcome can be a draft that never ran, so nothing to resume.
          to(
            `${plan.state === 'paused' ? 'Resume' : 'Start'} ${test ? 'test' : 'tracking'}`,
            'active',
          ),
    ].filter(() => shown !== (plan.state === 'active' ? 'paused' : 'active'));
    if (plan.state !== 'archived' && shown !== 'archived')
      items.push({
        label: 'Archive',
        disabled: save.isPending,
        onSelect: () => setArchiving(plan),
      });
    return items.length > 0 && <ActionMenu name={plan.name} items={items} />;
  };
  const dialog = archiving && (
    <Confirm
      title={`Archive “${archiving.name}”?`}
      action="Archive"
      busy={save.isPending}
      onClose={() => setArchiving(undefined)}
      onConfirm={() => save.mutate({ plan: archiving, state: 'archived' })}
    >
      {archiving.state === 'draft'
        ? 'It moves to Archived. You can start tracking it later.'
        : 'It moves to Archived and takes no new entries. Pending entries still finish, and all results are kept. You can start tracking it again later.'}
    </Confirm>
  );
  return { menu, dialog, save, archive: setArchiving };
}

export type OutcomeSort = 'started' | 'rate';

const shortDate = localFormatter(undefined, { day: 'numeric', month: 'short' });
const fullDate = localFormatter(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export function OutcomeList({
  plans,
  options: o,
  days,
  owner,
  search,
  sort,
}: {
  plans: readonly Plan[];
  options: Options;
  days: number;
  owner: boolean;
  /** Kept on each row's link, so a chosen member survives opening an outcome. */
  search: { member?: string };
  sort: OutcomeSort;
}) {
  const phone = usePhone();
  const rowLinks = useRowLinks();
  const [box, width] = useWidth();
  const { menu, dialog } = useOutcomeActions();
  const wide = width > 1100,
    medium = width > 860,
    roomy = width > 680;
  const current = new Map<string, Counts>();
  const previous = new Map<string, Counts>();
  for (const summary of o.summary)
    (summary.current ? current : previous).set(summary.plan, summary);
  const rows = plans
    .map((plan) => {
      const now = current.get(plan.id);
      const test = o.tests.find((t) => t.plan === plan.id);
      if (!test) return { plan, now, score: rate(now), last: rate(previous.get(plan.id)) };
      // A test shows no rate until it has a winner, then that group's against group A's.
      const best = test.winner === null ? undefined : test.groups[test.winner];
      const share = (v: number | null | undefined) => (v == null ? null : Math.round(100 * v));
      return {
        plan,
        test,
        best,
        now: undefined,
        score: share(best?.rate),
        last: test.winner ? share(test.groups[0]?.rate) : null,
      };
    })
    .sort(
      (a, b) =>
        (sort === 'rate' ? (b.score ?? -1) - (a.score ?? -1) : 0) ||
        Date.parse(b.plan.since) - Date.parse(a.plan.since),
    );
  const year = new Date().getFullYear();
  const started = (plan: Plan) => {
    if (plan.state === 'draft') return 'Not started';
    const at = new Date(plan.since);
    return at.getFullYear() === year ? shortDate(at) : fullDate(at);
  };
  const columns = phone ? 2 : 3 + (roomy ? 2 : 0) + (wide ? 2 : 0) + Number(owner);
  const marks = rows.filter((r) => !phone && medium && r.score !== null && r.last !== null);
  return (
    <div ref={box} className="contain-inline-size">
      <Table label="Outcomes" ref={rowLinks} className={phoneGutter}>
        {phone ? (
          <PhoneTableHead first="Outcome" second="Success rate" secondWidth="w-[112px]" />
        ) : (
          <TableHead sticky>
            <Th>Outcome</Th>
            {wide && <Th width="w-[17%]">Audience</Th>}
            {roomy && (
              <Th
                width="w-[104px]"
                {...(sort === 'started' ? { sorted: 'descending' as const } : {})}
              >
                Started
              </Th>
            )}
            <Th width="w-[104px]" align="right">
              Goal met
            </Th>
            {wide && (
              <Th width="w-[84px]" align="right">
                Pending
              </Th>
            )}
            <Th
              width={medium ? 'w-[200px]' : 'w-[120px]'}
              align="right"
              {...(sort === 'rate' ? { sorted: 'descending' as const } : {})}
            >
              Success rate
            </Th>
            {roomy && (
              <Th width={owner ? 'w-[100px]' : 'w-[108px]'} align="right">
                Change
              </Th>
            )}
            {owner && (
              <Th width="w-[60px]">
                <span className="sr-only">Actions</span>
              </Th>
            )}
          </TableHead>
        )}
        <TableBody>
          {rows.map(({ plan, now, score, last, test, best }) => {
            const who = audience(plan.definition, o);
            const count = plan.definition.groups?.length;
            const what = test
              ? `${best ? `${groupName(best)} won` : goal(plan.definition, o)}${phone ? '' : ` · ${count} groups`}`
              : goal(plan.definition, o);
            const counting = best ? [best] : (test?.groups ?? []);
            const total = test ? counting.reduce((n, g) => n + g.finished, 0) : measured(now);
            const hits = test ? counting.reduce((n, g) => n + g.met, 0) : (now?.met ?? 0);
            const met = total
              ? `${hits.toLocaleString()} of ${total.toLocaleString()}`
              : 'None yet';
            const pending = (test ? test.waiting : (now?.pending ?? 0)).toLocaleString();
            // In place of a rate, and in the same lanes.
            const status = test && !best && testStatus(test, plan.state);
            return (
              <TableRow key={plan.id} className="cursor-pointer">
                <Td kind="anchor" wrap={!phone && !wide} className="max-md:py-2.5">
                  <CellAnchor
                    lead={
                      <span title={test ? 'Compares groups' : 'Tracks everyone'}>
                        <Tile>{test ? <SplitIcon /> : <TrendIcon />}</Tile>
                      </span>
                    }
                    fold={
                      !phone &&
                      !wide && [
                        what,
                        who,
                        roomy ? `${pending} pending` : `${started(plan)} · ${pending} pending`,
                        !(medium && roomy) && status,
                        !roomy && last !== null && <Change now={score} last={last} unit="point" />,
                      ]
                    }
                    secondary={
                      phone ? (
                        <>
                          <span className="block truncate">{what}</span>
                          <span className="block truncate">{who}</span>
                          <span className="block truncate">
                            {started(plan)} · {pending} pending
                            {test && ` · ${count} groups`}
                          </span>
                          {status && <span className="block whitespace-normal">{status}</span>}
                        </>
                      ) : wide ? (
                        what
                      ) : undefined
                    }
                  >
                    <Link data-row-link to="/outcomes" search={{ ...search, plan: plan.id }}>
                      {plan.name}
                    </Link>
                  </CellAnchor>
                </Td>
                {phone ? (
                  <Td wrap kind="figure" align="right">
                    {score === null ? '—' : `${score}%`}
                    <span className="block text-fine font-normal text-muted">
                      {met}
                      <span className="block">
                        <Change now={score} last={last} unit="point" />
                      </span>
                    </span>
                  </Td>
                ) : (
                  <>
                    {wide && (
                      <Td kind="meta" title={who}>
                        {who}
                      </Td>
                    )}
                    {roomy && <Td kind="meta">{started(plan)}</Td>}
                    <Td wrap kind={total ? 'value' : 'meta'} align="right" className="tabular-nums">
                      {met}
                    </Td>
                    {wide && (
                      <Td kind="meta" align="right">
                        {pending}
                      </Td>
                    )}
                    {medium && status ? (
                      <Td kind="meta" align="right" colSpan={2} title={status}>
                        {status}
                      </Td>
                    ) : (
                      <>
                        <Td kind="figure" align="right">
                          <span className="flex items-center justify-end gap-3 pl-2">
                            {medium && (
                              <Meter
                                tone="quiet"
                                value={score ?? 0}
                                mark={score === null ? undefined : (last ?? undefined)}
                              />
                            )}
                            <span className="w-11 shrink-0">
                              {score === null ? '—' : `${score}%`}
                            </span>
                          </span>
                        </Td>
                        {roomy && (
                          <Td align="right">
                            <Change now={score} last={last} unit="point" />
                          </Td>
                        )}
                      </>
                    )}
                    {owner && <Td align="right">{menu(plan)}</Td>}
                  </>
                )}
              </TableRow>
            );
          })}
        </TableBody>
        <TableFooter
          colSpan={columns}
          action={
            owner && (
              <Link className={textLink} to="/destinations/webhooks">
                Send results to a webhook →
              </Link>
            )
          }
        >
          {rows.length.toLocaleString()} {rows.length === 1 ? 'outcome' : 'outcomes'}
          {!!marks.length &&
            ` · the mark on each bar is ${[
              marks.some((r) => !r.test) && `the previous ${days} days`,
              marks.some((r) => r.test) && 'group A in a test',
            ]
              .filter(Boolean)
              .join(', or ')}`}
        </TableFooter>
      </Table>
      {dialog}
    </div>
  );
}
