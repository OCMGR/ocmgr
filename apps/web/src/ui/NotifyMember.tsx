import { useState } from 'react';
import { useConnections, useCreateRoutingRule } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { isMessagingConnection, provider } from '../lib/messaging.js';
import { uiErrorMessage } from '../lib/ui-error-text.js';
import { HeldOption } from './HeldOption.js';
import { Control } from './primitives.js';
import { useToast } from './Toast.js';
export function NotifyMember({ memberId, memberName }: { memberId: string; memberName: string }) {
  const session = useSession();
  const connections = useConnections();
  const create = useCreateRoutingRule();
  const toast = useToast();
  const email = session.data?.user?.email;
  // The Web API connector, as the send-card picker chooses it: an export is a
  // `slack` source too, and a rule pointed at one is refused every time.
  const choices = (connections.data?.connections ?? []).filter(isMessagingConnection);
  const [chosen, setChosen] = useState('');
  const slack = chosen ? choices.find((c) => c.id === chosen) : choices[0];
  const service = provider(slack);
  /*
   * Routing rules require `admin` on every surface; a `member` has `write`
   * only. Keep the button disabled with a reason so a member sees the access
   * boundary without making a request that must return 403.
   */
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const why = !owner
    ? 'Only a workspace owner can set up notifications, because they post into Slack or Teams.'
    : slack === undefined
      ? 'Connect Slack or Teams to be told when this person contributes.'
      : email === undefined
        ? 'Sign in with an address on your team to be notified.'
        : undefined;
  return (
    <span title={why} className="inline-flex">
      {(choices.length > 1 || (chosen && !slack)) && (
        <select
          aria-label="Messaging connection"
          className="rounded-control border border-rule bg-ground p-2 text-base text-ink"
          value={chosen || slack?.id || ''}
          onChange={(e) => setChosen(e.target.value)}
        >
          <HeldOption
            value={chosen}
            choices={choices.map((c) => c.id)}
            loaded={connections.isSuccess}
          />
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {provider(c)} · {c.name}
            </option>
          ))}
        </select>
      )}
      <Control
        disabled={why !== undefined || create.isPending}
        onClick={() => {
          if (!owner || slack === undefined || email === undefined) return;
          create.mutate(
            {
              /*
               * Not the member's name: a rule's name is free text that
               * `redact_member()` never reaches, so a name put there would
               * outlive this person's erasure. The rule list reads the name
               * from the profile instead, which erasure does clear.
               */
              name: `Notify ${email} about member ${memberId.slice(0, 8)}`,
              filter: { member: memberId },
              destinationConnectionId: slack.id,
              destinationUserEmail: email,
            },
            {
              onSuccess: () =>
                toast({
                  message: `You will get a ${service} message when “${memberName}” contributes.`,
                }),
              onError: (e) => toast({ message: uiErrorMessage(e) }),
            },
          );
        }}
      >
        {create.isPending ? 'Setting up…' : 'Notify me about this person'}
      </Control>
    </span>
  );
}
