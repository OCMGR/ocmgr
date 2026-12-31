/**
 * The filter builder: a tree of groups and a row per condition.
 *
 * The field picker groups fields behind one search box, with one row per
 * condition and a match-all/any switch above them. Controls use the same
 * styling as Members and Organisations.
 *
 * - The field picker offers only what the server offers. `fields` comes from
 * `GET /v1/segments/fields`: the closed vocabulary plus this workspace's custom
 * fields. Each field supplies its own operators.
 * - A `none` group is `{not: {any: […]}}`. "None of these" is one switch
 * position rather than two nested controls, matching how a person reads the
 * filter.
 * - `activity.count` shows its `where` on the row. Hiding it would turn "one or
 * more pull requests in the last 30 days" into the incomplete "activity count
 * is at least 1".
 */
import { customBooleanValue, MAX_WITHIN_DAYS } from '@ocmgr/core';
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAllTags, useConnections, useOrganisations } from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { docsUrl } from '../lib/docs.js';
import { isEnter } from '../lib/enter.js';
import { sourceName } from '../lib/language.js';
import { connectedSources } from '../lib/routing-sources.js';
import {
  type ActivityWhere,
  appendTo,
  type BuilderNode,
  conditionFor,
  conditionsOf,
  customFieldName,
  dayWindowValue,
  defaultValueFor,
  describeFilter,
  emptyGroup,
  exampleHint,
  FILTER_DEPTH_LIMIT,
  filterDateInput,
  groupCost,
  isDayWindow,
  type MatchKind,
  nodeId,
  replaceNode,
  type SegmentCondition,
  type SegmentConditionValue,
  type SegmentFieldDescriptor,
  type SegmentFieldGroup,
  type SegmentFilter,
  takesValue,
  toFilter,
  wireDepth,
} from '../lib/segment-filter.js';
import { Checkbox } from '../ui/Checkbox.js';
import { DateFilterInput, SearchInput, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { InlineMarkdown } from '../ui/InlineMarkdown.js';
import { Segmented } from '../ui/LogTable.js';
import { ChevronDown, Control, cx, Tag } from '../ui/primitives.js';
import { usePhone } from '../ui/Shell.js';
import { roomBeside, Tooltip } from '../ui/Tooltip.js';
import { usePopover } from '../ui/usePopover.js';

const GROUP_LABELS: Record<SegmentFieldGroup, string> = {
  contact: 'Contacts',
  activity: 'Activity',
  organisation: 'Organizations',
};

const GROUP_ORDER: SegmentFieldGroup[] = ['contact', 'activity', 'organisation'];

const MATCHES: { value: MatchKind; label: string }[] = [
  { value: 'all', label: 'Match all' },
  { value: 'any', label: 'Match any' },
  { value: 'none', label: 'Match none' },
];

/** The words on an operator, in the same voice as `describeCondition`. */
const OPERATOR_LABELS: Record<string, string> = {
  is: 'is',
  is_not: 'is not',
  contains: 'contains',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
  any_of: 'is any of',
  none_of: 'is none of',
  eq: 'is',
  ne: 'is not',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  between: 'is between',
  before: 'is before',
  after: 'is on or after',
  within_last: 'in the last',
  within_next: 'in the next',
  not_within_last: 'not in the last',
};

export const operatorLabel = (op: string): string => OPERATOR_LABELS[op] ?? op;

const SavedConditions = createContext<{
  conditions: SegmentCondition[];
  labels: Record<string, string>;
  phoneCards: boolean;
}>({ conditions: [], labels: {}, phoneCards: false });

function conditionValue(
  value: SegmentConditionValue | undefined,
  labels: Record<string, string>,
): string {
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => labels[String(v)] ?? String(v)).join(', ');
  if (typeof value === 'object') return String(value.days);
  return labels[String(value)] ?? String(value);
}

export function InvalidFilterNotice({ onRemove }: { onRemove: () => void }) {
  return (
    <ErrorLine className="px-4 py-2 md:px-6">
      Couldn’t apply the advanced filter in this link. Only the other filters apply.{' '}
      <button
        type="button"
        className="font-medium text-accent-text hover:underline"
        onClick={onRemove}
      >
        Remove invalid filter
      </button>
    </ErrorLine>
  );
}

export function FilterBuilder({
  savedFilter,
  referenceLabels = {},
  root,
  fields,
  onChange,
  error,
  audience = false,
}: {
  savedFilter?: SegmentFilter | undefined;
  referenceLabels?: Record<string, string>;
  audience?: boolean;
  error?: string | undefined;
  root: BuilderNode;
  fields: readonly SegmentFieldDescriptor[];
  onChange: (next: BuilderNode) => void;
}) {
  return (
    <SavedConditions.Provider
      value={{
        conditions: conditionsOf(savedFilter),
        labels: referenceLabels,
        phoneCards: audience,
      }}
    >
      <Group
        audience={audience}
        node={root}
        count={conditionsOf(toFilter(root) ?? undefined).length}
        path=""
        error={error}
        fields={fields}
        depth={0}
        budget={FILTER_DEPTH_LIMIT}
        canChange={(next) => next === null || wireDepth(next) <= FILTER_DEPTH_LIMIT}
        onChange={(next) => onChange(next ?? emptyGroup('all'))}
      />
    </SavedConditions.Provider>
  );
}

/**
 * The server joins problems with `; `, each led by its path
 * (`packages/core/src/segment-filter.ts` builds `${path}: ${message}`). Split
 * them before matching so each row gets only its own problems. Match a path
 * exactly and by prefix so `all[1]` and `all[1].field` both identify the row.
 */
function problemFor(error: string | undefined, path: string | undefined): string | undefined {
  if (!error || !path) return undefined;
  const mine = filterProblems(error).filter((problem) => problemIsAbout(problem, path));
  return mine.length > 0 ? mine.map(withoutPath).join(' ') : undefined;
}

const problemIsAbout = (problem: string, path: string) =>
  problem === path || problem.startsWith(`${path}.`) || problem.startsWith(`${path}:`);

/**
 * The server's problems in the builder's coordinates. A save names paths under
 * its body (`definition.filter.all[3]…`), while a preview uses the filter
 * (`all[3]…`). Remove the prefix so both highlight the right row.
 */
export function filterProblems(error: string | undefined): string[] {
  if (!error) return [];
  return error
    .split('; ')
    .map((problem) => problem.replace(/^(definition\.)?filter\./, ''))
    .filter((problem) => problem !== '');
}

/**
 * What a row says about itself. The row already identifies the location, so
 * omit the path and explain common validation problems in words.
 */
export function withoutPath(problem: string): string {
  const message = problem.replace(/^[A-Za-z_.()]*(\[[0-9]+\])?[A-Za-z0-9_.[\]]*:\s*/, '');
  const tag = /^unknown tag "(.*)"$/.exec(message);
  if (tag) return `There’s no tag called “${tag[1]}”. Choose one this workspace has.`;
  const segment = /^unknown segment "(.*)"$/.exec(message);
  if (segment) return `There’s no segment called “${segment[1]}”. Choose one this workspace has.`;
  const big = /^Too big: expected number to be <=?\s*([0-9]+)$/.exec(message);
  if (big)
    return `That’s too large: the most this takes is ${Number(big[1]).toLocaleString('en')}.`;
  const small = /^Too small: expected number to be >=?\s*([0-9]+)$/.exec(message);
  if (small)
    return `That’s too small: the least this takes is ${Number(small[1]).toLocaleString('en')}.`;
  return message.charAt(0).toUpperCase() + message.slice(1);
}

/**
 * Empty groups disappear on the wire. Count only emitted children so a server
 * path still names the right row after an unfinished group.
 */
function wireChildPaths(node: Extract<BuilderNode, { kind: 'group' }>, path: string): string[] {
  const emitted = node.children.filter((child) => toFilter(child) !== null);
  const prefix = path ? `${path}.` : '';
  if (node.match === 'none' && groupCost({ ...node, children: emitted }) === 1)
    return node.children.map(() => `${prefix}not`);
  const operator = node.match === 'none' ? 'not.any' : node.match;
  let wireIndex = 0;
  return node.children.map((child) => {
    const childPath = `${prefix}${operator}[${wireIndex}]`;
    if (child === emitted[wireIndex]) wireIndex++;
    return childPath;
  });
}

function conditionPaths(node: BuilderNode, path = ''): string[] {
  if (node.kind !== 'group') return [path];
  const paths = wireChildPaths(node, path);
  return node.children.flatMap((child, index) => conditionPaths(child, paths[index] ?? ''));
}

/**
 * The part of a server answer no condition row shows, for a caller that has to
 * say the rest itself. A second alert repeating what a row already says reads
 * as a second problem.
 */
export function problemsOffTheRows(error: string | undefined, root: BuilderNode) {
  if (!error) return undefined;
  const paths = conditionPaths(root);
  const left = filterProblems(error).filter(
    (problem) => !paths.some((path) => problemIsAbout(problem, path)),
  );
  return left.length > 0 ? left.join('; ') : undefined;
}

/** Whether any row of this tree owns one of the server's problems. */
export function problemsOnTheRows(error: string | undefined, root: BuilderNode): boolean {
  const paths = conditionPaths(root);
  return filterProblems(error).some((problem) =>
    paths.some((path) => problemIsAbout(problem, path)),
  );
}

function Group({
  node,
  fields,
  depth,
  budget,
  count,
  path,
  error,
  canChange,
  onChange: emit,
  audience = false,
}: {
  audience?: boolean;
  count: number;
  path: string;
  error?: string | undefined;
  node: BuilderNode;
  fields: readonly SegmentFieldDescriptor[];
  depth: number;
  /**
   * Wire levels this node and everything under it may occupy.
   *
   * Used for the displayed level. Structural edits use `canChange`: changing
   * this group's children can change an ancestor's direct negation cost too.
   */
  budget: number;
  /** Validate this proposed replacement in the context of the whole tree. */
  canChange: (next: BuilderNode | null) => boolean;
  onChange: (next: BuilderNode | null) => void;
}) {
  const phone = usePhone();
  if (node.kind !== 'group') return null;
  const onChange = (next: BuilderNode | null) => {
    if (canChange(next)) emit(next);
  };
  const set = (patch: Partial<Extract<BuilderNode, { kind: 'group' }>>) =>
    onChange({ ...node, ...patch });

  const childBudget = budget - groupCost(node);
  // Empty groups reserve room for their first condition. Both additions can
  // also expand a direct negation at any ancestor, so test the whole proposal.
  const canNest = canChange(appendTo(node, node.id, emptyGroup('any')));
  const firstField = fields[0];
  const canAddCondition =
    firstField !== undefined &&
    canChange(
      appendTo(node, node.id, {
        kind: 'condition',
        id: 'proposed-condition',
        condition: conditionFor(firstField),
      }),
    );

  const childPaths = wireChildPaths(node, path);
  if (audience && depth === 0) {
    const renderChild = (child: BuilderNode) => {
      const index = node.children.indexOf(child);
      return child.kind === 'group' ? (
        <Group
          audience={audience}
          key={child.id}
          node={child}
          count={count}
          error={error}
          path={childPaths[index] ?? ''}
          fields={fields}
          depth={depth + 1}
          budget={childBudget}
          canChange={(next) => canChange(replaceNode(node, child.id, next))}
          onChange={(next) => {
            const updated = replaceNode(node, child.id, next);
            if (updated) onChange(updated);
          }}
        />
      ) : (
        <Condition
          compact
          key={child.id}
          condition={child.condition}
          error={problemFor(error, childPaths[index])}
          errorId={`condition-error-${child.id}`}
          fields={fields}
          onChange={(condition) => {
            const updated = replaceNode(node, child.id, { ...child, condition });
            if (updated) onChange(updated);
          }}
          onRemove={() => {
            const updated = replaceNode(node, child.id, null);
            if (updated) onChange(updated);
          }}
        />
      );
    };
    return (
      <div data-testid="filter-root" className="flex flex-col gap-4">
        {phone && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-section-m font-semibold">Members who match</h3>
            <Segmented
              label="How these conditions combine"
              value={node.match}
              options={MATCHES.filter((m) => canChange({ ...node, match: m.value })).map((m) => ({
                value: m.value,
                label: m.value === 'all' ? 'All' : m.value === 'any' ? 'Any' : 'None',
              }))}
              onChange={(match) => set({ match })}
            />
          </div>
        )}
        <div className="hidden md:flex items-center gap-2 text-base text-muted">
          <span className="mr-2 text-base font-semibold text-ink">Conditions</span>
          <span>Match</span>
          <Select
            aria-label="How these conditions combine"
            value={node.match}
            onChange={(e) => set({ match: e.target.value as MatchKind })}
          >
            {MATCHES.map((m) => (
              <option
                key={m.value}
                value={m.value}
                disabled={m.value !== node.match && !canChange({ ...node, match: m.value })}
              >
                {m.value}
              </option>
            ))}
          </Select>
          <span>of these</span>
          <span className="grow" />
          <Tooltip
            content="Up to 50 conditions, nested at most four groups deep."
            docsHref={docsUrl('segments/filters', 'limits')}
          >
            <span className={cx('font-mono text-cap', count >= 50 && 'text-danger')}>
              {count} of 50
            </span>
          </Tooltip>
        </div>
        {(['contact', 'activity'] as const).map((group) => {
          const activity = group === 'activity';
          const children = node.children.filter(
            (child) =>
              child.kind === 'condition' &&
              child.condition.field.startsWith('activity.') === activity,
          );
          const choices = fields.filter((field) => (field.group === 'activity') === activity);
          return (
            <section
              key={group}
              className="flex flex-col gap-2 md:border-t md:border-rule md:pt-3"
              aria-label={activity ? "What they've done" : 'Who they are'}
            >
              <h3 className="hidden md:block text-row font-semibold text-ink">
                <Tooltip
                  content={
                    activity
                      ? 'Activity by source, type and time window.'
                      : 'Who the person is: identity, accounts, organization and tags.'
                  }
                  docsHref={
                    activity
                      ? docsUrl('segments/filters', 'activity')
                      : docsUrl('segments/filters', 'contacts')
                  }
                >
                  {activity ? "What they've done" : 'Who they are'}
                </Tooltip>
              </h3>
              {children.map((child, index) => (
                <div key={child.id} className="contents">
                  {phone &&
                    (index > 0 ||
                      (activity &&
                        node.children.some(
                          (c) =>
                            c.kind === 'condition' && !c.condition.field.startsWith('activity.'),
                        ))) && (
                      <span className="pl-3 text-base text-muted">
                        {node.match === 'any' ? 'or' : node.match === 'none' ? 'nor' : 'and'}
                      </span>
                    )}
                  {renderChild(child)}
                </div>
              ))}
              <div
                className={
                  children.length
                    ? 'hidden md:block'
                    : 'hidden md:block rounded-control border border-dashed border-input-rule p-2'
                }
              >
                <FieldPicker
                  label={children.length ? '+ Condition' : '+ Add'}
                  ariaLabel={activity ? 'Add activity condition' : '+ Condition'}
                  fields={choices}
                  disabled={count >= 50 || !canAddCondition}
                  onPick={(field) =>
                    onChange(
                      appendTo(node, node.id, {
                        kind: 'condition',
                        id: nodeId(),
                        condition: conditionFor(field),
                      }),
                    )
                  }
                />
              </div>
            </section>
          );
        })}
        {node.children.filter((child) => child.kind === 'group').map(renderChild)}
        {phone && (
          <div className="rounded-sheet border border-dashed border-input-rule p-2 [&_button]:border-0 [&_button]:text-accent-text">
            <FieldPicker
              label="+ Add a condition"
              fields={fields}
              disabled={count >= 50 || !canAddCondition}
              onPick={(field) =>
                onChange(
                  appendTo(node, node.id, {
                    kind: 'condition',
                    id: nodeId(),
                    condition: conditionFor(field),
                  }),
                )
              }
            />
          </div>
        )}
        <button
          type="button"
          aria-label="+ Group"
          disabled={!canNest || count >= 50}
          className="self-start text-base text-muted disabled:opacity-45"
          onClick={() => onChange(appendTo(node, node.id, emptyGroup('any')))}
        >
          + Group <span className="text-fine">(any of / none of)</span>
        </button>
      </div>
    );
  }
  return (
    <div
      className={cx(
        'flex min-w-0 flex-col gap-2 rounded-panel border border-rule p-3',
        depth > 0 && 'ml-6 bg-panel',
      )}
      data-testid={depth === 0 ? 'filter-root' : 'filter-group'}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="How these conditions combine"
          value={node.match}
          onChange={(e) => set({ match: e.target.value as MatchKind })}
          className="w-full"
        >
          {MATCHES.map((m) => (
            <option
              key={m.value}
              value={m.value}
              disabled={m.value !== node.match && !canChange({ ...node, match: m.value })}
            >
              {m.label}
            </option>
          ))}
        </Select>
        <span className="text-fine text-muted">of these</span>
        <Tooltip
          content={
            groupCost(node) === 2
              ? 'Match none uses two levels of the four-level nesting limit.'
              : 'Up to 50 conditions, nested at most four groups deep.'
          }
          docsHref={docsUrl('segments/filters', 'limits')}
        >
          <span className="text-cap text-muted">
            {depth > 0
              ? `level ${FILTER_DEPTH_LIMIT - budget + 1} of ${FILTER_DEPTH_LIMIT}`
              : `${count} of 50 conditions`}
          </span>
        </Tooltip>
        <div className="grow" />
        {depth > 0 && (
          <button
            type="button"
            onClick={() => onChange(null)}
            aria-label="Remove this group"
            className="text-base text-muted hover:text-ink"
          >
            ×
          </button>
        )}
      </div>

      {node.children.length === 0 && (
        <p className="px-1 text-fine text-muted">No conditions yet.</p>
      )}

      <div className="flex flex-col gap-2">
        {node.children.map((child, index) =>
          child.kind === 'group' ? (
            <Group
              audience={audience}
              key={child.id}
              node={child}
              count={count}
              error={error}
              path={childPaths[index] ?? ''}
              fields={fields}
              depth={depth + 1}
              budget={childBudget}
              canChange={(next) => canChange(replaceNode(node, child.id, next))}
              onChange={(next) => {
                const updated = replaceNode(node, child.id, next);
                if (updated !== null) onChange(updated);
              }}
            />
          ) : (
            <Condition
              stacked={audience}
              key={child.id}
              condition={child.condition}
              error={problemFor(error, childPaths[index])}
              errorId={`condition-error-${child.id}`}
              fields={fields}
              onChange={(condition) => {
                const updated = replaceNode(node, child.id, {
                  kind: 'condition',
                  id: child.id,
                  condition,
                });
                if (updated !== null) onChange(updated);
              }}
              onRemove={() => {
                const updated = replaceNode(node, child.id, null);
                if (updated !== null) onChange(updated);
              }}
            />
          ),
        )}
      </div>

      <div className="flex items-center gap-2">
        <FieldPicker
          disabled={count >= 50 || !canAddCondition}
          fields={fields}
          onPick={(field) =>
            onChange(
              appendTo(node, node.id, {
                kind: 'condition',
                id: nodeId(),
                condition: conditionFor(field),
              }),
            )
          }
        />
        {canNest && (
          <Control onClick={() => onChange(appendTo(node, node.id, emptyGroup('any')))}>
            + Group
          </Control>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

function Condition({
  condition,
  fields,
  onChange,
  onRemove,
  error,
  errorId,
  compact = false,
  stacked = false,
}: {
  compact?: boolean;
  stacked?: boolean;
  error?: string | undefined;
  errorId: string;
  condition: SegmentCondition;
  fields: readonly SegmentFieldDescriptor[];
  onChange: (next: SegmentCondition) => void;
  onRemove: () => void;
}) {
  const phone = usePhone();
  const [editing, setEditing] = useState(false);
  const saved = useContext(SavedConditions).conditions.filter((c) => c.field === condition.field);
  const previous = saved.length === 1 ? saved[0] : undefined;
  const { labels, phoneCards } = useContext(SavedConditions);
  const collapsed = phone && phoneCards && !editing && !error;
  const savedLabel = labels[condition.field];
  const field =
    fields.find((f) => f.id === condition.field) ??
    (savedLabel && customFieldName(condition.field)
      ? fields.find((f) => f.id === `contact.custom.${savedLabel}`)
      : undefined);
  const operators = field?.operators ?? [condition.op];
  const label = field?.label ?? savedLabel ?? customFieldName(condition.field) ?? condition.field;
  const showsWhere = condition.field.startsWith('activity.');

  return (
    <div
      className={cx(
        'min-w-0 gap-2 bg-ground',
        phoneCards && 'max-md:[&_input]:max-w-full max-md:[&_select]:max-w-full',
        stacked
          ? 'flex flex-col items-stretch rounded-control border border-rule px-2.5 py-2'
          : compact
            ? phoneCards
              ? 'relative grid items-center grid-cols-1 rounded-sheet border border-rule p-3 md:rounded-none md:border-0 md:p-0 md:grid-cols-[minmax(140px,220px)_minmax(120px,160px)_minmax(80px,1fr)_28px]'
              : 'grid items-center grid-cols-[minmax(140px,220px)_minmax(120px,160px)_minmax(80px,1fr)_28px]'
            : phoneCards
              ? 'relative grid items-center grid-cols-1 md:grid-cols-[220px_160px_minmax(160px,1fr)_28px] rounded-control border border-rule px-2.5 py-2'
              : 'grid items-center grid-cols-[220px_160px_minmax(160px,1fr)_28px] rounded-control border border-rule px-2.5 py-2',
      )}
      data-testid="condition-row"
    >
      {collapsed && (
        <button
          type="button"
          aria-label={`Edit condition: ${label}`}
          onClick={() => setEditing(true)}
          className="col-span-full min-h-7 pr-7 text-left text-title"
        >
          <span className="text-muted">{label}</span> <span>{operatorLabel(condition.op)}</span>{' '}
          <strong>
            {conditionValue(condition.value, labels)}
            {isDayWindow(condition.op) ? ' days' : ''}
          </strong>
          {condition.where && (
            <span className="block text-fine text-muted">
              {describeFilter(condition, fields, 0, labels)}
            </span>
          )}
          {previous && JSON.stringify(previous.value) !== JSON.stringify(condition.value) && (
            <span className="ml-1 text-base text-accent-text">
              was {conditionValue(previous.value, labels)}
            </span>
          )}
        </button>
      )}
      <div className={collapsed ? 'hidden' : 'contents'}>
        <FieldPicker
          fields={fields}
          label={label}
          error={error}
          errorId={errorId}
          onPick={(next) => onChange(conditionFor(next))}
        />
        <Select
          aria-label={`Operator for ${label}`}
          value={condition.op}
          onChange={(e) => {
            const op = e.target.value as SegmentCondition['op'];
            const next: SegmentCondition = { field: condition.field, op };
            const value =
              field === undefined ? undefined : defaultValueFor(field, op, condition.value);
            if (takesValue(op) && value !== undefined) next.value = value;
            if (condition.where !== undefined) next.where = condition.where;
            onChange(next);
          }}
          className="w-full"
        >
          {operators.map((op) => (
            <option key={op} value={op}>
              {operatorLabel(op)}
            </option>
          ))}
        </Select>
        <div
          className={
            condition.op === 'any_of' || condition.op === 'none_of' ? 'contents' : 'min-w-0'
          }
        >
          {takesValue(condition.op) && field !== undefined && (
            <Value
              field={field}
              condition={condition}
              onChange={(value) => onChange({ ...condition, value })}
            />
          )}
        </div>
      </div>
      {phone && phoneCards && !collapsed && (
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-base text-accent-text"
        >
          Done
        </button>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove condition: ${label}`}
        className={cx(
          phoneCards
            ? 'max-md:absolute max-md:right-2 max-md:top-2 max-md:p-1 md:col-start-4 md:row-start-1 shrink-0 text-base text-muted hover:text-ink'
            : 'col-start-4 row-start-1 shrink-0 text-base text-muted hover:text-ink',
          stacked && 'w-7 self-end',
        )}
      >
        ×
      </button>
      {error && (
        <ErrorLine id={errorId} className="col-span-full">
          {error}
        </ErrorLine>
      )}
      {showsWhere && !collapsed && (
        <Where
          where={condition.where}
          onChange={(where) => {
            const next: SegmentCondition = { field: condition.field, op: condition.op };
            if (condition.value !== undefined) next.value = condition.value;
            if (where !== undefined) next.where = where;
            onChange(next);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The value, by type
// ---------------------------------------------------------------------------

/**
 * A number box that can be emptied while somebody types a new number. Writing
 * a fallback back into the box would put its digits in front of the ones they
 * type: clearing "30" and typing "45" has to give 45, not 145. The filter
 * keeps the last whole number until there is another, and leaving the box
 * shows it again.
 */
function NumberInput({
  value,
  days = false,
  onClear,
  onNumber,
  ...rest
}: {
  value: number | undefined;
  days?: boolean;
  placeholder?: string;
  onClear?: () => void;
  onNumber: (value: number) => void;
  'aria-label': string;
  className?: string;
}) {
  const [typed, setTyped] = useState<string>();
  return (
    <TextInput
      {...rest}
      type="number"
      min={days ? 1 : undefined}
      max={days ? MAX_WITHIN_DAYS : undefined}
      step={days ? 1 : 'any'}
      value={typed ?? value ?? ''}
      onChange={(e) => {
        const next = e.target.value;
        setTyped(next);
        if (next === '' && !e.target.validity.badInput) onClear?.();
        const number = Number(next);
        if (
          next.trim() !== '' &&
          Number.isFinite(number) &&
          (!days || (Number.isInteger(number) && number >= 1 && number <= MAX_WITHIN_DAYS))
        )
          onNumber(number);
      }}
      onBlur={() => setTyped(undefined)}
    />
  );
}

function Value({
  field,
  condition,
  onChange,
}: {
  field: SegmentFieldDescriptor;
  condition: SegmentCondition;
  onChange: (value: SegmentConditionValue) => void;
}) {
  const { op, value } = condition;
  const label = `Value for ${field.label}`;

  if (isDayWindow(op)) {
    const { days } = dayWindowValue(value);
    return (
      <span className="inline-flex items-center gap-1.5">
        <NumberInput
          days
          aria-label={label}
          value={days}
          onNumber={(next) => onChange({ days: next })}
          className="w-20"
        />
        <span className="text-base text-muted">days</span>
      </span>
    );
  }

  if (op === 'between') {
    const pair = Array.isArray(value) && value.length === 2 ? (value as [number, number]) : [0, 0];
    return (
      <span className="inline-flex items-center gap-1.5">
        <NumberInput
          aria-label={`${label}, from`}
          value={Number(pair[0])}
          onNumber={(next) => onChange([next, Number(pair[1])])}
          className="w-20"
        />
        <span className="text-base text-muted">and</span>
        <NumberInput
          aria-label={`${label}, to`}
          value={Number(pair[1])}
          onNumber={(next) => onChange([Number(pair[0]), next])}
          className="w-20"
        />
      </span>
    );
  }

  if (op === 'before' || op === 'after') {
    return (
      <DateFilterInput
        aria-label={label}
        value={typeof value === 'string' ? filterDateInput(value) : ''}
        // A cleared box is '' — an unfinished condition — not a date to parse.
        onChange={(day) => onChange(day ? `${day}T00:00:00.000Z` : '')}
      />
    );
  }

  if (op === 'any_of' || op === 'none_of') {
    return (
      <ManyValues
        field={field}
        value={Array.isArray(value) ? (value as string[]) : []}
        onChange={onChange}
      />
    );
  }

  if (field.type === 'boolean') {
    // The API also stores a custom field's words, such as `no`. A value that is
    // neither needs a visible choice: shown as `true` it could not be picked.
    const flag = typeof value === 'string' ? customBooleanValue(value) : value !== false;
    return (
      <Select
        aria-label={label}
        value={flag === undefined ? '' : String(flag)}
        onChange={(e) => onChange(e.target.value === 'true')}
      >
        {flag === undefined && (
          <option value="" disabled>
            Choose true or false
          </option>
        )}
        <option value="true">true</option>
        <option value="false">false</option>
      </Select>
    );
  }

  if (field.type === 'number') {
    return (
      <NumberInput
        aria-label={label}
        value={typeof value === 'number' ? value : 0}
        onNumber={onChange}
        className="w-24"
      />
    );
  }

  return (
    <TextInput
      type="text"
      aria-label={label}
      value={typeof value === 'string' ? value : ''}
      placeholder={exampleHint(field) ?? (field.type === 'text' ? 'value' : '')}
      onChange={(e) => onChange(e.target.value)}
      className="w-full min-w-0"
    />
  );
}

const ORGANISATION_KINDS: Record<string, string> = {
  email_domain: 'Email domain',
  github_org: 'GitHub organization',
};

/**
 * `any_of` / `none_of`: a set of chips, plus whatever the workspace can offer
 * as a suggestion.
 *
 * The enum fields carry their own `values` and become a picker. The two `list`
 * fields do not — tags and segments are the workspace's own rows — so they are
 * fetched, and a free-text box stays beside the suggestions because a tag can be
 * named by id as well as by name and a segment that has just been created is
 * not in a cache yet.
 */
function ManyValues({
  field,
  value,
  onChange,
}: {
  field: SegmentFieldDescriptor;
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const wantsTags = field.id === 'contact.tags' || field.id === 'organisation.tags';
  const wantsSegments = field.id === 'contact.segments';
  /*
   * Suggest organisations as the operator types: keys such as `domain:acme.io`
   * are hard to know by heart. Keep a text box because a workspace can have
   * thousands of organisations and accepts ids as well as keys, with the
   * server's search narrowed by the typed text.
   */
  const wantsOrganisations = field.id === 'organisation.key';
  const [organisationQuery, setOrganisationQuery] = useState('');
  useEffect(() => {
    if (!wantsOrganisations) return;
    const timer = setTimeout(() => setOrganisationQuery(draft.trim()), 250);
    return () => clearTimeout(timer);
  }, [draft, wantsOrganisations]);
  // Load every page: with suggestions the control is a select, so tags beyond
  // the first page must be available too.
  const tags = useAllTags();
  const segments = useSegments();
  const organisations = useOrganisations(
    { query: organisationQuery === '' ? undefined : organisationQuery, sort: 'members' },
    wantsOrganisations,
  );
  const organisationOptions = wantsOrganisations
    ? (organisations.data?.pages[0]?.organisations ?? []).map((o) => ({
        key: o.key ?? o.id,
        name: o.name ?? o.id,
      }))
    : [];
  const listId = useId();
  const options = useMemo(() => {
    if (field.values !== undefined) return field.values;
    if (wantsTags) return (tags.data ?? []).map((t) => t.id);
    if (wantsSegments) return (segments.data?.segments ?? []).map((s) => s.id);
    return [];
  }, [field.values, wantsTags, wantsSegments, tags.data, segments.data]);

  const label = (v: string) =>
    (wantsTags
      ? tags.data?.find((t) => t.id === v)?.name
      : wantsSegments
        ? segments.data?.segments.find((s) => s.id === v)?.name
        : field.id === 'contact.sources'
          ? sourceName(v)
          : field.id === 'organisation.kind'
            ? ORGANISATION_KINDS[v]
            : undefined) ?? v;

  const add = (v: string) => {
    const trimmed = v.trim();
    if (trimmed === '' || value.includes(trimmed)) return;
    // Free text searches by company name; only a selected key or a complete
    // reference belongs in the saved filter. A partial name matches no key.
    if (
      wantsOrganisations &&
      !organisationOptions.some((o) => o.key === trimmed) &&
      !/^(?:(?:domain|github):[^\s:]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(trimmed)
    )
      return;
    onChange([...value, trimmed]);
  };

  return (
    <span className="contents">
      {wantsOrganisations ? (
        <>
          <TextInput
            type="text"
            list={listId}
            aria-label={`Add a value for ${field.label}`}
            value={draft}
            placeholder="type to search"
            onChange={(e) => {
              // Picking a suggestion is a whole key arriving at once: add it.
              const typed = e.target.value;
              if (organisationOptions.some((o) => o.key === typed)) {
                add(typed);
                setDraft('');
              } else setDraft(typed);
            }}
            onBlur={() => {
              add(draft);
              setDraft('');
            }}
            onKeyDown={(e) => {
              if (!isEnter(e)) return;
              e.preventDefault();
              add(draft);
              setDraft('');
            }}
            className="w-[200px] max-w-full"
          />
          <datalist id={listId} data-testid={`suggestions-${field.id}`}>
            {organisationOptions
              .filter((o) => !value.includes(o.key))
              .map((o) => (
                <option key={o.key} value={o.key} label={o.name} />
              ))}
          </datalist>
        </>
      ) : options.length > 0 ? (
        <Select
          aria-label={`Add a value for ${field.label}`}
          value=""
          onChange={(e) => {
            add(e.target.value);
            e.target.value = '';
          }}
          // Constrain the select: its longest option must not push it over the
          // preview beside it.
          className="w-[112px] max-w-full"
        >
          <option value="">Add</option>
          {options
            .filter((o) => !value.includes(o))
            .map((o) => (
              <option key={o} value={o}>
                {label(o)}
              </option>
            ))}
        </Select>
      ) : (
        /*
         * The empty value row.
         *
         * A field with no suggestions — tags on a workspace that has none yet, a
         * custom field — starts the operator with an empty list, which the
         * language refuses. So there is always a box to type in, and what is
         * typed is kept on the way out as well as on Enter: a value somebody
         * typed and then clicked away from is a value they meant, and losing it
         * silently is worse than either.
         */
        <TextInput
          type="text"
          aria-label={`Add a value for ${field.label}`}
          value={draft}
          placeholder={exampleHint(field) ?? 'add a value'}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            add(draft);
            setDraft('');
          }}
          onKeyDown={(e) => {
            if (!isEnter(e)) return;
            e.preventDefault();
            add(draft);
            setDraft('');
          }}
          className="w-[160px] max-w-full"
        />
      )}
      {value.length > 0 && (
        <span className="col-span-full flex w-full flex-wrap gap-1.5">
          {value.map((v) => (
            <Tag key={v} onRemove={() => onChange(value.filter((x) => x !== v))}>
              {label(v)}
            </Tag>
          ))}
        </span>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// `where`, on the row
// ---------------------------------------------------------------------------

/** "issue, pull_request" as the list the clause holds. */
const parseTypes = (text: string) =>
  text
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');

function Where({
  where,
  onChange,
}: {
  where: ActivityWhere | undefined;
  onChange: (next: ActivityWhere | undefined) => void;
}) {
  const w = where ?? {};
  const connections = useConnections();
  const sources = connectedSources(
    (connections.data?.connections ?? []).filter((c) => c.status === 'active'),
  );
  if (w.source && !sources.some((s) => s.value === w.source)) {
    sources.push({ value: w.source, label: sourceName(w.source) });
  }
  /*
   * The types box keeps its draft text so parsing does not discard a trailing
   * comma before the next type is entered. It follows the clause only when the
   * clause says something else.
   */
  const [typesText, setTypesText] = useState((w.types ?? []).join(', '));
  const typesKey = (w.types ?? []).join(',');
  useEffect(() => {
    setTypesText((current) =>
      parseTypes(current).join(',') === typesKey ? current : typesKey.split(',').join(', '),
    );
  }, [typesKey]);
  /*
   * Every key is optional *and* may be handed `undefined` to clear it, which
   * under `exactOptionalPropertyTypes` are two different things. The patch type
   * says so; the loop below is what turns "cleared" back into "absent", because
   * `{source: undefined}` on the wire is a key `ActivityWhere.strict()` rejects.
   */
  const set = (patch: { [K in keyof ActivityWhere]?: ActivityWhere[K] | undefined }) => {
    const merged: Record<string, unknown> = { ...w, ...patch };
    for (const [key, value] of Object.entries(merged)) {
      if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
        delete merged[key];
      }
    }
    const next = merged as ActivityWhere;
    /*
     * Emptied is absent, including for `activity.count`. Sending `{}` would
     * produce a request to remove the empty `where`, even though that field
     * requires one. Omitting it produces the actionable error: `activity.count`
     * needs a `where` saying what to count.
     */
    onChange(Object.keys(merged).length === 0 ? undefined : next);
  };

  return (
    <div className="col-span-full flex w-full flex-wrap items-center gap-2 border-t border-rule pt-2 pl-1">
      <span className="text-fine text-muted">counting</span>
      <Select
        aria-label="Activity source"
        value={w.source ?? ''}
        onChange={(e) =>
          set({
            source: e.target.value === '' ? undefined : (e.target.value as ActivityWhere['source']),
          })
        }
      >
        <option value="">any source</option>
        {sources.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </Select>
      <TextInput
        type="text"
        aria-label="Activity types"
        placeholder="any type"
        value={typesText}
        onChange={(e) => {
          setTypesText(e.target.value);
          set({ types: parseTypes(e.target.value) });
        }}
        className="w-[180px]"
      />
      <TextInput
        type="text"
        aria-label="Activity channel"
        placeholder="any channel"
        value={w.channel ?? ''}
        onChange={(e) => set({ channel: e.target.value })}
        className="w-[150px]"
      />
      <span className="inline-flex items-center gap-1.5">
        <span className="text-fine text-muted">in the last</span>
        <NumberInput
          days
          aria-label="Activity window in days"
          placeholder="∞"
          value={w.within_last_days}
          onClear={() => set({ within_last_days: undefined })}
          onNumber={(within_last_days) => set({ within_last_days })}
          className="w-20"
        />
        <span className="text-fine text-muted">days</span>
      </span>
      <Checkbox
        label="still needs a reply"
        checked={w.needs_reply === true}
        onChange={(e) => set({ needs_reply: e.target.checked ? true : undefined })}
      />
      {/*
       * The documented "contribution only" (`is_contribution`) filter, which
       * Home's newcomers use. A saved `false` (lifecycle events only) is
       * CLI/API territory; it shows as unticked and is kept until changed.
       */}
      <Checkbox
        label="contributions only"
        checked={w.is_contribution === true}
        onChange={(e) => set({ is_contribution: e.target.checked ? true : undefined })}
      />
      {/*
       * Activity's "Started by the member": no reactions, stars, forks or
       * account events. With `activity.first_at` it is a first contribution,
       * which is how Home's See newcomers link opens Members.
       */}
      <Checkbox
        label="started by the member"
        checked={w.initiated_by_member === true}
        onChange={(e) => set({ initiated_by_member: e.target.checked ? true : undefined })}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The field picker
// ---------------------------------------------------------------------------

const PICKER_WIDTH = 660;

/**
 * The field picker: one search box over three named columns.
 *
 * The description is a `Tooltip` rather than a second line to keep the long
 * list compact. Search matches descriptions as well as labels, so somebody
 * looking for "headcount" finds `Employees` and can read why it is empty.
 */
export function FieldPicker({
  fields,
  onPick,
  label = '+ Condition',
  disabled = false,
  ariaLabel,
  error,
  errorId,
}: {
  fields: readonly SegmentFieldDescriptor[];
  onPick: (field: SegmentFieldDescriptor) => void;
  label?: string;
  disabled?: boolean;
  ariaLabel?: string;
  error?: string | undefined;
  errorId?: string | undefined;
}) {
  const { phoneCards } = useContext(SavedConditions);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const descriptions = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    // A search left behind would hide most of the fields the next time.
    setSearch('');
  };
  const position = usePopover(open, trigger, panel, close);
  const width = Math.min(PICKER_WIDTH, window.innerWidth - 16);
  const beside = roomBeside({ left: position.left, right: position.left + width });

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return fields.filter((f) => {
      // The template row is a shape, not a field: `contact.custom.<field>` is
      // how the vocabulary says "custom fields exist", and picking it would
      // make a condition on a field called `<field>`.
      if (f.id.endsWith('.<field>')) return false;
      if (q === '') return true;
      return `${f.label} ${f.id} ${f.description}`.toLowerCase().includes(q);
    });
  }, [fields, search]);
  // As drawn: one group after another, so Enter takes the first row on screen.
  const ordered = GROUP_ORDER.flatMap((group) => matches.filter((f) => f.group === group));
  const pick = (field: SegmentFieldDescriptor) => {
    onPick(field);
    close();
  };

  return (
    <div className="relative min-w-0">
      <Control
        ref={trigger}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        className={cx('max-w-full', label !== '+ Condition' && 'w-full', error && 'border-danger')}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {label}
      </Control>
      {open &&
        createPortal(
          <div
            ref={panel}
            role="dialog"
            aria-label="Choose a condition"
            style={{ ...position, width }}
            className="popover-enter floating fixed z-40 flex flex-col gap-2 rounded-panel bg-ground p-3"
          >
            <div className="flex items-center gap-2">
              <SearchInput
                autoFocus
                label="Search filters"
                placeholder="Search filters"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  // These keys belong to the input method until the word is chosen.
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Escape') close();
                  if (!isEnter(e)) return;
                  // The picker sits inside forms: Enter chooses, and never submits.
                  e.preventDefault();
                  const first = search.trim() && ordered[0];
                  if (first) pick(first);
                }}
                className="grow"
              />
              <button type="button" onClick={close} className="text-base text-muted hover:text-ink">
                Cancel
              </button>
            </div>
            <div
              className={cx(
                'grid min-h-0 grid-cols-3 gap-4 overflow-y-auto',
                phoneCards && 'max-md:grid-cols-1',
              )}
            >
              {/*
               * Show only the groups this picker offers, so a restricted picker
               * has no empty columns.
               */}
              {GROUP_ORDER.filter((group) => fields.some((f) => f.group === group)).map((group) => {
                const rows = matches.filter((f) => f.group === group);
                return (
                  <div key={group} className="flex min-w-0 flex-col gap-1">
                    <span className="border-b border-rule pb-1 text-fine text-muted">
                      {GROUP_LABELS[group]} · {rows.length}
                    </span>
                    {rows.length === 0 && (
                      <span className="py-1 text-fine text-muted">Nothing here.</span>
                    )}
                    {rows.map((f) => (
                      <Tooltip
                        key={f.id}
                        content={<InlineMarkdown>{f.description ?? f.label}</InlineMarkdown>}
                        list={panel}
                        dock={descriptions}
                      >
                        <button
                          type="button"
                          aria-label={f.label}
                          onClick={() => pick(f)}
                          className="truncate rounded-control px-1.5 py-1 text-left text-base text-ink hover:bg-wash"
                        >
                          <span>{f.label}</span>{' '}
                          <span
                            aria-hidden="true"
                            className="float-right font-mono text-cap text-muted"
                          >
                            {f.type}
                          </span>
                          {customFieldName(f.id) && (
                            <span
                              aria-hidden="true"
                              className="ml-1 rounded-chip border border-rule px-1 text-cap text-muted"
                            >
                              custom
                            </span>
                          )}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                );
              })}
            </div>
            {/*
             * With no room beside the picker, descriptions show here. The height
             * is fixed and a long one scrolls, so the options never move.
             * A phone has no pointer to open one, so it keeps no space.
             */}
            <div
              ref={descriptions}
              className={cx(
                'shrink-0',
                !beside &&
                  'h-16 overflow-y-auto border-t border-rule max-md:h-20 max-md:pointer-coarse:h-auto max-md:pointer-coarse:border-0',
              )}
            />
            <a
              href={docsUrl('segments')}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 self-start text-fine font-medium text-accent-text hover:underline"
            >
              About filter conditions →<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>,
          document.body,
        )}
    </div>
  );
}

/** The disclosure caret the sections use, so it is imported from one place. */
export const Caret = ChevronDown;

/** Labels are cosmetic: the builder and its saved tree retain their IDs. */
export function useFilterReferenceLabels(): Record<string, string> {
  const tags = useAllTags();
  const segments = useSegments();
  return useMemo(
    () =>
      Object.fromEntries([
        ...(tags.data ?? []).map((t) => [t.id, t.name]),
        ...(segments.data?.segments ?? []).map((s) => [s.id, s.name]),
      ]),
    [tags.data, segments.data],
  );
}
