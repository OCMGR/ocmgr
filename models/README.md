# Formal models

These TLA+ models describe the parts of Datum where the order of events matters most.
A model checker (TLC) tries every order of steps that the model allows, within small limits, and reports the first one that breaks a rule.

A model that passes does not prove that the code is correct. It proves that the design in the model is correct, for the limits in its configuration. The tests named below connect each model to the real code.

## Run them

1. Install Java 11 or later.
2. Download `tla2tools.jar` from the [TLA+ releases](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0).
3. Run `TLA2TOOLS_JAR=/path/to/tla2tools.jar models/check.sh`.

To run some of the configurations, give the start of their names, for example `models/check.sh HeldReplay.fail`.
Each file in `configs/` sets the limits for one run. A name with `.pass` must finish with nothing found. A name with `.fail` switches one repair off, and must find the faulty order again. This shows that the model can see the fault.

These models are not part of CI. Run them when you change the code that they describe.

## HeldReplay

A destination that is switched off and on again while events are recorded, published, delivered and retried.
Code: `packages/events/src/held.ts`, `packages/events/src/publish.ts` and Outpost 1.11.1.
Tests: `packages/events/test/held-orderings.test.ts` runs each faulty order against the real code and a real database. `held-random-orders.test.ts` in the same folder runs orders that a seed decides, also with more than one event, erasures and stopped processes. `apps/api/test/held-replay-live.test.ts` runs against a real Outpost.

| Rule | Meaning |
|---|---|
| `NoEventLost` | When all work has finished and the destination is on, every event arrived, unless a person chose "skip" for it. |
| `SkipHolds` | An event that a person skipped never arrives later. |
| `NoRepeatOfOneId` | One delivery ID is delivered at most once. |

The model found five faulty orders:

| | Order | Result before the repair |
|---|---|---|
| M1 | An event waits more than 15 minutes to be published. It is published just before the destination is switched off. | The event was lost. |
| M2 | A second disable comes before the catch-up of the first one finishes. | The events that were still waiting were lost. |
| M3 | A person chooses "skip". Later they switch the destination off and on again and choose "deliver". | Skipped events were delivered. |
| M4 | Nothing is held, so Datum does not ask. An event that was already being written is committed a moment later. | The event was lost. |
| M5 | A delivery fails. Its automatic retry comes due while the destination is off. | The event was lost, also after "deliver". |

What the model leaves out:

- More than one event at a time, more than two disables, and more than one destination. Paging through a large backlog in commit order is not modelled.
- Outpost work that waits in its queue for more than 15 minutes before a disable (`QuietPass`). An event in that state can still be lost.
- The end of an automatic retry schedule, the 72-hour limit, erasure, and the one-hour limit of Outpost's duplicate check.
- Retries by a person.
- A second copy of one event with a different delivery ID. This can happen when ordinary publishing and catch-up run at the same time. The two copies have the same `event_id`. The model can show it with the `NoRepeatOfOneEvent` rule, which no configuration requires.
- A changed retry schedule in Outpost. The code assumes the default one.
- When the window opens back to a failed delivery (M5). The model does this in the disable step. The code does it when the catch-up job runs, or when a person switches the destination on, so that a disable does not wait for the delivery history. The job looks again for ten minutes, because a failure can reach the history late.
- A delivery history that takes more than ten seconds to read. The catch-up job then sends nothing in that run.
- Two clocks. The code compares retry times from Outpost with its own time for the enable. When a retry came due within the last ten minutes, or is due within two minutes of the enable, it waits for the delivery history to show if the retry ran.
- An attempt that is not in the delivery history yet when a person switches the destination off and on quickly. The model finds this repeat only with `NoRepeatOfOneEvent`. The code waits: for one minute after a disable, catch-up sends no event that Outpost already has and that has no attempt in the history.
- An attempt that reaches the delivery history more than a minute late. Outpost writes again for up to five minutes when its log store is down. An event that arrived in that time can be sent once more.
- An event whose transaction stays open for more than 15 minutes (`TimePasses`).
- Rows from an older release: a window that was opened, and receipts that were recorded, before the repairs.

## Publish

One recorded event on its way to Outpost. Two drain jobs, the retry job and a person who publishes by hand all compete for it. Any of them can die at any step.
Code: `packages/events/src/log.ts`, `publish-batch.ts`, `publish.ts`, `jobs.ts` and `recovery.ts` in the same folder.
Tests: `packages/events/test/publish-drain.test.ts` runs the faulty order against the real code and a real database.

| Rule | Meaning |
|---|---|
| `SomebodyLeft` | An event that is not published has an owner, can be claimed, used all its attempts, or shows a permanent refusal. |
| `OncePerHour` | Outpost accepts one event at most once in each hour of its duplicate check. |
| `PublishedMeansAccepted` | Datum marks an event as published only after Outpost accepted it. |
| `AttemptLimit` | Automatic publishing does not use more than its attempt limit, whichever process dies. |

The model found one faulty order:

| | Order | Result before the repair |
|---|---|---|
| P1 | A person publishes an event by hand before automatic publishing reaches it. The call fails, or the process dies. | Automatic publishing never tried the event again. |

One more configuration switches off a rule that the code already keeps, to show what the rule is for.
`fail-attempt-after` counts an attempt after the call instead of before it.

What the model leaves out:

- The body of the event, and erasure while it is being sent. `publish-batch.test.ts` tests both.
- More than one event, the order of events, and the limits on how many events are sent at the same time.
- A paused subscription, a switched-off event service, and publishing again events that were recorded before the event service was set up.
- Time. A retry can come at any moment, and an owner can become stale at any moment after its last claim.
- The receipts for MCP and for Common Room, which have their own state.
- An event that Outpost accepted, but whose answer was lost for more than one hour. A new attempt then sends it again with the same ID. Receivers must ignore an ID that they already know.

## Sink

One person or company, and its one record in a CRM or warehouse. The sweep reads events, two workers send, the destination fails or answers too late, a person switches the sink off and on, retries a failed delivery or replaces the sink with a new one for the same record, and the person is erased or the company goes away and comes back.
Code: `packages/engine/src/sinks/selection.ts`, `delivery.ts`, `queries.ts` and `configuration.ts` in the same folder.
Tests: `packages/engine/test/sinks-orderings.test.ts` runs each faulty order against the real code and a real database.

| Rule | Meaning |
|---|---|
| `EndsCurrent` | When all work has finished and the sink is on, the destination has the latest state, unless the last write shows as failed. |
| `EndsClean` | When all work has finished, an erased person or a dissolved company has no live record left, and nobody had to press anything. |
| `NeverBack` | An older state never replaces a newer one. |

The model found three faulty orders:

| | Order | Result before the repair |
|---|---|---|
| K1 | A change is waiting to be sent. The sink is switched off and later on again. | That change was never sent. Changes recorded while the sink was off were sent. |
| K2 | A person is erased, or a company is dissolved, while the destination is down for more than about half an hour. | The erasure stopped after six attempts. The record stayed until somebody retried it. |
| K3 | After K2 the company comes back and its new record is sent, by the same sink or by one that replaced it. Then the old cleanup is sent: somebody retries it, or the archived sink still owes it. | The live record was cleared. |

`pass-old-version` lets a cleanup fail as an older release did, and `pass-replaced` has two sinks for one record.
Two more configurations switch off a rule that the code already keeps, to show what the rule is for.
`fail-lease` lets a call last longer than its lease, and `fail-order` sends a delivery before an earlier one for the same subject.

What the model leaves out:

- A destination that carries out a request after our call to it has ended. A late write can then replace a newer one.
- A company that returns without a change event, for example when the last community member stops being team. Another sink that writes it through a row from before the cleanup can then have its write cleared, until the company next changes.
- A sink that is replaced while a call of the old one is still running, and two live sinks that write the same record at the same time. Two connections to the same table do not see each other.
- Other rows of the same person. For a warehouse of activities, each activity is a record of its own, and the rules compare rows of one activity.
- Merges. A merge that fails six times stays failed until a person retries it.
- Filters, backfills, batches of rows in one statement, and analytics destinations, which receive events and not one record.
- S3, where each delivery is an object of its own. A cleanup there clears only the objects of its own sink, and is never skipped.
- Holds for a missing credential, a sink that is not verified, and an administrator's confirmation.
- The rule that skips a write whose fields did not change since the last one that was sent.
- Time. A retry can come at any moment.

## Graph

Accounts and members while deliveries, the matcher, profile rebuilds, merges and undos by people, an enrichment answer and an erasure all work at the same time.
Code: `packages/db/src/workspace-lock.ts` and `cluster.ts`; `packages/engine/src/ingest.ts`, `match.ts`, `merge-members.ts`, `unmerge.ts`, `profiles.ts`, `redact.ts` and `enrichment.ts`.
Tests: `packages/engine/test/erasure-atomic.test.ts` stops an erasure at several points, against the real code and a real database. `concurrency-graph.test.ts` in the same folder runs orders that a seed decides.

| Rule | Meaning |
|---|---|
| `Partition` | Two accounts have the same member exactly when open links connect them. |
| `KeptApart` | A "not the same person" decision always wins. |
| `StaysGone` | Nothing about an erased account is stored, also not by a delivery or an answer that comes later. |
| `KeysGoLast` | The matching keys of an erased account are gone when its erasure has finished. |
| `ErasureFinishes` | Every erasure that began is finished, also when the process stops. |
| `ProfilesCurrent` | A profile matches the stored facts, unless a rebuild of it is waiting. |

The model found one faulty order:

| | Order | Result before the repair |
|---|---|---|
| E1 | The process stops between the two transactions of an erasure. | The matching keys, tags and segments stayed, and no CRM or webhook was told, until somebody erased the same member again. |

The repair is one transaction for the whole erasure. When the process stops, nothing is erased, and the person who asked sees that it failed. `fail-E1` runs the old two transactions. An erasure that an older release left half done is finished when somebody erases the same member again.

Every other order passes. Four more configurations switch off a protection that the code already has, to show what it is for:

- `fail-fence`: people and erasures do not wait for the other writers.
- `fail-reread`: a writer does not read again who owns an account after it has locked the member.
- `fail-tombstone`: a delivery checks for an erasure before it takes the lock and not after.
- `fail-lookup`: an enrichment answer is saved without a second check.

`pass-two-matchers` lets two matchers work at the same time, which the code does not allow. Nothing breaks, because each one reads again who owns an account after it has locked the member. The rule of one matcher is thus a second protection, and not the only one.

What the model leaves out:

- More than three accounts, and the same account read by two connections. The concurrency tests cover both.
- What the matcher decides. The model lets it link any two accounts that have keys.
- Deadlocks. The code locks members in the order of their IDs. The model takes all of them in one step.
- Organisations. Tags, segments, notes and custom values are in the [Labels](#labels) model.
- Duplicate accounts that an erasure takes with it, and merges and undos of a member that still holds an erased account.
- A rebuild of all matching keys after an upgrade. It holds the lock that keeps erasures out, page by page.
- Pinned links.

## Imports

Two queued imports, an import at a terminal, polls and webhooks for one source. A process can stop, and new posts can come at any moment.
Code: `packages/engine/src/backfill.ts`, `backfill-jobs.ts` and `runs.ts`; `packages/connectors/slack/src/api.ts` for the marks that a poll keeps.
Tests: `packages/engine/test/concurrency-backfill.test.ts` runs imports in random orders. `packages/engine/test/inbound-replay-races.test.ts` replays webhooks during an import and an erasure, which the model leaves out.

| Rule | Meaning |
|---|---|
| `WholeWalk` | When the last import ends, everything that the source had when somebody last imported from the beginning is in Datum. |
| `NoGap` | A post that is not in Datum is one that the next poll still reads. |
| `NoGapAfterLoss` | The same, when the marks are missing and the import history says where to begin. |

`fail-owner` shows one faulty order. A page that was read before an import started again saves its old position over the new one, and the new import skips pages.
The repair is in `movesPosition` in `backfill.ts`. A page always saves its rows, but it moves the position only when the position belongs to its own import or to an older one. The concurrency tests found the same order, and `packages/engine/test/concurrency-backfill.test.ts` runs it against the real code. A source that keeps marks did not have this fault. Its marks have a version of their own, which refuses the old page.

What the model leaves out:

- A replay of a stored webhook. The tests above cover it.
- A known limit of Slack: while live messages arrive, a poll moves a channel's mark to its newest live message. A message that Slack did not deliver before that one is not read by a poll. An import from the beginning reads it.
- More than one page in a channel, replies in threads, and channels that are added later.
- Changed settings, a paused connection, rate limits, and a page that is saved in more than one part.
- Rows that change at the source after they were read. The model only counts new ones.
- An import that a person starts from a named page. When a restart comes after it reads the connection and before it registers its run, it can take the position of the newer import, and pages are skipped until somebody imports from the beginning again.

## Access

One workspace while its owners remove, demote and invite people, and while people issue API keys and connect agents. Every request has two steps, as in the code: a first check, and then a transaction that locks the workspace. Anything can happen between the two.
Code: `packages/auth/src/scim.ts` (`wrapAdapter`), `live-access.ts`, `connectors.ts` and `enterprise-grants.ts` in the same folder; `packages/db/src/workspace-access.ts` and `api-keys.ts`.
Tests: `packages/auth/test/access-orderings.test.ts` runs each faulty order against the real code and a real database, and `apps/api/test/oauth-consent-race.test.ts` does it for the real **Allow** page. `last-owner-race.test.ts` and `departed-member-keys.test.ts` in the same folder, and `packages/cli/test/admin-users.test.ts`, test the same rules in other ways.

| Rule | Meaning |
|---|---|
| `OnlyOwners` | A change that needs an owner is made only by somebody who is an owner at that moment. |
| `KeysWithinRole` | A working API key never does more than the role of the person who issued it. |
| `KeysOfMembers` | A working API key belongs to somebody who is in the workspace. |
| `NothingFromBefore` | When somebody leaves and joins again, no agent from before works until they connect it again. |
| `DisconnectHolds` | An agent that somebody disconnected does not work again by itself. |
| `SomebodyOwns` | The workspace always has an owner. |

The model found six faulty orders:

| | Order | Result before the repair |
|---|---|---|
| A1 | Two owners remove or demote each other at the same time, and there is a third owner. | Both changes were made. The second one came from somebody who was no longer an owner. |
| A2 | A person accepts an invitation while its sender loses ownership. | The person joined with the role in the invitation. |
| A3 | An owner creates an API key while another owner demotes them. | The former owner got a working `admin` key. |
| A4 | An owner has an `admin` key and becomes a member. | The key kept working. |
| A5 | A person leaves and joins again later. | The agents that they connected before worked again. Only a SCIM removal ended them. |
| A6 | A person selects **Allow** for an agent while an owner removes them, and they join again later. | The agent worked. |

`fail-binding`, `fail-generation`, `fail-key-member`, `fail-key-removal` and `fail-last-owner` switch off protections that the code already had.

`fail-key-member` and `fail-last-owner` each switch off two protections, because either one is enough for that rule.

The model has one step for each change. The code takes several locks in it, always in this order: the workspace, the person, the membership, and then sessions, grants and keys. The tests hold one of those rows, to show that two changes do not block each other.

What the model leaves out:

- Requests that do not change who can use the workspace. An administrator's other requests are checked once, at the start.
- The scopes of an agent. Each request compares them with the person's role at that moment.
- MCP event subscriptions. They stop with the grant that made them.
- An invitation that is sent again, and the name of the workspace. Both check the owner like the other changes, and the tests cover them.
- Keys and agents from before this repair. A key above the role of its issuer keeps working until somebody revokes it or changes the role again.
- An invitation whose sender is not an owner any more. Nobody can accept it, but it can be accepted again if the sender becomes an owner again before it expires.
- Sessions, two-factor sign-in, and the rule that requires single sign-on.
- Permission that an owner gives to a workflow or a gateway.

## Runs

One event that an agent handles in one or two runs. The agent reports progress, asks people for a decision, and hands a step to a second executor. Reports can be repeated, delayed or arrive in another order, and the plan of the workflow can change. A request is an entry in Needs attention that asks for a decision. Nobody can close one by hand. Only the run that asked can.
Code: `packages/engine/src/workflow.ts`, `attention.ts`, `automation-callback.ts` and `attention-job.ts`.
Tests: `packages/engine/test/approval-orderings.test.ts` runs each faulty order against the real code and a real database.

| Rule | Meaning |
|---|---|
| `QuestionIsShown` | While a run waits for an answer, people see the question. |
| `RequestIsAlive` | An open request is one that its run still asks. After a change of the plan, this is true again when the job has run, within about a minute. |
| `LastReportWins` | When every report arrived, the run shows what the last one said. |
| `EndHolds` | A run that ended does not change. |

The model found three faulty orders:

| | Order | Result before the repair |
|---|---|---|
| R1 | An agent asks for approval, continues, and asks again on the same attempt of the same step. | The second question was not shown. |
| R2 | A run ends while a question is open. | The question stayed open, and nobody could close it. |
| R3 | The plan of a workflow changes while a run waits for an answer. | The run could not report any more, so its question stayed open. |

The run that ends asks nothing: if its last report still says that a step waits, no question opens.

`fail-new-run`, `fail-live` and `fail-order` switch off protections that the code already had.

What the model leaves out:

- Failures. They use the same code as questions, but a person can close them.
- The locks on single rows. The job skips the questions that a report holds, and takes the others 500 at a time. The tests run the job next to a report.
- The attempts of a step, and the reason of a question. A question replaces those of earlier attempts, and a late report of an earlier attempt decides nothing. The tests cover both.
- A run that ends as `skipped`. The code treats it like `completed`.
- A question whose event is older than 14 days. The run cannot answer it any more. The question stays visible on purpose.
- An agent whose key or subscription ends while it waits. Its questions stay open for the owners.
- The delivery to the agent, and the claim that n8n, Zapier and Discourse make before they start. `packages/engine/test/workflow-providers.performance.test.ts` tests the claim.
- More than two runs for one event, and more than three reports for each run.

## Approvals

Permission for agents to use the actions of one protected connection. Agents ask, owners decide, and agents call. A decision and a call each have two steps, and in between owners can lose their role, the connection can move to another account, and the service can change an action.
Code: `packages/engine/src/gateway-requests.ts`, `gateway-transport.ts`, `gateway-catalogue.ts` and `gateway.ts`.
Tests: `packages/engine/test/approval-orderings.test.ts`.

| Rule | Meaning |
|---|---|
| `OwnerDecides` | Whoever decides is an owner when the decision is saved. |
| `OneDecision` | A request is decided once, and never after it expired. |
| `ApprovedAsReviewed` | An approval gives what the owner reviewed, to the account that they saw. |
| `CallIsAllowed` | A call leaves only while it is allowed. |

The model found one faulty order:

| | Order | Result before the repair |
|---|---|---|
| R4 | An owner decides, and loses ownership while Datum asks the service for its actions. | The decision was saved. |

The other `fail` configurations switch off protections that the code already had.

What the model leaves out:

- What a call may read about a member, and what its answer shows. The gateway tests cover both.
- The moment between a changed action at the service and the next call. Each call compares the action with the approved one, but the service can change it after that.
- An agent that is disconnected after it asked. An owner can still approve the request, because the permission belongs to the connection and not to the agent.
- A gateway without a protected policy.

## Inbound

A stored webhook from its arrival to its deletion. The source can stop answering, a person can pause the connection, change the same custom value, replay a delivery or erase the member, and a queue job or a worker can disappear.
Code: `packages/engine/src/inbound.ts`, `inbound-jobs.ts`, `connection-activation.ts` and `labels.ts`.
Tests: `packages/engine/test/inbound-orderings.test.ts`.

| Rule | Meaning |
|---|---|
| `OutageLosesNothing` | A delivery does not fail because the source was down for a short time. Two workers with one delivery count one try. A reply that breaks off is an outage. An address that Datum refuses to call, and a rate limit, are not. |
| `TriesEnd` | A delivery that a source never answers is not tried for ever, also when the source asks Datum to slow down in between. |
| `NewestWins` | An older delivery does not replace a newer custom value. |
| `HeldOnlyWhilePaused` | A delivery waits only while its connection is paused. |
| `SavedOnce` | A delivery is saved once, and once more for each replay. |
| `StaysGone` | A delivery stores nothing about an erased member. |
| `EveryDeliveryEnds` | Every delivery is saved, refused or deleted in the end. |

The model found two faulty orders:

| | Order | Result before the repair |
|---|---|---|
| I1 | A delivery names a record that Datum must read from the source, and the source is down for some minutes. | The delivery failed for good, until a person replayed it. |
| I2 | A delivery waits, or fails and is replayed. A newer delivery or a person changes the same custom value first. | The old value replaced the new one. |

Datum now tries such a delivery again for about six hours. It keeps a custom value that is newer than the arrival of the delivery.

`fail-count` and `fail-reset` show two faults of the first version of the retries: two workers used two tries at once, and a rate limit started the count again.
The other `fail` configurations switch off protections that the code already had.

What the model leaves out:

- A custom value that somebody cleared, or a tag that somebody took off. Nothing records when, so an older delivery can bring it back.
- The value of another person that waits on a merged member. A delivery that is older than the waiting value of its own person does not show. A test covers this.
- Clocks. Two of our machines can differ by up to five minutes.
- How long a try waits. A source that asks for a longer wait gets it, also when a person pauses the connection in between. Tests cover both.
- Sources that read the current facts when they work on a delivery. An old delivery cannot bring old facts there.
- What a person sees during an outage. Needs attention shows the delivery only after the last try.
- The short retries inside one try, and the fair share between workspaces.

## Labels

Which person a note, a tag and a custom value belong to while people merge members, undo merges and erase somebody.
Code: `packages/db/src/label-origins.ts`, `labels.ts`, `erasure-labels.ts` and `erasure-subjects.ts`; `packages/engine/src/label-returns.ts`, `labels.ts`, `unmerge.ts` and `redact.ts`.
Tests: `packages/engine/test/label-returns.test.ts` runs orders that a seed decides against the real code and a real database. `LABEL_SEEDS=1-200` searches for longer. `erasure-label-returns.test.ts` and `erasure-adversarial.test.ts` in the same folder have the erasures.
`packages/engine/test/concurrency-graph.test.ts` replays account moves and label writes to check notes, tags, custom values and hand-picked memberships after concurrent operations and crashes (LB).

A member ID names one account, its anchor. What somebody writes on a member is about that account. A merge writes the account on each row that it moves, and the member that the row was written on. When both members have the same tag, segment or custom field, one row shows and the other one waits in `label_duplicates`. An undo sends each row to the member that has its account.

| Rule | Meaning |
|---|---|
| `NoteWithItsPerson` | A note is on the member of the person that it was written about. |
| `TagWithItsPeople` | A member shows the tag exactly when a person on it has it. |
| `ValueWithItsPerson` | A member shows the custom value of a person on it. A person who is alone on a member has their own value. |
| `NothingStays` | An erasure removes every note that somebody wrote or changed while the erased person was on its member. |
| `OthersKeepTheirs` | An erasure removes no other note. A merge that only moved a note is no reason to remove it. |

The model describes one old fault:

| | Order | Result before the repair |
|---|---|---|
| L1 | Two members are merged, and the merge is undone. | The notes, tags, segments and custom values that the merge had moved stayed with the wrong person. |

The other `fail` configurations each leave out one part of the repair:

- `fail-origin`: a second merge writes its own account over the first one, so a row goes to the wrong person.
- `fail-wait`: a merge drops the second of two equal rows.
- `fail-follow`: the rows that wait behind a row do not go with it to the next member.
- `fail-uncover`: when the row that shows goes back to its person, the row behind it is lost.
- `fail-take`: a tag that somebody took off comes back, because another person's row waited behind it.
- `fail-replace`: a custom value that somebody replaced comes back.
- `fail-carry`: an erasure takes a move of a note for a change of it, and removes other people's notes.
- `fail-spans`: an erasure looks at the member that a note is on now, and not at the one that it was written on.
- `fail-trail`: the same for a later change of a note.

What the model leaves out:

- An undo after which the anchor is not on the member that keeps the ID. What people wrote while the accounts were together stays with the ID. `erasure-split-moves.test.ts` covers this order.
- Segments, which follow the same rules as tags, and the status of a person in a segment. The random tests cover segments.
- Erasures of a tag or a custom value on another member. The tests named above cover them.
- An undo that makes more than one new member at once, and the undo of many merges. The random tests cover both.
- Merges from before the account was recorded. Their rows stay where they are.
- A worker of the release before, which can run for some minutes beside the new schema. The hourly `analytics.refresh` job sends the rows that it left behind to their people.
