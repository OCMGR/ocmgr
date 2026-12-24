import type { ReactNode } from 'react';
import { DetailHero } from '../ui/DetailHero.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { Meter } from '../ui/Meter.js';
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
import { useWidth } from '../ui/useWidth.js';
import { automationNames } from './AutomationSetup.js';
import {
  type Definition,
  duration,
  groupName,
  label,
  letter,
  type Options,
  type Plan,
  question,
  span,
  type Test,
} from './outcome-model.js';

type Group = Test['groups'][number];
const percent = (rate: number) => Math.round(rate * 100);
const points = (n: number) => `${n} ${Math.abs(n) === 1 ? 'point' : 'points'}`;
const signed = (rate: number) => {
  const n = percent(rate);
  return n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
};
const day = (at: string, month: 'short' | 'long' = 'short') => {
  const date = new Date(at);
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month,
    // A year only where the same day could mean two of them.
    ...(Math.abs(date.getTime() - Date.now()) < 300 * 86400000 ? {} : { year: 'numeric' }),
  });
};
const daysBetween = (from: string, to: string | number) =>
  Math.max(0, Math.floor((new Date(to).getTime() - Date.parse(from)) / 86400000));

/** The state of a test in a few words, for its row in the list. */
export function testStatus(test: Test, state: Plan['state']) {
  if (test.status === 'no_difference') return 'No clear difference';
  if (state === 'draft') return 'Not started';
  if (state !== 'active') return 'Stopped before an answer';
  return test.expected
    ? `Too early to say · answer around ${day(test.expected)}`
    : 'Too early to say';
}

function verdict(test: Test, state: Plan['state']): [title: string, reason: string] {
  const first = test.groups[0];
  const best = test.winner === null ? undefined : test.groups[test.winner];
  if (best && first) {
    const won = `${percent(best.rate ?? 0)}% succeeded`;
    const title = best.workflow ? `${groupName(best)} won` : 'No action did best';
    if (test.winner === 0 || !best.difference)
      return [title, `${won}, more than in any other group.`];
    const against = first.workflow ? `with ${groupName(first)}` : 'with no action';
    const { lower, upper } = best.difference;
    return [
      title,
      `${won}, against ${percent(first.rate ?? 0)}% ${against}. Expect a gain of ${percent(lower)} to ${points(percent(upper))}.`,
    ];
  }
  if (test.status === 'no_difference')
    return ['No clear difference', 'No group did better than every other by enough to be sure.'];
  if (state !== 'active')
    return [
      'Stopped before an answer',
      'Nobody new joins. People who already joined still finish, and results are kept.',
    ];
  return [
    'Too early to say',
    test.expected
      ? `Expect an answer around ${day(test.expected, 'long')}. Rates can still swing until then.`
      : test.joined
        ? 'Rates can still swing until enough people finish.'
        : 'Nobody has joined yet.',
  ];
}

/** Who a test leaves out, in the order people ask about it. */
function leftOut(test: Test, d: Definition, o: Options) {
  const { already, merged, unmeasured } = test.leftOut;
  const parts = [
    [already, `already in ${label(o.segments, d.goalSegment)}`],
    [merged, 'merged accounts'],
    [unmeasured, 'not measured'],
  ] as const;
  const some = parts.filter(([n]) => n);
  return {
    total: already + merged + unmeasured,
    note: some
      .map(([n, why]) => (some.length > 1 ? `${n.toLocaleString()} ${why}` : why))
      .join(' · '),
  };
}

function Against({ group, first, test }: { group: Group; first: boolean; test: Test }) {
  if (first || !group.difference) return <span className="text-muted">—</span>;
  if (test.status === 'collecting') return <>Too early</>;
  if (!group.difference.clear) return <span className="text-muted">No clear change</span>;
  const change = percent(group.difference.estimate);
  return (
    <StatusWord
      family="delta"
      state={change < 0 ? 'down' : 'up'}
      value={points(Math.abs(change))}
    />
  );
}

export function TestResults({
  test,
  state,
  definition: d,
  options: o,
  rules,
  version,
  action,
  phone,
}: {
  test: Test;
  state: Plan['state'];
  definition: Definition;
  options: Options;
  /** The control that shows the rules, beside the question. */
  rules: ReactNode;
  version: ReactNode;
  /** What to do with a winner. */
  action: ReactNode;
  phone: boolean;
}) {
  const [box, width] = useWidth();
  const [title, reason] = verdict(test, state);
  const collecting = test.status === 'collecting';
  const out = leftOut(test, d, o);
  const wide = width > 1000,
    medium = width > 700;
  const likely = (g: Group) =>
    g.likely ? `${percent(g.likely.lower)}–${percent(g.likely.upper)}%` : '—';
  const gap = (g: Group) =>
    g.difference ? `${signed(g.difference.lower)} to ${signed(g.difference.upper)} points` : '—';
  const about = (g: Group) => {
    const provider = o.starts.find((s) => s.id === g.workflow)?.provider;
    return [
      provider && (automationNames[provider] ?? 'Claude routine'),
      g.failed && `${g.failed.toLocaleString()} didn’t start`,
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const columns = phone ? 2 : 5 + Number(medium) + Number(wide);
  return (
    <>
      <p className="flex flex-wrap items-baseline gap-x-3 px-4 pt-5 text-base text-muted md:px-6 md:pt-6">
        {question(d, o)} {rules}
      </p>
      <DetailHero
        className="pt-1.5! md:pt-1.5!"
        as="h2"
        name={title}
        meta={reason}
        end={
          <>
            {version}
            {collecting ? (
              <span className="flex w-[300px] max-w-full flex-col gap-2">
                <span className="flex justify-between gap-3 text-base text-muted">
                  People finished
                  <span className="tabular-nums text-ink">
                    {test.finished.toLocaleString()} of {test.people.toLocaleString()}
                  </span>
                </span>
                <Meter
                  className="w-full"
                  tone="quiet"
                  value={(100 * test.finished) / Math.max(1, test.people)}
                />
              </span>
            ) : (
              action
            )}
          </>
        }
      />
      <div className="px-4 pb-6 md:px-6">
        <FactStrip label="Test">
          {collecting || !test.started || !test.ended ? (
            <>
              <Fact
                label="Started"
                value={test.started ? day(test.started) : '—'}
                {...(test.started
                  ? {
                      note: daysBetween(test.started, Date.now())
                        ? `${span(daysBetween(test.started, Date.now()))} ago`
                        : 'today',
                    }
                  : {})}
              />
              <Fact
                label="Joined"
                value={test.joined.toLocaleString()}
                note={`${test.people.toLocaleString()} needed`}
              />
              <Fact
                label="Waiting"
                value={test.waiting.toLocaleString()}
                note={`up to ${duration(d.hours)}`}
              />
            </>
          ) : (
            <>
              <Fact
                label="Ran for"
                value={span(Math.max(1, daysBetween(test.started, test.ended)))}
                note={`${day(test.started)} to ${day(test.ended)}`}
              />
              <Fact
                label="Finished"
                value={test.finished.toLocaleString()}
                note={`${test.people.toLocaleString()} needed`}
              />
              <Fact label="Looking for" value={points(d.change ?? 0)} note="or more" />
            </>
          )}
          <Fact
            label="Left out"
            value={out.total.toLocaleString()}
            {...(out.note ? { note: out.note } : {})}
          />
        </FactStrip>
      </div>
      <div ref={box} className="border-t border-rule contain-inline-size">
        <Table label="Groups" className={phoneGutter}>
          {phone ? (
            <PhoneTableHead first="Group" second="Success rate" />
          ) : (
            <TableHead>
              <Th>Group</Th>
              <Th width="w-[80px]" align="right">
                Joined
              </Th>
              <Th width="w-[104px]" align="right">
                Goal met
              </Th>
              <Th width="w-[108px]" align="right">
                Success rate
              </Th>
              {medium && (
                <Th width={wide ? 'w-[21%]' : 'w-[104px]'} className="pl-4">
                  Likely range
                </Th>
              )}
              <Th width="w-[124px]">Against A</Th>
              {wide && (
                <Th width="w-[152px]" align="right">
                  Likely difference
                </Th>
              )}
            </TableHead>
          )}
          <TableBody>
            {test.groups.map((g, i) => {
              const met = g.finished
                ? `${g.met.toLocaleString()} of ${g.finished.toLocaleString()}`
                : 'None yet';
              const rate = g.rate === null ? '—' : `${percent(g.rate)}%`;
              const against = <Against group={g} first={i === 0} test={test} />;
              const more = i > 0 && g.difference && `Likely difference ${gap(g)}`;
              return (
                <TableRow key={letter(i)}>
                  <Td kind="anchor" wrap={!phone && !wide} className="max-md:py-2.5">
                    <CellAnchor
                      lead={<Tile name={letter(i)} />}
                      fold={
                        (phone || !wide) && [
                          about(g),
                          phone && `${g.joined.toLocaleString()} joined · ${met}`,
                          (phone || !medium) && g.likely && `Likely range ${likely(g)}`,
                          more,
                        ]
                      }
                      secondary={wide && !phone ? about(g) : undefined}
                    >
                      <span className="sr-only">Group {letter(i)}: </span>
                      {groupName(g)}
                    </CellAnchor>
                  </Td>
                  {phone ? (
                    <Td kind="figure" align="right">
                      {rate}
                      <span className="block text-fine font-normal">{against}</span>
                    </Td>
                  ) : (
                    <>
                      <Td kind="meta" align="right">
                        {g.joined.toLocaleString()}
                      </Td>
                      <Td
                        wrap
                        kind={g.finished ? 'value' : 'meta'}
                        align="right"
                        className="tabular-nums"
                      >
                        {met}
                      </Td>
                      <Td kind="figure" align="right">
                        {rate}
                      </Td>
                      {medium && (
                        <Td kind="meta" className="pl-4">
                          <span className="flex items-center gap-3 py-1">
                            {wide && (
                              <Meter
                                tone={test.winner === i ? 'accent' : 'quiet'}
                                from={g.likely ? percent(g.likely.lower) : 0}
                                value={g.likely ? percent(g.likely.upper) : 0}
                                mark={g.rate === null ? undefined : percent(g.rate)}
                              />
                            )}
                            <span className="w-14 shrink-0">{likely(g)}</span>
                          </span>
                        </Td>
                      )}
                      <Td>{against}</Td>
                      {wide && (
                        <Td kind="meta" align="right">
                          {i ? gap(g) : '—'}
                        </Td>
                      )}
                    </>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
          <TableFooter colSpan={columns}>
            Likely ranges use 95% confidence. Rates count everyone in a group, even if the workflow
            didn’t reach them.
          </TableFooter>
        </Table>
      </div>
    </>
  );
}
