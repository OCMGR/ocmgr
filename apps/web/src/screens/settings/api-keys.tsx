import { useSession } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { Field, Select, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { ChevronDown, Control, Tag } from '../../ui/primitives.js';
import { SecretOnce } from '../../ui/SecretOnce.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import {
  CellAnchor,
  Table,
  TableBody,
  TableHead,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../../ui/Table.js';
import { useWidth } from '../../ui/useWidth.js';
import { message } from './shared.js';
import { useApiKeySettings } from './use-api-keys.js';

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export const SCOPE_SETS: {
  label: string;
  scopes: ('read' | 'write' | 'admin' | 'report')[];
  what: string;
}[] = [
  { label: 'Read', scopes: ['read'], what: 'Search members, read the queue, export.' },
  {
    label: 'Read and write',
    scopes: ['read', 'write'],
    what: 'Also decide the queue and merge.',
  },
  { label: 'Admin', scopes: ['admin'], what: 'Also undo a pinned merge, and erase a person.' },
  {
    label: 'Workflow reports only',
    scopes: ['report'],
    what: 'Report progress and member actions on paired runs. No member read access.',
  },
];

const MODE_NAMES = {
  standard: 'Standard',
  masked: 'Masked',
  pseudonymous: 'Pseudonymous',
} as const;

/** Enough of a key's ID to tell two apart, so its issuer still fits beside it. */
const shortPrefix = (prefix: string) =>
  prefix.replace(/^(ocmgr_live_)?(.{8}).*$/, (_all, _start, id: string) => id);

export function ApiKeys({ isOwner }: { isOwner: boolean }) {
  const workflows = useSession().data?.workflows;
  const [box, width] = useWidth();
  const {
    keys,
    issueKey,
    issuing,
    issueError,
    revoke,
    toast,
    name,
    setName,
    scopeSet,
    setScopeSet,
    mode,
    purpose,
    purposeReady,
    setPurpose,
    minted,
    setMinted,
    creating,
    setCreating,
    revoking,
    setRevoking,
  } = useApiKeySettings({ isOwner });

  if (!isOwner) {
    return (
      <SettingsSection wide title="API keys">
        <p className="text-base text-muted">
          Only an owner can see or issue this workspace's API keys.
        </p>
      </SettingsSection>
    );
  }

  const narrow = width < 660;
  const columns = narrow ? 2 : 5;
  return (
    <SettingsSection
      wide
      title="API keys"
      description="For scripts and agents. New keys are shown only once."
      action={
        <Control
          aria-expanded={creating}
          disabled={minted !== null || issuing}
          onClick={() => setCreating(!creating)}
        >
          {creating ? 'Cancel' : 'Create API key'}
          <span className="disclosure text-muted">
            <ChevronDown />
          </span>
        </Control>
      }
    >
      <SettingsLeaveGuard
        dirty={creating && name !== ''}
        pending={issuing}
        secret={minted !== null}
        onLeave={() => setMinted(null)}
      />
      {minted !== null && (
        <SecretOnce
          title={`This is the only time ${minted.name} will be shown.`}
          value={minted.token}
          copy="Copy API key"
          onDone={() => setMinted(null)}
        />
      )}

      {creating && (
        <div className="surface-enter flex flex-col gap-4">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (issuing) return;
              const label = name.trim();
              const set = SCOPE_SETS[scopeSet];
              if (label === '' || set === undefined || !purposeReady) return;
              void issueKey({ name: label, scopes: set.scopes, ...(purpose ? { purpose } : {}) });
            }}
          >
            <Field label="What is it for" className="w-[280px] max-md:w-full">
              <TextInput
                disabled={issuing}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="zapier push"
              />
            </Field>
            <Field label="Can">
              <Select
                label="Scopes"
                disabled={issuing}
                value={scopeSet}
                onChange={(e) => setScopeSet(Number(e.target.value))}
              >
                {SCOPE_SETS.filter((s) => workflows || !s.scopes.includes('report')).map((s, i) => (
                  <option key={s.label} value={i}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Used by">
              <Select
                label="Used by"
                disabled={issuing || !purposeReady}
                value={purpose ?? ''}
                onChange={(e) => setPurpose(e.target.value === 'agent' ? 'agent' : 'integration')}
              >
                {purpose === undefined && <option value="">…</option>}
                <option value="agent">Agent</option>
                <option value="integration">Integration</option>
              </Select>
            </Field>
            <Control
              variant="accent"
              type="submit"
              disabled={issuing || name.trim() === '' || !purposeReady}
            >
              {issuing ? 'Creating…' : 'Create key'}
            </Control>
          </form>
          <p className="text-fine text-muted">
            {SCOPE_SETS[scopeSet]?.what}{' '}
            {purpose === 'agent' ? (
              <>
                Agent keys follow the privacy mode, now{' '}
                <span className="text-ink">{mode ? MODE_NAMES[mode] : '…'}</span>.
              </>
            ) : purpose === 'integration' ? (
              'Integration keys see what their access allows.'
            ) : null}
          </p>
          <ErrorLine>{issueError}</ErrorLine>
        </div>
      )}
      {keys.isPending && <p className="text-base text-muted">Reading API keys…</p>}
      {keys.isError && (
        <LoadError
          what={keys.data ? 'the latest API keys' : 'API keys'}
          reason={message(keys.error)}
          onRetry={() => void keys.refetch()}
        />
      )}
      <ErrorLine>{revoke.error && message(revoke.error)}</ErrorLine>
      {keys.data && (
        <div ref={box} className="contain-inline-size">
          <Table framed label="API keys">
            <TableHead>
              <Th>Name</Th>
              {!narrow && (
                <>
                  <Th width="w-[100px]">Used by</Th>
                  <Th width="w-[120px]">Access</Th>
                  <Th width="w-[108px]">Last used</Th>
                </>
              )}
              <Th width="w-[104px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHead>
            {keys.data.keys.length === 0 ? (
              <TableMessage colSpan={columns}>
                None yet. Nothing needs one until something that is not a person has to read the
                graph.
              </TableMessage>
            ) : (
              <TableBody>
                {keys.data.keys.map((k) => {
                  const usedBy = k.purpose === 'agent' ? 'Agent' : 'Integration';
                  const access = !k.scopes.length
                    ? 'Reports only'
                    : k.scopes.includes('admin')
                      ? 'Admin'
                      : k.scopes.includes('write')
                        ? 'Read and write'
                        : 'Read';
                  const used = k.lastUsedAt === null ? 'Never used' : dayMonthYear(k.lastUsedAt);
                  const by =
                    k.createdBy === null ? 'created at a terminal' : `created by ${k.createdBy}`;
                  return (
                    <TableRow key={k.id}>
                      <Td kind="anchor" className="py-2">
                        <CellAnchor
                          secondary={
                            <>
                              <span className="font-mono" title={k.prefix}>
                                {shortPrefix(k.prefix)}…
                              </span>{' '}
                              · {by}
                            </>
                          }
                          fold={
                            narrow && [
                              `${usedBy} · ${access}`,
                              k.lastUsedAt === null ? used : `Last used ${used}`,
                            ]
                          }
                        >
                          {k.name}
                          {k.revokedAt !== null && <span className="text-muted"> · revoked</span>}
                        </CellAnchor>
                      </Td>
                      {!narrow && (
                        <>
                          <Td>
                            <Tag>{usedBy}</Tag>
                          </Td>
                          <Td>{access}</Td>
                          <Td kind="meta">{used}</Td>
                        </>
                      )}
                      <Td align="right">
                        {k.revokedAt === null && (
                          <Control
                            disabled={revoke.isPending}
                            onClick={() => setRevoking({ id: k.id, name: k.name })}
                          >
                            Revoke
                          </Control>
                        )}
                      </Td>
                    </TableRow>
                  );
                })}
              </TableBody>
            )}
          </Table>
        </div>
      )}
      {revoking !== null && (
        <Confirm
          title={`Revoke ${revoking.name}?`}
          action="Revoke"
          busy={revoke.isPending}
          onClose={() => setRevoking(null)}
          onConfirm={() =>
            revoke.mutate(revoking.id, {
              onSuccess: () => {
                setRevoking(null);
                toast({ message: `${revoking.name} will not work again.` });
              },
              onError: (err) => {
                setRevoking(null);
                toast({ message: message(err), tone: 'error' });
              },
            })
          }
        >
          Anything still using this key stops on its next request, and it cannot be un-revoked — the
          secret exists nowhere, so restoring it is issuing a new one and changing whatever was
          using it. The record of who issued it stays.
        </Confirm>
      )}
    </SettingsSection>
  );
}
