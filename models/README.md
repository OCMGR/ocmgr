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
Tests: `packages/events/test/held-orderings.test.ts` runs each faulty order against the real code and a real database.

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
