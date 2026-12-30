import { useState } from 'react';
import { useConnections, useCreateRoutingRule, useDiscoveredTargets } from '../../api/queries.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { docsUrl } from '../../lib/docs.js';
import { isMessagingConnection, messagingLabel, provider } from '../../lib/messaging.js';
import { uiErrorMessage } from '../../lib/ui-error-text.js';
import { Field, Select } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { DestinationSummary } from '../../ui/SlackTargetPicker.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { useMemberRules } from './routing.js';

export function NotifyMember({ memberId, memberName }: { memberId: string; memberName: string }) {
  const session = useSession();
  const connections = useConnections();
  const rules = useMemberRules(memberId);
  const create = useCreateRoutingRule();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState('');
  const [followed, setFollowed] = useState(false);
  const email = session.data?.user?.email;
  const slack = (connections.data?.connections ?? []).filter(isMessagingConnection);
  const connection = open && chosen ? slack.find((c) => c.id === chosen) : slack[0];
  function close() {
    if (create.isPending) return;
    setOpen(false);
  }
  const discovery = useDiscoveredTargets(open ? connection?.id : undefined);
  const owner = activeWorkspace(session.data)?.role === 'owner';
  // The rule name is opaque identity metadata, never the community member's name.
  const ruleName = `Notify ${session.data?.user?.id ?? 'me'} about member ${memberId}`;
  const following = followed || rules.data?.rules.some((r) => r.enabled && r.name === ruleName);
  const why = !owner
    ? 'Ask an owner to turn this on.'
    : connections.isError
      ? "Couldn't check messaging connections."
      : connections.isPending
        ? 'Checking messaging connections.'
        : !connection
          ? 'Connect Slack or Teams to be notified.'
          : !email
            ? 'Sign in with an address on your team to be notified.'
            : undefined;
  return (
    <>
      <Tooltip
        content={why ?? 'DMs you in Slack or Teams when this person does something, on any source.'}
        docsHref={docsUrl('routing/notify-me', 'follow-one-person')}
        disabledReason={why !== undefined}
      >
        <Control
          disabled={why !== undefined || create.isPending || following}
          onClick={() => {
            setChosen(connection?.id ?? '');
            setOpen(true);
          }}
        >
          {following ? 'Following' : 'Notify me'}
        </Control>
      </Tooltip>
      {open && (
        <Overlay title={`Follow ${memberName}`} onClose={close} width="max-w-[480px]">
          <Field label={`${messagingLabel(slack)} connection`}>
            <Select
              value={chosen || connection?.id || ''}
              disabled={create.isPending}
              onChange={(e) => {
                create.reset();
                setChosen(e.target.value);
              }}
            >
              <HeldOption
                value={chosen}
                choices={slack.map((c) => c.id)}
                loaded={connections.isSuccess}
              />
              {slack.map((c) => (
                <option key={c.id} value={c.id}>
                  {provider(c)} · {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <DestinationSummary
            connection={connection}
            details={discovery.data?.details}
            target="Your direct messages"
          />
          <p className="text-base">
            Follow new contributions using your staff account with the same email as your Datum
            sign-in.
            {provider(connection) === 'Teams' &&
              ' Teams requires a different account to send the notifications.'}
          </p>
          {create.error && <ErrorLine>{uiErrorMessage(create.error)}</ErrorLine>}
          <div className="flex justify-end gap-2">
            <Control disabled={create.isPending} onClick={close}>
              Cancel
            </Control>
            <Control
              variant="solid"
              disabled={!connection || create.isPending}
              onClick={() => {
                if (!email || !connection) return;
                create.mutate(
                  {
                    name: ruleName,
                    filter: { member: memberId },
                    destinationConnectionId: connection.id,
                    destinationUserEmail: email,
                    ...(session.data?.user?.name
                      ? { destinationUserName: session.data.user.name }
                      : {}),
                  },
                  {
                    onSuccess: () => {
                      setFollowed(true);
                      setOpen(false);
                      toast({ message: `Following ${memberName}` });
                    },
                  },
                );
              }}
            >
              {create.isPending ? 'Setting up…' : 'Follow'}
            </Control>
          </div>
        </Overlay>
      )}
    </>
  );
}
