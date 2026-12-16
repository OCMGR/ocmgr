import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useDestinations, useSendableSubscriptions } from '../../api/queries.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { docsUrl } from '../../lib/docs.js';
import { webHref } from '../../lib/href.js';
import { messagingLabel } from '../../lib/messaging.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { SlackTargetPicker } from '../../ui/SlackTargetPicker.js';
import type { ToastSpec } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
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
    'A Claude routine starts one run about this organisation, on your Claude plan: its name, domain and id. Your own agent subscription (ChatGPT) gets one organisation.sent event. Your note goes with it.',
};

const AGENT_PLACEHOLDER: Record<SendSubject, string> = {
  member: 'draft a reply to their last issue',
  activity: 'draft a reply to this',
  organisation: 'summarise what they have asked about lately',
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
  const session = webHref(result.sessionUrl);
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
    setConnectionId,
    chosen,
    kind,
    setKind,
    destination,
    setDestination,
    note,
    setNote,
    failure,
    setFailure,
    targets,
    options,
  } = useSendCard();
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
        <AgentPane subject={subject} busy={agentBusy} onClose={onClose} onSend={onSendToAgent} />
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
              </Link>{' '}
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
              <label className="flex flex-col gap-1.5">
                <span className="text-base text-muted">A line of your own (optional)</span>
                <input
                  disabled={busy}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="worth a reply"
                  className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
                />
              </label>
            </>
          )}

          {failure !== null && <p className="text-base text-ink">{failure}</p>}

          <div className="flex items-center gap-2">
            <Control
              variant="solid"
              disabled={busy || chosen === undefined || !options.some((o) => o.id === destination)}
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

/** What a routine is called in the picker: its own instructions, else its trigger. */
function routineLabel(routine: { target: string | null; config?: Record<string, string> }) {
  const instructions = routine.config?.instructions?.trim().split('\n')[0] ?? '';
  if (instructions !== '')
    return instructions.length > 60 ? `${instructions.slice(0, 59)}…` : instructions;
  const trigger = routine.target?.match(/trig_[A-Za-z0-9_-]+/)?.[0];
  return trigger === undefined ? 'Claude routine' : `Routine ${trigger}`;
}

/**
 * The agent half of a send: a Claude routine, or one of the caller's own
 * subscriptions to the subject's trigger. Shared by the member page, the
 * activity feed and the organisation page.
 */
export function AgentPane({
  subject = 'member',
  busy,
  onClose,
  onSend,
}: {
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
  const [chosen, setChosen] = useState('');
  const destinationId = chosen === '' ? (routines[0]?.id ?? agents[0]?.id ?? '') : chosen;
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState<string | null>(null);

  return (
    <>
      {destinations.isError ? (
        <p className="text-base text-ink">
          Could not read this workspace’s destinations: {destinations.error.message}
        </p>
      ) : !loading && routines.length === 0 && agents.length === 0 ? (
        <p className="text-base text-muted">
          <Link to="/settings" search={{ section: 'destinations' }} className="text-accent-text">
            Add a Claude routine
          </Link>
          , or ask ChatGPT to subscribe to <code>{event}</code>.
        </p>
      ) : (
        <>
          <label className="flex flex-col gap-1.5">
            <span className="text-base text-muted">
              <Tooltip content={AGENT_HELP[subject]} docsHref={docsUrl('routing/send-to-agent')}>
                Agent
              </Tooltip>
            </span>
            <select
              disabled={busy || loading}
              value={destinationId}
              onChange={(e) => setChosen(e.target.value)}
              className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
            >
              {loading && <option value="">Loading agents…</option>}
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
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-base text-muted">What should it do? (optional)</span>
            <input
              disabled={busy}
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              placeholder={AGENT_PLACEHOLDER[subject]}
              className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
            />
          </label>
        </>
      )}

      {failure !== null && <p className="text-base text-ink">{failure}</p>}

      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={busy || destinationId === ''}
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
