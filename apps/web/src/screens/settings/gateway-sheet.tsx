/**
 * One gateway, in a sheet: the fields it may receive, a preview of a call
 * against that policy, and its connection settings. Also the "Add gateway"
 * form, which starts with no fields allowed.
 */
import { useIsMutating } from '@tanstack/react-query';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  type Gateway,
  type GatewayCreate,
  type GatewayPolicy,
  type GatewayPreview,
  type GatewayUpdate,
  useCreateGateway,
  useDeleteGateway,
  usePreviewResolution,
  useSetGatewayPolicy,
  useUpdateGateway,
} from '../../api/gateways.js';
import { useConnections } from '../../api/queries.js';
import { useSession } from '../../api/session.js';
import { type FieldGroup, fieldGroups, fieldLabel } from '../../lib/gateway-fields.js';
import { Confirm } from '../../ui/Confirm.js';
import { inputClass } from '../../ui/Field.js';
import { Segmented } from '../../ui/LogTable.js';
import { Overlay } from '../../ui/Overlay.js';
import { ChevronDown, Control, cx, SWITCH_KNOB, SWITCH_TRACK } from '../../ui/primitives.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { Tab as TabButton } from '../../ui/Tabs.js';
import { useToast } from '../../ui/Toast.js';
import { ProtectedActions, proposalKey } from '../ProtectedActions.js';
import { gatewayStatus, gatewayType, needsSignIn, useStartSignIn } from './gateway-helpers.js';
import { message } from './shared.js';

/**
 * The reviewed action mappings a "Datum action" gateway may name
 * (`packages/connectors/catalogue/actions/*.yaml`). A test keeps this list and
 * that directory in step.
 */
export const ACTION_MAPPINGS = [
  {
    id: 'hubspot-contacts',
    label: 'HubSpot: create contact',
    connectionKind: 'piece:hubspot',
    tools: ['create_contact'],
  },
] as const;

type AuthMode = Gateway['auth_mode'];
const AUTH_OPTIONS: { value: AuthMode; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'oauth2', label: 'OAuth' },
  { value: 'cimd', label: 'Client metadata' },
];

type Tab = 'access' | 'preview' | 'settings';

/** What a tab's form tells the sheet's one leave guard. */
interface GuardState {
  dirty: boolean;
  pending: boolean;
}
const CLEAN: GuardState = { dirty: false, pending: false };

/** Report a form's guard state to the sheet whenever it changes. */
function useReportGuard(onGuard: (state: GuardState) => void, dirty: boolean, pending: boolean) {
  useLayoutEffect(() => {
    onGuard({ dirty, pending });
  }, [onGuard, dirty, pending]);
  useLayoutEffect(() => () => onGuard(CLEAN), [onGuard]);
}

interface CustomField {
  key: string;
  name: string;
  agentVisible: boolean;
}

export function GatewaySheet({
  gateway,
  sources,
  customFields,
  onClose,
  onCreated,
}: {
  gateway: Gateway | undefined;
  sources: readonly string[];
  customFields: readonly CustomField[];
  onClose: () => void;
  onCreated: (gateway: Gateway) => void;
}) {
  if (gateway === undefined)
    return (
      <Overlay side title="Add gateway" onClose={onClose}>
        <AddGateway onClose={onClose} onCreated={onCreated} />
      </Overlay>
    );
  return (
    <Overlay side title={gateway.display_name} onClose={onClose}>
      <Existing
        key={gateway.id}
        gateway={gateway}
        sources={sources}
        customFields={customFields}
        onClose={onClose}
      />
    </Overlay>
  );
}

function Existing({
  gateway,
  sources,
  customFields,
  onClose,
}: {
  gateway: Gateway;
  sources: readonly string[];
  customFields: readonly CustomField[];
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>(needsSignIn(gateway) ? 'settings' : 'access');
  const [access, setAccess] = useState<GuardState>(CLEAN);
  const [settings, setSettings] = useState<GuardState>(CLEAN);
  const enabled = !!useSession().data?.workflows;
  const saved = gateway.policy.rules ?? NO_RULES;
  const [rules, setRules, clearSubmitted] = useRebasedDraft(saved, rebaseRules);
  const rulesDirty = enabled && !sameRules(rules, saved);
  const sending = useIsMutating({ mutationKey: proposalKey(gateway.id) }) > 0;
  // Closing waits for the guard to drop the unsaved edits of a deleted gateway.
  const [deleted, setDeleted] = useState(false);
  useEffect(() => {
    if (deleted) onClose();
  }, [deleted, onClose]);
  const status = gatewayStatus(gateway);
  return (
    <>
      <p className="-mt-3 flex items-center gap-1.5 text-fine text-muted">
        <span aria-hidden="true" className={cx('size-1.5 rounded-full', status.dot)} />
        {status.word} · {gatewayType(gateway)}
      </p>
      <fieldset className="m-0 -mx-6 flex h-[42px] shrink-0 items-stretch gap-5 border-0 border-b border-rule px-6 py-0">
        <legend className="sr-only">Gateway view</legend>
        {(
          [
            ['access', 'Data access'],
            ['preview', 'Preview'],
            ['settings', 'Settings'],
          ] as const
        ).map(([value, label]) => (
          <TabButton key={value} selected={tab === value} onClick={() => setTab(value)}>
            {label}
          </TabButton>
        ))}
      </fieldset>
      {/*
       * Data access and Settings stay mounted to keep their drafts across tabs.
       * They share one guard so closing opens at most one dialog. Preview and
       * Protected actions remount for fresh verdicts, reviews and tool lists.
       */}
      <SettingsLeaveGuard
        dirty={!deleted && (access.dirty || settings.dirty || rulesDirty)}
        pending={!deleted && (access.pending || settings.pending || (enabled && sending))}
      />
      {tab === 'access' && (
        <ProtectedActions
          gateway={gateway}
          enabled={enabled}
          rules={rules}
          setRules={setRules}
          dirty={rulesDirty}
          sending={sending}
          onSubmitted={clearSubmitted}
        />
      )}
      <div hidden={tab !== 'access'} className="contents">
        {gateway.policy.version !== 2 && (
          <DataAccess
            gateway={gateway}
            sources={sources}
            customFields={customFields}
            onClose={onClose}
            onGuard={setAccess}
          />
        )}
      </div>
      {tab === 'preview' && (
        <Preview
          gateway={gateway}
          customFields={customFields}
          onOpenAccess={() => setTab('access')}
        />
      )}
      <div hidden={tab !== 'settings'} className="contents">
        <Settings
          gateway={gateway}
          onClose={onClose}
          onGuard={setSettings}
          onDeleted={() => setDeleted(true)}
        />
      </div>
    </>
  );
}

function Footer({ note, children }: { note: ReactNode; children: ReactNode }) {
  return (
    <div className="sticky -bottom-6 -mx-6 mt-auto -mb-6 flex items-center justify-between gap-3 border-t border-rule bg-ground px-6 py-3">
      <span className="min-w-0 truncate text-fine text-muted">{note}</span>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function Section({
  title,
  description,
  aside,
  children,
}: {
  title: string;
  description?: string;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-base font-semibold text-ink">{title}</h3>
          {description && <p className="text-fine text-muted">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Switch({
  label,
  on,
  onChange,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={SWITCH_TRACK(on)}
    >
      <span aria-hidden="true" className={SWITCH_KNOB} />
    </button>
  );
}

function LimitRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-base text-ink">{title}</span>
        <span className="text-fine text-muted">{description}</span>
      </div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

// Rebase during render so React never commits a submit handler with stale grants.
function useRebasedDraft<T extends string | boolean | unknown[]>(
  saved: T,
  rebase: (saved: T, baseline: T, draft: T) => T,
) {
  const [state, setState] = useState({ saved, draft: saved, edit: 0 });
  if (saved !== state.saved) {
    setState({ ...state, saved, draft: rebase(saved, state.saved, state.draft) });
  }
  function update(next: T | ((draft: T) => T)) {
    setState((prev) => ({
      saved: prev.saved,
      draft: typeof next === 'function' ? next(prev.draft) : next,
      edit: prev.edit + 1,
    }));
  }
  // A refetch can change the baseline during a send. Only a later edit needs protecting.
  function clearSubmitted() {
    setState((prev) => (prev.edit === state.edit ? { ...prev, draft: prev.saved } : prev));
  }
  return [state.draft, update, clearSubmitted] as const;
}

function useDraft<T extends string | boolean>(
  saved: T,
  normalize: (value: T) => unknown = (v) => v,
) {
  return useRebasedDraft(saved, (next, baseline, draft) =>
    normalize(draft) === normalize(baseline) ? next : draft,
  );
}

const EMPTY_LIST: string[] = [];
function rebaseList(saved: string[], baseline: string[], draft: string[]) {
  const kept = saved.filter((item) => !baseline.includes(item) || draft.includes(item));
  const added = draft.filter((item) => !baseline.includes(item) && !saved.includes(item));
  return [...kept, ...added];
}

type Rules = NonNullable<GatewayPolicy['rules']>;
const NO_RULES: Rules = [];

function sameRules(a: Rules, b: Rules) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const byTool = new Map(b.map((r) => [r.tool, r]));
  return a.every((rule) => {
    const other = byTool.get(rule.tool);
    return (
      other?.fingerprint === rule.fingerprint &&
      Object.keys(rule.inputs).length === Object.keys(other.inputs).length &&
      Object.entries(rule.inputs).every(([path, fields]) =>
        sameList(fields, other.inputs[path] ?? []),
      )
    );
  });
}

function rebaseRules(saved: Rules, baseline: Rules, draft: Rules): Rules {
  if (sameRules(baseline, draft)) return saved;
  const before = new Map(baseline.map((r) => [r.tool, r]));
  const local = new Map(draft.map((r) => [r.tool, r]));
  // Start with today's tools and fingerprints. Editing an input never restores a revoked tool.
  const result = saved.flatMap((rule) => {
    const original = before.get(rule.tool);
    const edited = local.get(rule.tool);
    if (edited === original) return [rule];
    if (!edited) return [];
    const inputs = { ...rule.inputs };
    const prior = original?.inputs ?? {};
    for (const path of new Set([...Object.keys(prior), ...Object.keys(edited.inputs)])) {
      const fields = edited.inputs[path];
      if (sameList(prior[path] ?? [], fields ?? [])) continue;
      if (fields) inputs[path] = fields;
      else delete inputs[path];
    }
    return [{ ...rule, inputs }];
  });
  return result.concat(
    draft.filter((r) => !before.has(r.tool) && !saved.some((s) => s.tool === r.tool)),
  );
}

function DataAccess({
  gateway,
  sources,
  customFields,
  onClose,
  onGuard,
}: {
  gateway: Gateway;
  sources: readonly string[];
  customFields: readonly CustomField[];
  onClose: () => void;
  onGuard: (state: GuardState) => void;
}) {
  const policy = gateway.policy;
  const save = useSetGatewayPolicy(gateway.id);
  const toast = useToast();
  const [fields, setFields] = useRebasedDraft(policy.fields ?? EMPTY_LIST, rebaseList);
  const [onlyTools, setOnlyTools] = useDraft(policy.tools !== undefined);
  const [tools, setTools] = useRebasedDraft(policy.tools ?? EMPTY_LIST, rebaseList);
  const [embed, setEmbed] = useDraft(policy.embed ?? false);
  const [perCall, setPerCall] = useDraft(String(policy.max_members_per_call ?? 50), Number);
  const [planOver, setPlanOver] = useDraft(String(policy.require_plan_over ?? 10), Number);
  const [actOnly, setActOnly] = useDraft(policy.act_only ?? false);

  const groups = useMemo(
    () => fieldGroups(sources, customFields, fields),
    [sources, customFields, fields],
  );
  const total = groups.reduce((n, g) => n + g.options.length, 0);
  const perCallN = Number(perCall);
  const planOverN = Number(planOver);
  const valid =
    Number.isInteger(perCallN) &&
    perCallN >= 1 &&
    perCallN <= 1000 &&
    Number.isInteger(planOverN) &&
    planOverN >= 0 &&
    (!onlyTools || tools.length > 0);
  const { tools: _savedTools, ...rest } = policy;
  const next: GatewayPolicy = {
    ...rest,
    fields,
    embed,
    max_members_per_call: perCallN,
    require_plan_over: planOverN,
    act_only: actOnly,
    ...(onlyTools ? { tools } : {}),
  };
  const dirty =
    !sameList(fields, policy.fields ?? []) ||
    onlyTools !== (policy.tools !== undefined) ||
    (onlyTools && !sameList(tools, policy.tools ?? [])) ||
    embed !== (policy.embed ?? false) ||
    perCallN !== (policy.max_members_per_call ?? 50) ||
    planOverN !== (policy.require_plan_over ?? 10) ||
    actOnly !== (policy.act_only ?? false);

  useReportGuard(onGuard, dirty, save.isPending);

  const toggle = (field: string, on: boolean) =>
    setFields((prev) => (on ? [...new Set([...prev, field])] : prev.filter((f) => f !== field)));
  const summary = [
    `${fields.length} ${fields.length === 1 ? 'field' : 'fields'}`,
    onlyTools ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}` : 'all tools',
    ...(actOnly ? ['act only'] : []),
  ].join(' · ');

  return (
    <form
      className="flex grow flex-col gap-7"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || !dirty || save.isPending) return;
        save.mutate(next, {
          onSuccess: () => toast({ message: `Saved. ${summary}.` }),
          onError: (err) => toast({ message: message(err), tone: 'error' }),
        });
      }}
    >
      <Section
        title="Fields it may receive"
        description="Nothing is sent until you tick it."
        aside={
          <span className="shrink-0 text-fine text-muted">
            <span className="font-semibold text-ink tabular-nums">{fields.length}</span> of {total}{' '}
            allowed
          </span>
        }
      >
        <div className="flex flex-col gap-2">
          {groups.map((group) => (
            <FieldGroupCard key={group.id} group={group} selected={fields} onToggle={toggle} />
          ))}
        </div>
      </Section>

      <Section
        title="Tools"
        description="Which tools these fields may go to."
        aside={
          <Segmented
            label="Tools"
            value={onlyTools ? 'only' : 'all'}
            onChange={(v) => setOnlyTools(v === 'only')}
            options={[
              { value: 'all', label: 'All tools' },
              { value: 'only', label: 'Only these' },
            ]}
          />
        }
      >
        {onlyTools && <ToolChips tools={tools} onChange={setTools} />}
      </Section>

      <Section title="Limits">
        <div className="flex flex-col gap-4">
          <LimitRow
            title="References inside text"
            description="Also swap references found in free text, such as a note."
          >
            <Switch label="References inside text" on={embed} onChange={setEmbed} />
          </LimitRow>
          <LimitRow title="Members per call" description="Up to 1,000.">
            <input
              type="number"
              min={1}
              max={1000}
              aria-label="Members per call"
              value={perCall}
              onChange={(e) => setPerCall(e.target.value)}
              className={cx(inputClass, 'w-[96px] tabular-nums')}
            />
          </LimitRow>
          <LimitRow
            title="Ask for a reviewed plan over"
            description="Larger act runs wait until a person approves the plan. 0 means every run."
          >
            <span className="flex items-center gap-2 text-base text-muted">
              <input
                type="number"
                min={0}
                aria-label="Ask for a reviewed plan over"
                value={planOver}
                onChange={(e) => setPlanOver(e.target.value)}
                className={cx(inputClass, 'w-[72px] tabular-nums')}
              />
              members
            </span>
          </LimitRow>
          <LimitRow
            title="Only through act"
            description="Refuse direct tool calls. Reviewed scripts only."
          >
            <Switch label="Only through act" on={actOnly} onChange={setActOnly} />
          </LimitRow>
        </div>
      </Section>

      <Footer note={summary}>
        <Control onClick={onClose}>Cancel</Control>
        <Control type="submit" variant="accent" disabled={!dirty || !valid || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Control>
      </Footer>
    </form>
  );
}

function FieldGroupCard({
  group,
  selected,
  onToggle,
}: {
  group: FieldGroup;
  selected: readonly string[];
  onToggle: (field: string, on: boolean) => void;
}) {
  const chosen = group.options.filter((o) => selected.includes(o.field)).length;
  const [open, setOpen] = useState(group.id === 'contact' || chosen > 0);
  const all = chosen === group.options.length && chosen > 0;
  const some = chosen > 0 && !all;
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.indeterminate = some;
  }, [some]);
  return (
    <div className="overflow-hidden rounded-panel border border-rule">
      <div
        className={cx('flex items-center gap-3 px-4 py-3', open && 'border-b border-rule bg-panel')}
      >
        <input
          ref={box}
          type="checkbox"
          aria-label={`All ${group.label.toLowerCase()}`}
          checked={all}
          onChange={() => {
            for (const o of group.options) onToggle(o.field, !all);
          }}
          className="size-4 shrink-0 accent-[var(--color-ink)]"
        />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 grow items-center gap-1.5 text-left"
        >
          <span className="text-row font-semibold text-ink">{group.label}</span>
          <span className="truncate text-fine text-muted">
            · {chosen} of {group.options.length}
            {group.note ? ` · ${group.note}` : ''}
          </span>
          <span className={cx('ml-auto shrink-0 text-muted', open && 'rotate-180')}>
            <ChevronDown />
          </span>
        </button>
      </div>
      {open && (
        <div className="columns-1 gap-6 px-4 py-3 sm:columns-2">
          {group.options.map((o) => (
            <label
              key={o.field}
              className="flex break-inside-avoid items-center gap-2.5 py-1.5 text-base text-ink"
            >
              <input
                type="checkbox"
                checked={selected.includes(o.field)}
                onChange={(e) => onToggle(o.field, e.target.checked)}
                className="size-4 shrink-0 accent-[var(--color-ink)]"
              />
              <span className="truncate">
                {o.label}
                {o.note && <span className="text-muted"> {o.note}</span>}
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolChips({ tools, onChange }: { tools: string[]; onChange: (tools: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const name = draft.trim();
    if (name === '' || tools.includes(name)) return setDraft('');
    onChange([...tools, name]);
    setDraft('');
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {tools.map((t) => (
        <span
          key={t}
          className="inline-flex items-center gap-1.5 rounded-control border border-rule px-2 py-1 font-mono text-fine text-ink"
        >
          {t}
          <button
            type="button"
            aria-label={`Remove ${t}`}
            onClick={() => onChange(tools.filter((x) => x !== t))}
            className="text-muted hover:text-ink"
          >
            ×
          </button>
        </span>
      ))}
      <input
        aria-label="Add tool"
        placeholder="+ Add tool"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
        className="h-[28px] w-[140px] rounded-control border border-dashed border-input-rule bg-ground px-2 font-mono text-fine text-ink outline-none placeholder:font-sans placeholder:text-muted focus:border-accent"
      />
      {tools.length === 0 && (
        <span className="text-fine text-muted">Add at least one tool, or choose All tools.</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

const EXAMPLE = `{
  "to": "{{datum:<member id>.email}}",
  "name": "{{datum:<member id>.first_name}}"
}`;

function Preview({
  gateway,
  customFields,
  onOpenAccess,
}: {
  gateway: Gateway;
  customFields: readonly CustomField[];
  onOpenAccess: () => void;
}) {
  const suggestions = useMemo(
    () => [
      ...new Set([
        ...(gateway.policy.tools ?? []),
        ...(ACTION_MAPPINGS.find((m) => m.id === gateway.mapping)?.tools ?? []),
      ]),
    ],
    [gateway],
  );
  const [tool, setTool] = useState(suggestions[0] ?? '');
  const [args, setArgs] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const preview = usePreviewResolution(gateway.id);
  const names = useMemo(
    () => new Map(customFields.map((f) => [f.key, f.name] as const)),
    [customFields],
  );
  return (
    <div className="flex flex-col gap-5">
      <Section
        title="Preview a call"
        description="Checks the policy without calling the tool. Values are never shown."
      />
      <label className="flex flex-col gap-1.5">
        <span className="text-fine font-medium text-muted">Tool</span>
        <input
          list={`tools-${gateway.id}`}
          value={tool}
          onChange={(e) => setTool(e.target.value)}
          placeholder="create_order"
          className={cx(inputClass, 'w-[260px] max-w-full font-mono')}
        />
        <datalist id={`tools-${gateway.id}`}>
          {suggestions.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-fine font-medium text-muted">Example arguments</span>
        <textarea
          value={args}
          onChange={(e) => setArgs(e.target.value)}
          placeholder={EXAMPLE}
          rows={7}
          spellCheck={false}
          className="rounded-panel border border-input-rule bg-panel px-3 py-2.5 font-mono text-fine leading-5 text-ink outline-none placeholder:text-muted focus:border-accent"
        />
      </label>
      <div className="flex items-center gap-3">
        <Control
          variant="accent"
          disabled={tool.trim() === '' || args.trim() === '' || preview.isPending}
          onClick={() => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(args);
            } catch {
              setParseError('Arguments must be JSON.');
              return;
            }
            setParseError(null);
            preview.mutate({ tool: tool.trim(), arguments: parsed });
          }}
        >
          {preview.isPending ? 'Checking…' : 'Run preview'}
        </Control>
        <span className="text-fine text-muted">Checked against the saved policy.</span>
      </div>
      {(parseError ?? (preview.isError ? message(preview.error) : null)) && (
        <p role="alert" className="text-fine text-ink">
          {parseError ?? message(preview.error)}
        </p>
      )}
      {preview.data && (
        <PreviewResult result={preview.data} names={names} onOpenAccess={onOpenAccess} />
      )}
    </div>
  );
}

export function previewVerdict(result: GatewayPreview): string {
  const blocked = result.references.filter((r) => !r.allowed).length;
  const missing = result.references.filter((r) => r.allowed && !r.available).length;
  if (result.would_call) {
    const n = result.distinct_members;
    return result.references.length === 0
      ? 'Would go through. No references to resolve.'
      : `Would go through for ${n} ${n === 1 ? 'member' : 'members'}.`;
  }
  const parts = [
    ...(blocked > 0 ? [`${blocked} not allowed`] : []),
    ...(missing > 0 ? [`${missing} missing`] : []),
  ];
  return parts.length > 0
    ? `Would be refused: ${parts.join(', ')}.`
    : `Would be refused${result.reason ? `: ${result.reason}` : '.'}`;
}

function PreviewResult({
  result,
  names,
  onOpenAccess,
}: {
  result: GatewayPreview;
  names: ReadonlyMap<string, string>;
  onOpenAccess: () => void;
}) {
  const blockedFields = [
    ...new Set(result.references.filter((r) => !r.allowed).map((r) => r.field)),
  ];
  return (
    <div className="flex flex-col gap-3">
      <p
        role="status"
        className="flex items-center gap-2 rounded-panel bg-wash px-4 py-3 text-base font-medium text-ink"
      >
        <span
          aria-hidden="true"
          className={cx('size-1.5 rounded-full', result.would_call ? 'bg-healthy' : 'bg-ink')}
        />
        {previewVerdict(result)}
      </p>
      {result.references.length > 0 && (
        <div className="overflow-hidden rounded-panel border border-rule">
          <div className="grid h-thead grid-cols-[minmax(0,1fr)_110px_100px_84px] items-center gap-3 border-b border-rule bg-panel px-4 text-fine text-muted">
            <span>Reference</span>
            <span>Field</span>
            <span>Policy</span>
            <span>Value</span>
          </div>
          {result.references.map((r, i) => (
            <div
              key={`${r.path}-${r.position?.start ?? ''}`}
              className={cx(
                'grid min-h-row-compact grid-cols-[minmax(0,1fr)_110px_100px_84px] items-center gap-3 px-4',
                i < result.references.length - 1 && 'border-b border-rule',
              )}
            >
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-mono text-fine text-ink" title={r.memberRef}>
                  {(r.memberLabel ?? 'Member').replace(/^Member /, '')}.{r.field}
                </span>
                {r.position && <span className="shrink-0 text-fine text-muted">in text</span>}
              </span>
              <span className="truncate text-base text-ink">{fieldLabel(r.field, names)}</span>
              <span className="flex items-center gap-1.5 text-base whitespace-nowrap text-ink">
                <span
                  aria-hidden="true"
                  className={cx('size-1.5 rounded-full', r.allowed ? 'bg-healthy' : 'bg-ink')}
                />
                {r.allowed ? 'Allowed' : 'Not allowed'}
              </span>
              <span className={cx('text-base', r.available ? 'text-ink' : 'text-muted')}>
                {r.available ? 'Available' : 'Missing'}
              </span>
            </div>
          ))}
        </div>
      )}
      {blockedFields.length > 0 && (
        <p className="text-fine text-muted">
          Allow {blockedFields.map((f) => fieldLabel(f, names)).join(', ')} in{' '}
          <button type="button" onClick={onOpenAccess} className="text-accent-text hover:underline">
            Data access
          </button>{' '}
          to let this call through.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function Settings({
  gateway,
  onClose,
  onGuard,
  onDeleted,
}: {
  gateway: Gateway;
  onClose: () => void;
  onGuard: (state: GuardState) => void;
  onDeleted: () => void;
}) {
  const update = useUpdateGateway(gateway.id);
  const remove = useDeleteGateway();
  const signIn = useStartSignIn();
  const toast = useToast();
  const [name, setName] = useDraft<string>(gateway.display_name, (v) => v.trim());
  const [slug, setSlug] = useDraft(gateway.slug);
  const [url, setUrl] = useDraft<string>(gateway.url ?? '', (v) => v.trim());
  const [auth, setAuth] = useDraft<AuthMode>(gateway.auth_mode);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [deleting, setDeleting] = useState(false);
  const isMcp = gateway.kind === 'mcp';
  const body: GatewayUpdate = {
    ...(name.trim() !== gateway.display_name ? { display_name: name.trim() } : {}),
    ...(slug !== gateway.slug ? { slug } : {}),
    ...(isMcp && url.trim() !== (gateway.url ?? '') ? { url: url.trim() } : {}),
    ...(isMcp && auth !== gateway.auth_mode ? { auth_mode: auth } : {}),
    ...(isMcp && auth === 'oauth2' && clientId.trim() !== ''
      ? {
          credentials: {
            clientId: clientId.trim(),
            ...(clientSecret !== '' ? { clientSecret } : {}),
          },
        }
      : {}),
  };
  const dirty = Object.keys(body).length > 0;
  useReportGuard(onGuard, dirty, update.isPending);
  const resetsGrant = 'url' in body || 'auth_mode' in body || 'credentials' in body;
  const waiting = needsSignIn(gateway);
  return (
    <form
      className="flex grow flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || update.isPending || name.trim() === '') return;
        update.mutate(body, {
          onSuccess: (saved) => {
            setClientId('');
            setClientSecret('');
            toast({
              message: needsSignIn(saved) ? 'Saved. Connect again to finish.' : 'Saved.',
            });
          },
          onError: (err) => toast({ message: message(err), tone: 'error' }),
        });
      }}
    >
      {waiting && (
        <div className="flex items-center justify-between gap-4 rounded-panel bg-wash px-4 py-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-base font-semibold text-ink">
              Sign in to {gateway.display_name} to finish
            </span>
            <span className="text-fine text-muted">
              Calls through this gateway fail until it is connected.
            </span>
          </div>
          <Control
            variant="accent"
            disabled={signIn.pending || dirty}
            title={dirty ? 'Save your changes first' : undefined}
            onClick={() => signIn.start(gateway.id)}
          >
            Connect ↗
          </Control>
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_160px] gap-3">
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-fine font-medium text-muted">Display name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-fine font-medium text-muted">Slug</span>
          <input
            value={slug}
            onChange={(e) => setSlug(e.target.value.toLowerCase())}
            pattern="[a-z0-9-]{1,40}"
            className={cx(inputClass, 'font-mono')}
          />
        </label>
      </div>
      {isMcp ? (
        <>
          <label className="flex flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Upstream URL</span>
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className={cx(inputClass, 'font-mono')}
            />
          </label>
          <AuthPicker
            value={auth}
            onChange={setAuth}
            clientId={clientId}
            clientSecret={clientSecret}
            onClientId={setClientId}
            onClientSecret={setClientSecret}
          />
        </>
      ) : (
        <p className="text-base text-ink">
          {ACTION_MAPPINGS.find((m) => m.id === gateway.mapping)?.label ?? gateway.mapping}
          <span className="text-muted"> · uses its source connection's sign-in</span>
        </p>
      )}
      {gateway.gateway_url && (
        <Section
          title="Gateway URL"
          description="Paste this into your MCP client instead of the upstream URL."
        >
          <div className="flex items-center gap-2">
            <code className="min-w-0 grow truncate rounded-control border border-rule bg-panel px-2.5 py-[7px] font-mono text-fine text-ink">
              {gateway.gateway_url}
            </code>
            <Control
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(gateway.gateway_url ?? '');
                  toast({ message: 'Copied.' });
                } catch {
                  toast({ message: 'Could not copy. Select the URL and copy it.', tone: 'error' });
                }
              }}
            >
              Copy
            </Control>
          </div>
        </Section>
      )}
      <div className="mt-4 flex items-center justify-between gap-4 border-t border-rule pt-5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-base font-semibold text-ink">Delete gateway</span>
          <span className="text-fine text-muted">
            Agents using this URL stop working. The disclosures log stays.
          </span>
        </div>
        <Control onClick={() => setDeleting(true)}>Delete</Control>
      </div>
      <Footer
        note={
          resetsGrant
            ? 'Saving clears the sign-in. Connect again after.'
            : 'Changes apply to the next call.'
        }
      >
        <Control onClick={onClose}>Cancel</Control>
        <Control
          type="submit"
          variant={waiting ? 'outline' : 'accent'}
          disabled={!dirty || update.isPending || name.trim() === ''}
        >
          {update.isPending ? 'Saving…' : 'Save'}
        </Control>
      </Footer>
      {deleting && (
        <Confirm
          title={`Delete ${gateway.display_name}?`}
          action="Delete"
          busy={remove.isPending}
          onClose={() => setDeleting(false)}
          onConfirm={() =>
            remove.mutate(gateway.id, {
              onSuccess: () => {
                toast({ message: `${gateway.display_name} deleted.` });
                onDeleted();
              },
              onError: (err) => {
                setDeleting(false);
                toast({ message: message(err), tone: 'error' });
              },
            })
          }
        >
          Agents using its gateway URL stop working, and its sign-in is cleared. The disclosures log
          keeps every call it made.
        </Confirm>
      )}
    </form>
  );
}

function AuthPicker({
  value,
  onChange,
  clientId,
  clientSecret,
  onClientId,
  onClientSecret,
  hint,
}: {
  value: AuthMode;
  onChange: (value: AuthMode) => void;
  clientId: string;
  clientSecret: string;
  onClientId: (value: string) => void;
  onClientSecret: (value: string) => void;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-fine font-medium text-muted">Sign-in</span>
      <Segmented label="Sign-in" value={value} onChange={onChange} options={AUTH_OPTIONS} />
      {hint && value !== 'none' && <span className="text-fine text-muted">{hint}</span>}
      {value === 'oauth2' && (
        <div className="mt-2 grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Client ID (optional)</span>
            <input
              value={clientId}
              onChange={(e) => onClientId(e.target.value)}
              autoComplete="off"
              className={cx(inputClass, 'font-mono')}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Client secret (optional)</span>
            <input
              type="password"
              value={clientSecret}
              onChange={(e) => onClientSecret(e.target.value)}
              autoComplete="off"
              className={cx(inputClass, 'font-mono')}
            />
          </label>
          <span className="col-span-2 text-fine text-muted">
            {clientSecret !== '' && clientId.trim() === ''
              ? 'Add the client ID too. A secret on its own is not saved.'
              : 'Only for a server that needs an app you registered. Stored in the vault.'}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add
// ---------------------------------------------------------------------------

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

function AddGateway({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (gateway: Gateway) => void;
}) {
  const create = useCreateGateway();
  const connections = useConnections();
  const toast = useToast();
  const [kind, setKind] = useState<'mcp' | 'piece'>('mcp');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [url, setUrl] = useState('');
  const [auth, setAuth] = useState<AuthMode>('oauth2');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [mapping, setMapping] = useState<string>(ACTION_MAPPINGS[0].id);
  const [connection, setConnection] = useState('');
  const chosenMapping = ACTION_MAPPINGS.find((m) => m.id === mapping);
  const pieceConnections = (connections.data?.connections ?? []).filter(
    (c) => c.kind === chosenMapping?.connectionKind,
  );
  const connectionId = connection || pieceConnections[0]?.id || '';
  const effectiveSlug = slugEdited ? slug : slugify(name);
  // Navigate only after the guard has re-rendered without the draft: the new
  // gateway is saved, so leaving the form is not losing anything.
  const [created, setCreated] = useState<Gateway | null>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (created === null || opened.current) return;
    opened.current = true;
    onCreated(created);
  }, [created, onCreated]);
  const ready =
    name.trim() !== '' &&
    /^[a-z0-9-]{1,40}$/.test(effectiveSlug) &&
    (kind === 'mcp'
      ? url.trim() !== '' && !(auth === 'oauth2' && clientSecret !== '' && clientId.trim() === '')
      : connectionId !== '');
  const body: GatewayCreate =
    kind === 'mcp'
      ? {
          kind,
          display_name: name.trim(),
          slug: effectiveSlug,
          url: url.trim(),
          auth_mode: auth,
          ...(auth === 'oauth2' && clientId.trim() !== ''
            ? {
                credentials: {
                  clientId: clientId.trim(),
                  ...(clientSecret !== '' ? { clientSecret } : {}),
                },
              }
            : {}),
        }
      : {
          kind,
          display_name: name.trim(),
          slug: effectiveSlug,
          connection_id: connectionId,
          mapping,
        };
  return (
    <form
      className="flex grow flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || create.isPending) return;
        create.mutate(body, {
          onSuccess: (gateway) => {
            toast({ message: `${gateway.display_name} added. Choose the fields it may receive.` });
            setCreated(gateway);
          },
          onError: (err) => toast({ message: message(err), tone: 'error' }),
        });
      }}
    >
      <SettingsLeaveGuard
        dirty={created === null && (name !== '' || url !== '')}
        pending={create.isPending}
      />
      <p className="-mt-3 text-fine text-muted">Agents call it through Datum, never directly.</p>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1.5 text-fine font-medium text-muted">What does it call?</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(
            [
              ['mcp', 'MCP server', 'Any MCP server with a URL.'],
              ['piece', 'Datum action', 'A reviewed action, like HubSpot.'],
            ] as const
          ).map(([value, label, what]) => (
            <label
              key={value}
              className={cx(
                'flex cursor-pointer items-start gap-3 rounded-panel border px-4 py-3 hover:bg-panel',
                kind === value ? 'border-accent' : 'border-rule',
              )}
            >
              <input
                type="radio"
                name="gateway-kind"
                checked={kind === value}
                onChange={() => setKind(value)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-row font-semibold text-ink">{label}</span>
                <span className="text-fine text-muted">{what}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid grid-cols-[minmax(0,1fr)_160px] gap-3">
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-fine font-medium text-muted">Display name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Swag store"
            className={inputClass}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-fine font-medium text-muted">Slug</span>
          <input
            value={effectiveSlug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value.toLowerCase());
            }}
            placeholder="swag-store"
            className={cx(inputClass, 'font-mono')}
          />
        </label>
      </div>
      {kind === 'mcp' ? (
        <>
          <label className="flex flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Upstream URL</span>
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
              className={cx(inputClass, 'font-mono')}
            />
          </label>
          <AuthPicker
            value={auth}
            onChange={setAuth}
            clientId={clientId}
            clientSecret={clientSecret}
            onClientId={setClientId}
            onClientSecret={setClientSecret}
            hint="You sign in once it is added."
          />
        </>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Action</span>
            <select
              value={mapping}
              onChange={(e) => setMapping(e.target.value)}
              className={inputClass}
            >
              {ACTION_MAPPINGS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-fine font-medium text-muted">Connection</span>
            <select
              value={connectionId}
              onChange={(e) => setConnection(e.target.value)}
              disabled={pieceConnections.length === 0}
              className={inputClass}
            >
              {pieceConnections.length === 0 && <option value="">No connection yet</option>}
              {pieceConnections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {pieceConnections.length === 0 && (
            <span className="col-span-2 text-fine text-muted">
              Connect HubSpot in Sources first. The gateway uses that connection's sign-in.
            </span>
          )}
        </div>
      )}
      <div className="flex flex-col gap-2.5">
        <span className="text-fine font-medium text-muted">Then</span>
        {[
          ...(kind === 'mcp' && auth !== 'none' ? ['Sign in to the server'] : []),
          'Choose the fields it may receive',
          'Paste the gateway URL into your MCP client',
        ].map((step, i) => (
          <span key={step} className="flex items-center gap-3 text-base text-ink">
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-wash text-cap font-semibold text-ink">
              {i + 1}
            </span>
            {step}
          </span>
        ))}
      </div>
      <Footer note="It starts with no fields allowed.">
        <Control onClick={onClose}>Cancel</Control>
        <Control type="submit" variant="accent" disabled={!ready || create.isPending}>
          {create.isPending ? 'Adding…' : 'Add gateway'}
        </Control>
      </Footer>
    </form>
  );
}
