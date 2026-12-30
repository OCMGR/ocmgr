/**
 * One gateway, in a sheet: the fields it may receive, a preview of a call
 * against that policy, and its connection settings. Also the "Add gateway"
 * form, which starts with no fields allowed.
 */
import { useIsMutating } from '@tanstack/react-query';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { expectedFor } from '../../api/edit.js';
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
import { isEnter } from '../../lib/enter.js';
import { type FieldGroup, fieldGroups, fieldLabel } from '../../lib/gateway-fields.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { Callout } from '../../ui/Callout.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyButton } from '../../ui/Copy.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, FieldSet, Select, Textarea, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { Segmented } from '../../ui/LogTable.js';
import { Overlay, SheetFooter } from '../../ui/Overlay.js';
import { ChevronDown, Control, cx, Tag } from '../../ui/primitives.js';
import { RadioCard } from '../../ui/RadioCard.js';
import { SectionHeading } from '../../ui/SectionHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { ResultDot, StatusDot } from '../../ui/StatusDot.js';
import { Switch } from '../../ui/Switch.js';
import { Table, TableBody, TableHead, TableRow, Td, Th } from '../../ui/Table.js';
import { TabBar, Tab as TabButton } from '../../ui/Tabs.js';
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
  const proposal = useEditForm(
    gateway.id,
    { rules: saved },
    { equal: { rules: sameRules }, merge: { rules: rebaseRules } },
  );
  const rulesDirty = enabled && proposal.dirty;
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
        <StatusDot tone={status.dot} />
        {status.word} · {gatewayType(gateway)}
      </p>
      <TabBar label="Gateway view" className="-mx-6 px-6 max-md:-mx-4 max-md:px-4">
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
      </TabBar>
      {/*
       * Data access and Settings stay mounted to keep their drafts across tabs.
       * They share one guard so closing opens at most one dialog. Preview and
       * Protected actions remount for fresh verdicts, reviews and tool lists.
       */}
      <SettingsLeaveGuard
        dirty={!deleted && (access.dirty || settings.dirty || rulesDirty)}
        pending={!deleted && (access.pending || settings.pending || (enabled && sending))}
      />
      {tab === 'access' && enabled && (
        <EditConflicts
          conflicts={proposal.conflicts}
          labels={{ rules: 'Protected action inputs' }}
          disabled={sending}
          reset={proposal.resetConflicts}
          button="Reset protected actions"
        />
      )}
      {tab === 'access' && (
        <ProtectedActions
          gateway={gateway}
          enabled={enabled}
          rules={proposal.values.rules}
          setRules={proposal.field('rules').setValue}
          dirty={rulesDirty}
          sending={sending}
          onSubmitted={proposal.clearSubmitted}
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
      <SectionHeading level="card" title={title} description={description} action={aside} />
      {children}
    </section>
  );
}

/** A number with its words on the left, to line up with the switches beside it. */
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

const sameNumber = (a: string, b: string) => Number(a) === Number(b);
const sameText = (a: string, b: string) => a.trim() === b.trim();

const EMPTY_LIST: string[] = [];
function rebaseList(saved: string[], baseline: string[], draft: string[]) {
  const kept = saved.filter((item) => !baseline.includes(item) || draft.includes(item));
  const added = draft.filter((item) => !baseline.includes(item) && !saved.includes(item));
  return { value: [...kept, ...added] };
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

function rebaseRules(saved: Rules, baseline: Rules, draft: Rules) {
  let conflict = false;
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
      const current = rule.inputs[path] ?? [];
      if (!sameList(current, prior[path] ?? []) && !sameList(current, fields ?? []))
        conflict = true;
      if (fields) inputs[path] = fields;
      else delete inputs[path];
    }
    return [{ ...rule, inputs }];
  });
  const value = result.concat(
    draft.filter((r) => !before.has(r.tool) && !saved.some((s) => s.tool === r.tool)),
  );
  return { value, conflict };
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
  const save = useSetGatewayPolicy(gateway.id, policy);
  const toast = useToast();
  const form = useEditForm(
    gateway.id,
    {
      fields: policy.fields ?? EMPTY_LIST,
      tools: policy.tools ?? EMPTY_LIST,
      embed: policy.embed ?? false,
      perCall: String(policy.max_members_per_call ?? 50),
      planOver: String(policy.require_plan_over ?? 10),
      actOnly: policy.act_only ?? false,
    },
    {
      pending: save.isPending,
      equal: { fields: sameList, tools: sameList, perCall: sameNumber, planOver: sameNumber },
      merge: { fields: rebaseList, tools: rebaseList },
    },
  );
  const { fields, tools, embed, perCall, planOver, actOnly } = form.values;
  const { dirty, conflicts } = form;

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
    planOverN >= 0;
  const next: GatewayPolicy = {
    ...policy,
    fields,
    embed,
    tools,
    max_members_per_call: perCallN,
    require_plan_over: planOverN,
    act_only: actOnly,
  };
  useReportGuard(onGuard, dirty, save.isPending);

  const toggle = (field: string, on: boolean) =>
    form.change('fields', (current) =>
      on ? [...new Set([...current, field])] : current.filter((f) => f !== field),
    );
  const summary = [
    `${fields.length} ${fields.length === 1 ? 'field' : 'fields'}`,
    `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`,
    ...(actOnly ? ['act only'] : []),
  ].join(' · ');

  return (
    <form
      className="flex grow flex-col gap-7"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || !dirty || save.isPending || conflicts.length) return;
        save.mutate(next, {
          onSuccess: () => {
            form.clearSubmitted();
            toast({ message: `Saved. ${summary}.` });
          },
          onError: (err) => toast({ message: message(err), tone: 'error' }),
        });
      }}
    >
      <fieldset className="contents" disabled={save.isPending}>
        <Section
          title="Fields it may receive"
          description="Nothing is sent until you tick it."
          aside={
            <span className="shrink-0 text-fine text-muted">
              <span className="font-semibold text-ink tabular-nums">{fields.length}</span> of{' '}
              {total} allowed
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
          description="Only explicitly approved tools are visible and callable."
          aside={
            <span className="shrink-0 text-fine text-muted">
              <span className="font-semibold text-ink tabular-nums">{tools.length}</span> approved
            </span>
          }
        >
          <ToolChips tools={tools} onChange={form.field('tools').setValue} />
        </Section>

        <Section title="Limits">
          <div className="flex flex-col gap-4">
            <Switch
              label="References inside text"
              description="Also swap references found in free text, such as a note."
              on={embed}
              disabled={save.isPending}
              onChange={form.field('embed').setValue}
            />
            <LimitRow title="Members per call" description="1 to 1,000.">
              <TextInput
                type="number"
                min={1}
                max={1000}
                aria-label="Members per call"
                value={perCall}
                onChange={(e) => form.change('perCall', e.target.value)}
                className="w-[96px] shrink-0"
              />
            </LimitRow>
            <LimitRow
              title="Ask for a reviewed plan over"
              description="Larger act runs wait until a person approves the plan. 0 means every run."
            >
              <span className="flex shrink-0 items-center gap-2 text-base whitespace-nowrap text-muted">
                <TextInput
                  type="number"
                  min={0}
                  aria-label="Ask for a reviewed plan over"
                  value={planOver}
                  onChange={(e) => form.change('planOver', e.target.value)}
                  className="w-[72px]"
                />
                members
              </span>
            </LimitRow>
            <Switch
              label="Only through act"
              description="Refuse direct tool calls. Reviewed scripts only."
              on={actOnly}
              disabled={save.isPending}
              onChange={form.field('actOnly').setValue}
            />
          </div>
        </Section>

        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            perCall: 'Members per call',
            planOver: 'Plan threshold',
            fields: 'Fields',
            tools: 'Tools',
            embed: 'Embedding',
            actOnly: 'Actions only',
          }}
          disabled={save.isPending}
          reset={form.resetConflicts}
        />
      </fieldset>
      <SheetFooter note={summary}>
        <Control onClick={onClose}>Cancel</Control>
        <Control
          type="submit"
          variant="accent"
          disabled={!dirty || !valid || save.isPending || conflicts.length > 0}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Control>
      </SheetFooter>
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
        <Checkbox
          ref={box}
          aria-label={`All ${group.label.toLowerCase()}`}
          checked={all}
          onChange={() => {
            for (const o of group.options) onToggle(o.field, !all);
          }}
        />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 grow items-center gap-1.5 text-left"
        >
          <span className="shrink-0 text-row font-semibold text-ink">{group.label}</span>
          <span className="min-w-0 text-fine text-muted">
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
            <Checkbox
              key={o.field}
              label={
                <>
                  {o.label}
                  {o.note && <span className="text-muted"> {o.note}</span>}
                </>
              }
              checked={selected.includes(o.field)}
              onChange={(e) => onToggle(o.field, e.target.checked)}
              className="break-inside-avoid py-1.5"
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ToolChips({
  tools,
  onChange,
}: {
  tools: string[];
  onChange: (update: (tools: string[]) => string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const name = draft.trim();
    if (name !== '') onChange((current) => (current.includes(name) ? current : [...current, name]));
    setDraft('');
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {tools.map((t) => (
        <Tag
          key={t}
          removeLabel={`Remove ${t}`}
          onRemove={() => onChange((current) => current.filter((x) => x !== t))}
        >
          <span className="font-mono">{t}</span>
        </Tag>
      ))}
      <TextInput
        mono
        aria-label="Add tool"
        placeholder="Add tool"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e)) {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
        className="w-[140px]"
      />
      {tools.length === 0 && (
        <span className="text-fine text-muted">No tools approved. Add a tool to allow it.</span>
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
      <Field label="Tool">
        <TextInput
          mono
          list={`tools-${gateway.id}`}
          value={tool}
          onChange={(e) => setTool(e.target.value)}
          placeholder="create_order"
          className="w-[260px] max-w-full"
        />
      </Field>
      <datalist id={`tools-${gateway.id}`}>
        {suggestions.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <Field label="Example arguments">
        <Textarea
          mono
          value={args}
          onChange={(e) => setArgs(e.target.value)}
          placeholder={EXAMPLE}
          rows={7}
          spellCheck={false}
        />
      </Field>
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
      <ErrorLine>{parseError ?? (preview.isError && message(preview.error))}</ErrorLine>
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
        <StatusDot tone={result.would_call ? 'healthy' : 'attention'} />
        {previewVerdict(result)}
      </p>
      {result.references.length > 0 && (
        <Table framed label="References in this call">
          <TableHead>
            <Th>Reference</Th>
            <Th width="w-[110px]">Field</Th>
            <Th width="w-[112px]">Policy</Th>
            <Th width="w-[84px]">Value</Th>
          </TableHead>
          <TableBody>
            {result.references.map((r) => (
              <TableRow key={`${r.path}-${r.position?.start ?? ''}`} density="compact">
                <Td wrap>
                  <span className="font-mono text-fine wrap-anywhere" title={r.memberRef}>
                    {(r.memberLabel ?? 'Member').replace(/^Member /, '')}.{r.field}
                  </span>
                  {r.position && <span className="text-fine text-muted"> in text</span>}
                </Td>
                <Td wrap>{fieldLabel(r.field, names)}</Td>
                <Td>
                  <ResultDot tone={r.allowed ? 'healthy' : 'attention'}>
                    {r.allowed ? 'Allowed' : 'Not allowed'}
                  </ResultDot>
                </Td>
                <Td kind={r.available ? 'value' : 'meta'}>
                  {r.available ? 'Available' : 'Missing'}
                </Td>
              </TableRow>
            ))}
          </TableBody>
        </Table>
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
  const form = useEditForm(
    gateway.id,
    {
      name: gateway.display_name,
      slug: gateway.slug,
      url: gateway.url ?? '',
      auth: gateway.auth_mode,
    },
    { pending: update.isPending, equal: { name: sameText, url: sameText } },
  );
  const { name, slug, url, auth } = form.values;
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [deleting, setDeleting] = useState(false);
  const isMcp = gateway.kind === 'mcp';
  const body: GatewayUpdate = {
    ...(form.patch.name !== undefined ? { display_name: name.trim() } : {}),
    ...(form.patch.slug !== undefined ? { slug } : {}),
    ...(isMcp && form.patch.url !== undefined ? { url: url.trim() } : {}),
    ...(isMcp && form.patch.auth !== undefined ? { auth_mode: auth } : {}),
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
        if (!dirty || update.isPending || form.conflicts.length || name.trim() === '') return;
        const { credentials, ...fields } = body;
        update.mutateAsync({ ...body, ...expectedFor(fields, gateway) }).then(
          (saved) => {
            form.clearSubmitted();
            setClientId('');
            setClientSecret('');
            toast({
              message: needsSignIn(saved) ? 'Saved. Connect again to finish.' : 'Saved.',
            });
          },
          (err: unknown) => toast({ message: message(err), tone: 'error' }),
        );
      }}
    >
      {waiting && (
        <Callout
          title={`Sign in to ${gateway.display_name} to finish`}
          detail="Calls through this gateway fail until it is connected."
          action={
            <Control
              variant="accent"
              disabled={signIn.pending || dirty}
              title={dirty ? 'Save your changes first' : undefined}
              onClick={() => signIn.start(gateway.id)}
            >
              Connect ↗
            </Control>
          }
        />
      )}
      <fieldset className="contents" disabled={update.isPending}>
        <div className="grid grid-cols-[minmax(0,1fr)_160px] gap-3">
          <Field label="Display name">
            <TextInput value={name} onChange={(e) => form.change('name', e.target.value)} />
          </Field>
          <Field label="Slug">
            <TextInput
              mono
              value={slug}
              onChange={(e) => form.change('slug', e.target.value.toLowerCase())}
              pattern="[a-z0-9-]{1,40}"
            />
          </Field>
        </div>
        {isMcp ? (
          <>
            <Field label="Upstream URL">
              <TextInput
                mono
                type="url"
                value={url}
                onChange={(e) => form.change('url', e.target.value)}
              />
            </Field>
            <AuthPicker
              value={auth}
              onChange={form.field('auth').setValue}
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
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ name: 'Display name', url: 'Upstream URL', auth: 'Sign-in', slug: 'Slug' }}
          disabled={update.isPending}
          reset={form.resetConflicts}
        />
      </fieldset>
      {gateway.gateway_url && (
        <Section
          title="Gateway URL"
          description="Paste this into your MCP client instead of the upstream URL."
        >
          <div className="flex items-center gap-2">
            <TextInput
              readOnly
              mono
              aria-label="Gateway URL"
              value={gateway.gateway_url}
              className="grow"
            />
            <CopyButton value={gateway.gateway_url} label="Copy gateway URL" />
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
      <SheetFooter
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
          disabled={!dirty || update.isPending || form.conflicts.length > 0 || name.trim() === ''}
        >
          {update.isPending ? 'Saving…' : 'Save'}
        </Control>
      </SheetFooter>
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
    <Field label="Sign-in" as="div">
      <Segmented label="Sign-in" value={value} onChange={onChange} options={AUTH_OPTIONS} />
      {hint && value !== 'none' && <span className="text-fine text-muted">{hint}</span>}
      {value === 'oauth2' && (
        <div className="mt-2 grid grid-cols-2 gap-3">
          <Field label="Client ID (optional)">
            <TextInput
              mono
              value={clientId}
              onChange={(e) => onClientId(e.target.value)}
              autoComplete="off"
            />
          </Field>
          <Field label="Client secret (optional)">
            <TextInput
              mono
              type="password"
              value={clientSecret}
              onChange={(e) => onClientSecret(e.target.value)}
              autoComplete="off"
            />
          </Field>
          <span className="col-span-2 text-fine text-muted">
            {clientSecret !== '' && clientId.trim() === ''
              ? 'Add the client ID too. A secret on its own is not saved.'
              : 'Only for a server that needs an app you registered. Stored in the vault.'}
          </span>
        </div>
      )}
    </Field>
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
        create.mutateAsync(body).then(
          (gateway) => {
            toast({ message: `${gateway.display_name} added. Choose the fields it may receive.` });
            setCreated(gateway);
          },
          (err: unknown) => toast({ message: message(err), tone: 'error' }),
        );
      }}
    >
      <SettingsLeaveGuard
        dirty={created === null && (name !== '' || url !== '')}
        pending={create.isPending}
      />
      <p className="-mt-3 text-fine text-muted">Agents call it through Datum, never directly.</p>
      <FieldSet legend="What does it call?">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <RadioCard
            name="gateway-kind"
            title="MCP server"
            description="Any MCP server with a URL."
            checked={kind === 'mcp'}
            onChange={() => setKind('mcp')}
          />
          <RadioCard
            name="gateway-kind"
            title="Datum action"
            description="A reviewed action, like HubSpot."
            checked={kind === 'piece'}
            onChange={() => setKind('piece')}
          />
        </div>
      </FieldSet>
      <div className="grid grid-cols-[minmax(0,1fr)_160px] gap-3">
        <Field label="Display name">
          <TextInput
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Swag store"
          />
        </Field>
        <Field label="Slug">
          <TextInput
            mono
            value={effectiveSlug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value.toLowerCase());
            }}
            placeholder="swag-store"
          />
        </Field>
      </div>
      {kind === 'mcp' ? (
        <>
          <Field label="Upstream URL">
            <TextInput
              mono
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
            />
          </Field>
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
          <Field label="Action">
            <Select value={mapping} onChange={(e) => setMapping(e.target.value)}>
              {ACTION_MAPPINGS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Connection">
            <Select
              value={connectionId}
              onChange={(e) => setConnection(e.target.value)}
              disabled={pieceConnections.length === 0}
            >
              <HeldOption
                value={connectionId}
                choices={pieceConnections.map((c) => c.id)}
                loaded={connections.isSuccess}
                unavailable="Saved connection unavailable"
              />
              {pieceConnections.length === 0 && <option value="">No connection yet</option>}
              {pieceConnections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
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
      <SheetFooter note="It starts with no fields allowed.">
        <Control onClick={onClose}>Cancel</Control>
        <Control type="submit" variant="accent" disabled={!ready || create.isPending}>
          {create.isPending ? 'Adding…' : 'Add gateway'}
        </Control>
      </SheetFooter>
    </form>
  );
}
