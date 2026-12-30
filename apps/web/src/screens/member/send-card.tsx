import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useDestinations, useSendableSubscriptions } from '../../api/queries.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { routineLabel } from '../../lib/claude-routine.js';
import { docsUrl } from '../../lib/docs.js';
import { agentSessionHref } from '../../lib/href.js';
import { messagingLabel } from '../../lib/messaging.js';
import { Field, Select, TextInput } from '../../ui/Field.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { SlackTargetPicker } from '../../ui/SlackTargetPicker.js';
import type { ToastSpec } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { CardNote } from './card-note.js';
import { useSendCard } from './use-send-card.js';

/** What is being sent: one person, one of their activities, or one organisation. */
export type SendSubject = 'member' | 'activity' | 'organisation';

/** The agent trigger a subject goes out on. */
const AGENT_EVENT: Record<SendSubject, 'member.sent' | 'organisation.sent'> = {
  member: 'member.sent',
  activity: 'member.sent',
  organisation: 'organisation.sent',
};

const AGENT_HELP: Record<SendSubject, string> = {
  member:
    'A Claude routine starts one run about this person, on your Claude plan. Your own agent subscription (ChatGPT) gets one member.sent event. Your note and their member id go with it; never an email address.',
  activity:
    'A Claude routine starts one run about this person and this activity, on your Claude plan: its kind, title and link, never its text. Your own agent subscription (ChatGPT) gets one member.sent event pointing at both. Never an email address.',
  organisation:
    'A Claude routine starts one run about this organization, on your Claude plan: its name, domain and id. Your own agent subscription (ChatGPT) gets one organisation.sent event. Your note goes with it.',
};

const AGENT_PLACEHOLDER: Record<SendSubject, string> = {
  member: 'draft a reply to their last issue',
  activity: 'draft a reply to this',
  organisation: 'summarize what they have asked about lately',
};

/**
 * What a toast says after an agent send, naming where it went: a routine
 * (Claude) or the caller's own agent subscription. `name` is what was sent —
 * a person, "Ada’s activity", an organisation.
 */
export function agentSendToast(
  name: string,
  destinationId: string,
  result: { sent: boolean; attemptId?: string; sessionUrl?: string; reason?: string },
): ToastSpec {
  const session = agentSessionHref(result.sessionUrl);
  return result.sent
    ? {
        message: result.attemptId
          ? `${name} went to the routine.`
          : `${name} is on its way to your agent.`,
        ...(session
          ? {
              action: {
                label: 'Open run',
                run: () => {
                  window.open(session, '_blank', 'noopener,noreferrer');
                },
              },
            }
          : {}),
      }
    : {
        message: destinationId.startsWith('cr_')
          ? 'Claude would not take it.'
          : 'Your agent did not get it.',
        detail: result.reason ?? 'No reason given.',
        tone: 'error',
      };
}

/** Whether the signed-in person may send to an agent: owners only, as on the server. */
export function useCanSendToAgent() {
  return activeWorkspace(useSession().data)?.role === 'owner';
}

/**
 * "Send to Slack": a channel or a colleague, from what the connection reports.
 *
 * The picker is `discover`'s own answer rather than a free-text box, for the
 * reason the routing form gives: a field asking somebody to go and find a `C…`
 * in Slack's UI is where every "it posted nowhere" report starts. The people
 * half is short on purpose — `discover` has already dropped bots, deactivated
 * accounts and everybody who is not on this customer's own team, because a
 * message *about* a community member sent *to* a community member is outreach
 * and ocmgr does not do it.
 *
 * "Agent" is the other half: one run of a Claude routine the workspace already
 * set up for events, or one event to the sender's own agent subscription, about
 * this subject, now. It lists enabled routines only, since a disabled one would
 * refuse the send anyway.
 *
 * The same dialog sends a member, an activity or an organisation: `subject`
 * picks the agent trigger and the words, and the caller decides what the two
 * `onSend…` calls post.
 */
export function SendCard({
  name,
  subject = 'member',
  busy,
  agentBusy,
  onClose,
  onSend,
  onSendToAgent,
}: {
  name: string;
  subject?: SendSubject;
  busy: boolean;
  agentBusy: boolean;
  onClose: () => void;
  onSendToAgent: (destination: { destinationId: string; note?: string }) => Promise<void>;
  onSend: (destination: {
    connectionId: string;
    channelId?: string;
    userId?: string;
    note?: string;
  }) => Promise<void>;
}) {
  const {
    postable,
    connectionsLoaded,
    setConnectionId,
    chosen,
    kind,
    setKind,
    destination,
    setDestination,
    note,
    noteProblem,
    setNote,
    failure,
    setFailure,
    targets,
    options,
  } = useSendCard();
  const agentDraft = useAgentDraft();
  const [target, setTarget] = useState<'slack' | 'agent'>('slack');
  // Sending to an agent is admin-only on the server; a member would only ever
  // meet its 403, so the choice is not offered.
  const owner = useCanSendToAgent();
  const working = busy || agentBusy;

  return (
    <Overlay
      title={`Send ${name}`}
      onClose={() => {
        if (!working) onClose();
      }}
      width="max-w-[560px]"
    >
      {owner && (
        <SendTargetTabs
          service={messagingLabel(postable)}
          target={target}
          disabled={working}
          onChange={(t) => {
            setTarget(t);
            setFailure(null);
          }}
        />
      )}
      {target === 'agent' ? (
        <AgentPane
          draft={agentDraft}
          subject={subject}
          busy={agentBusy}
          onClose={onClose}
          onSend={onSendToAgent}
        />
      ) : (
        <>
          {postable.length === 0 ? (
            // Use the same "no Slack" message and link wherever a card is sent.
            <p className="text-base text-muted">
              Connect Slack or Teams to send cards.{' '}
              <Link
                to="/sources/connect/$kind"
                params={{ kind: 'slack' }}
                className="text-accent-text"
              >
                Connect Slack
              </Link>
              {' · '}
              <Link
                to="/sources/connect/$kind"
                params={{ kind: 'teams' }}
                className="text-accent-text"
              >
                Connect Microsoft Teams
              </Link>
            </p>
          ) : (
            <>
              <SlackTargetPicker
                connections={postable}
                connectionsLoaded={connectionsLoaded}
                connectionId={chosen}
                onConnectionChange={(id) => {
                  setConnectionId(id);
                  setDestination('');
                }}
                kind={kind}
                onKindChange={(k) => {
                  setKind(k);
                  setDestination('');
                }}
                value={destination}
                onChange={setDestination}
                targets={targets}
                disabled={busy}
                help="Cards can go to a channel or your own team; never to community members."
                docsHref={docsUrl('routing/member-card', 'who-you-can-send-to')}
              />
              <CardNote
                label="A line of your own (optional)"
                placeholder="worth a reply"
                disabled={busy}
                value={note}
                problem={noteProblem}
                onChange={setNote}
              />
            </>
          )}

          {failure !== null && <p className="text-base text-ink">{failure}</p>}

          <div className="flex items-center gap-2">
            <Control
              variant="solid"
              disabled={
                busy ||
                !!noteProblem ||
                chosen === undefined ||
                !options.some((o) => o.id === destination)
              }
              onClick={() => {
                setFailure(null);
                if (chosen === undefined) return;
                onSend({
                  connectionId: chosen,
                  ...(kind === 'channel' ? { channelId: destination } : { userId: destination }),
                  ...(note.trim() === '' ? {} : { note: note.trim() }),
                }).catch((err: unknown) =>
                  setFailure(err instanceof Error ? err.message : String(err)),
                );
              }}
            >
              {busy ? 'Sending…' : 'Send the card'}
            </Control>
            <Control variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Control>
          </div>
        </>
      )}
    </Overlay>
  );
}

/** The Slack / Agent choice, for every dialog that sends something somewhere. */
export function SendTargetTabs({
  service = 'Slack',
  target,
  disabled,
  onChange,
}: {
  service?: string;
  target: 'slack' | 'agent';
  disabled: boolean;
  onChange: (target: 'slack' | 'agent') => void;
}) {
  return (
    <div className="flex items-center gap-2">
      {(['slack', 'agent'] as const).map((t) => (
        <Control
          key={t}
          disabled={disabled}
          variant={t === target ? 'solid' : 'outline'}
          aria-pressed={t === target}
          onClick={() => onChange(t)}
        >
          {t === 'slack' ? service : 'Agent'}
        </Control>
      ))}
    </div>
  );
}

/** Keep the choice and note for this dialog even while the messaging tab is open. */
export function useAgentDraft() {
  const [chosen, setChosen] = useState('');
  const [note, setNote] = useState('');
  return { chosen, setChosen, note, setNote };
}

/**
 * The agent half of a send: a Claude routine, or one of the caller's own
 * subscriptions to the subject's trigger. Shared by the member page, the
 * activity feed and the organisation page.
 */
export function AgentPane({
  draft,
  subject = 'member',
  busy,
  onClose,
  onSend,
}: {
  draft: ReturnType<typeof useAgentDraft>;
  subject?: SendSubject;
  busy: boolean;
  onClose: () => void;
  onSend: (destination: { destinationId: string; note?: string }) => Promise<void>;
}) {
  const event = AGENT_EVENT[subject];
  const destinations = useDestinations();
  const routines = (destinations.data?.destinations ?? []).filter(
    (d) => d.type === 'claude_routine' && d.disabledAt === null,
  );
  // An install without the delivery service has no subscriptions to offer, and
  // that is not an error worth showing over the routines it does have.
  const subscriptions = useSendableSubscriptions(event);
  const agents = subscriptions.isError ? [] : subscriptions.sendable;
  const loading = destinations.isPending || (subscriptions.isPending && !subscriptions.isError);
  const { chosen, setChosen, note, setNote } = draft;
  // Remember the initial default too. A refetch can reorder or remove options.
  const first = routines[0]?.id ?? agents[0]?.id ?? '';
  useEffect(() => {
    if (!loading && !destinations.isError && !chosen && first) setChosen(first);
  }, [loading, destinations.isError, chosen, first, setChosen]);
  const choice = chosen || first;
  const available = routines.some((r) => r.id === choice) || agents.some((a) => a.id === choice);
  const destinationId = available ? choice : '';
  const [failure, setFailure] = useState<string | null>(null);

  return (
    <>
      {destinations.isError ? (
        <p className="text-base text-ink">
          Could not read this workspace’s destinations: {destinations.error.message}
        </p>
      ) : !loading && routines.length === 0 && agents.length === 0 ? (
        <p className="text-base text-muted">
          <Link to="/destinations" className="text-accent-text">
            Add a Claude routine
          </Link>
          , or ask ChatGPT to subscribe to <code>{event}</code>.
        </p>
      ) : (
        <>
          <Field
            label={
              <Tooltip content={AGENT_HELP[subject]} docsHref={docsUrl('routing/send-to-agent')}>
                Agent
              </Tooltip>
            }
          >
            <Select
              disabled={busy || loading}
              value={destinationId}
              onChange={(e) => setChosen(e.target.value)}
            >
              {loading && <option value="">Loading agents…</option>}
              {!loading && (
                <HeldOption
                  value={choice}
                  choices={[...routines, ...agents].map((a) => a.id)}
                  loaded={!subscriptions.isError || choice.startsWith('cr_')}
                  requireReselection
                  unavailable="Agent unavailable. Choose another agent."
                />
              )}
              {routines.length > 0 && (
                <optgroup label="Claude routines">
                  {routines.map((r) => (
                    <option key={r.id} value={r.id}>
                      {routineLabel(r)}
                    </option>
                  ))}
                </optgroup>
              )}
              {agents.length > 0 && (
                <optgroup label="Your agent subscriptions">
                  {agents.map((s, i) => (
                    <option key={s.id} value={s.id}>
                      {`Agent subscription${agents.length > 1 ? ` ${i + 1}` : ''} · since ${new Date(s.createdAt).toLocaleDateString()}`}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>
          <Field label="What should it do? (optional)">
            <TextInput
              disabled={busy}
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              placeholder={AGENT_PLACEHOLDER[subject]}
            />
          </Field>
        </>
      )}

      {failure !== null && <p className="text-base text-ink">{failure}</p>}

      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={busy || loading || destinations.isError || destinationId === ''}
          onClick={() => {
            setFailure(null);
            onSend({
              destinationId,
              ...(note.trim() === '' ? {} : { note: note.trim() }),
            }).catch((err: unknown) =>
              setFailure(err instanceof Error ? err.message : String(err)),
            );
          }}
        >
          {busy ? 'Sending…' : destinationId.startsWith('sub_') ? 'Send it' : 'Start the run'}
        </Control>
        <Control variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Control>
      </div>
    </>
  );
}
