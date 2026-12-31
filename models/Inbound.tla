------------------------------- MODULE Inbound -------------------------------
(***************************************************************************)
(* One stored webhook delivery after another, from arrival to deletion.    *)
(* The source can stop answering, a person can pause the connection, edit  *)
(* the same custom value, replay a delivery or erase the member, and a     *)
(* queue job or a worker can disappear.                                    *)
(*                                                                         *)
(* Code (packages/engine/src): inbound.ts, inbound-jobs.ts,                *)
(* connection-activation.ts, labels.ts.                                    *)
(*                                                                         *)
(* A worker has two steps. The first reads the delivery and asks the       *)
(* source for the rest of it, which can take seconds. The second is the    *)
(* transaction that saves. All deliveries set one custom value of one      *)
(* member, because that shows which delivery came last.                    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Deliveries, Workers,
  Refused,       \* deliveries that the source refuses for good
  DownAsks,      \* how often a delivery can meet a source that is down
  Pauses, Edits, Replays, Erasures, Losses,
  Limits,        \* how often the source asks Datum to slow down
  Retries,       \* tries after the first while the source is down; 0 is the old code
  \* Each switch is TRUE in the code. FALSE removes that protection.
  KeepNewer,     \* a delivery does not replace a value newer than its arrival
  HoldUnderLock, \* a delivery is held only if the connection is paused then
  RecheckDone,   \* the save checks again that nobody saved the delivery
  RecheckErased, \* the save checks again for an erasure
  CountOnce,     \* two workers with one delivery count one try, not two
  KeepCount,     \* a rate limit between two outages leaves the count alone
  Recovery,      \* a delivery without a queue job gets one
  Ledger         \* the source can send a delivery twice; the second is dropped

VARIABLES
  clock,    \* counts arrivals and edits
  state,    \* delivery -> where it is
  arrived,  \* delivery -> clock when it arrived
  tries,    \* delivery -> tries while the source was down
  met,      \* delivery -> the tries that really happened, one for each time it was due
  jobs,     \* deliveries with a queue job
  w,        \* worker -> the delivery it works on, and what it learned
  value,    \* clock of the custom value that is stored, 0 for none
  latest,   \* clock of the newest thing that should be stored
  up, active, erased,
  saves,    \* delivery -> how often it was saved
  allowed,  \* delivery -> how often it may be saved
  pauses, edits, replays, losses, limits
vars == <<clock, state, arrived, tries, met, jobs, w, value, latest, up, active, erased,
          saves, allowed, pauses, edits, replays, losses, limits>>

None == "none"
Idle == [at |-> "idle", d |-> None, seen |-> 0]
Zero == [d \in Deliveries |-> 0]
Init ==
  /\ clock = 0 /\ state = [d \in Deliveries |-> "absent"] /\ arrived = Zero /\ tries = Zero
  /\ met = Zero /\ jobs = {} /\ w = [x \in Workers |-> Idle] /\ value = 0 /\ latest = 0
  /\ up = TRUE /\ active = TRUE /\ erased = FALSE /\ saves = Zero /\ allowed = Zero
  /\ pauses = Pauses /\ edits = Edits /\ replays = Replays /\ losses = Losses /\ limits = Limits

(* ------------------------------ the source ------------------------------ *)
\* The delivery and its queue job are two steps. The job can fail to be sent.
Arrive(d) ==
  /\ state[d] = "absent" /\ ~erased /\ clock' = clock + 1
  /\ state' = [state EXCEPT ![d] = "waiting"] /\ arrived' = [arrived EXCEPT ![d] = clock + 1]
  /\ allowed' = [allowed EXCEPT ![d] = 1]
  /\ UNCHANGED <<tries, met, jobs, w, value, latest, up, active, erased, saves, pauses, edits, replays, losses, limits>>
Send(d) ==
  /\ state[d] = "waiting" /\ tries[d] = 0 /\ d \notin jobs /\ jobs' = jobs \cup {d}
  /\ UNCHANGED <<clock, state, arrived, tries, met, w, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>
\* The source did not see the answer and sends the same delivery again.
SendAgain(d) ==
  /\ ~Ledger /\ ~erased /\ state[d] \in {"saved", "deleted"} /\ state' = [state EXCEPT ![d] = "waiting"]
  /\ UNCHANGED <<clock, arrived, tries, met, jobs, w, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>
Toggle ==
  /\ up' = ~up
  /\ UNCHANGED <<clock, state, arrived, tries, met, jobs, w, value, latest, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>

(* ------------------------------- a worker ------------------------------- *)
Leave(x) == w' = [w EXCEPT ![x] = Idle]
Start(x, d) ==
  /\ w[x] = Idle /\ d \in jobs /\ jobs' = jobs \ {d}
  /\ w' = [w EXCEPT ![x] =
       IF state[d] # "waiting" THEN Idle
       ELSE [at |-> IF active THEN "ask" ELSE "hold", d |-> d, seen |-> tries[d]]]
  /\ UNCHANGED <<clock, state, arrived, tries, met, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>
\* A paused connection keeps its deliveries until it is active again.
Hold(x) ==
  LET d == w[x].d IN
  /\ w[x].at = "hold" /\ Leave(x)
  /\ IF state[d] = "waiting" /\ (HoldUnderLock => ~active)
     THEN state' = [state EXCEPT ![d] = "held"] /\ UNCHANGED jobs
     ELSE jobs' = jobs \cup {d} /\ UNCHANGED state
  /\ UNCHANGED <<clock, arrived, tries, met, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>
\* A try counts only for a worker that read the delivery when it was due.
Ask(x) ==
  LET d == w[x].d
      due == w[x].seen = tries[d]
  IN
  /\ w[x].at = "ask"
  /\ \/ /\ up /\ d \notin Refused /\ w' = [w EXCEPT ![x].at = "save"]
        /\ UNCHANGED <<state, tries, met, jobs, limits>>
     \/ /\ up /\ d \in Refused /\ Leave(x)
        /\ state' = IF state[d] = "waiting" THEN [state EXCEPT ![d] = "failed"] ELSE state
        /\ UNCHANGED <<tries, met, jobs, limits>>
     \/ /\ up /\ limits > 0 /\ limits' = limits - 1 /\ Leave(x)
        /\ IF state[d] # "waiting" THEN UNCHANGED <<tries, jobs>>
           ELSE /\ jobs' = jobs \cup {d}
                /\ tries' = IF KeepCount THEN tries ELSE [tries EXCEPT ![d] = 0]
        /\ UNCHANGED <<state, met>>
     \/ /\ ~up /\ met[d] < DownAsks /\ Leave(x)
        /\ IF state[d] # "waiting" \/ (CountOnce /\ ~due) THEN UNCHANGED <<state, tries, met, jobs>>
           ELSE /\ met' = IF due THEN [met EXCEPT ![d] = @ + 1] ELSE met
                /\ IF tries[d] >= Retries
                   THEN state' = [state EXCEPT ![d] = "failed"] /\ UNCHANGED <<tries, jobs>>
                   ELSE tries' = [tries EXCEPT ![d] = @ + 1] /\ jobs' = jobs \cup {d} /\ UNCHANGED state
        /\ UNCHANGED limits
  /\ UNCHANGED <<clock, arrived, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses>>
Save(x) ==
  LET d == w[x].d
      skip == (RecheckDone /\ state[d] # "waiting") \/ (RecheckErased /\ erased)
  IN
  /\ w[x].at = "save" /\ Leave(x)
  /\ IF skip THEN UNCHANGED <<state, value, latest, saves>>
     ELSE /\ state' = [state EXCEPT ![d] = "saved"] /\ saves' = [saves EXCEPT ![d] = @ + 1]
          /\ value' = IF KeepNewer /\ value > arrived[d] THEN value ELSE arrived[d]
          /\ latest' = IF latest > arrived[d] THEN latest ELSE arrived[d]
  /\ UNCHANGED <<clock, arrived, tries, met, jobs, up, active, erased, allowed, pauses, edits, replays, losses, limits>>
\* A process stops, or a queue job is lost.
Lose ==
  /\ losses > 0 /\ losses' = losses - 1
  /\ \/ \E x \in Workers : w[x] # Idle /\ Leave(x) /\ UNCHANGED jobs
     \/ \E d \in jobs : jobs' = jobs \ {d} /\ UNCHANGED w
  /\ UNCHANGED <<clock, state, arrived, tries, met, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, limits>>
\* Every minute. A second job for a delivery that a worker has is harmless.
Recover(d) ==
  /\ Recovery /\ state[d] = "waiting" /\ d \notin jobs /\ jobs' = jobs \cup {d}
  /\ UNCHANGED <<clock, state, arrived, tries, met, w, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>
\* After 14 days, whatever became of it.
Delete(d) ==
  /\ state[d] \in {"saved", "failed"} /\ state' = [state EXCEPT ![d] = "deleted"]
  /\ UNCHANGED <<clock, arrived, tries, met, jobs, w, value, latest, up, active, erased, saves, allowed, pauses, edits, replays, losses, limits>>

(* -------------------------------- people -------------------------------- *)
Pause ==
  /\ active /\ pauses > 0 /\ active' = FALSE /\ pauses' = pauses - 1
  /\ UNCHANGED <<clock, state, arrived, tries, met, jobs, w, value, latest, up, erased, saves, allowed, edits, replays, losses, limits>>
\* Activation releases what is held, in the same transaction.
Resume ==
  /\ ~active /\ active' = TRUE
  /\ state' = [d \in Deliveries |-> IF state[d] = "held" THEN "waiting" ELSE state[d]]
  /\ UNCHANGED <<clock, arrived, tries, met, jobs, w, value, latest, up, erased, saves, allowed, pauses, edits, replays, losses, limits>>
Edit ==
  /\ edits > 0 /\ ~erased /\ edits' = edits - 1
  /\ clock' = clock + 1 /\ value' = clock + 1 /\ latest' = clock + 1
  /\ UNCHANGED <<state, arrived, tries, met, jobs, w, up, active, erased, saves, allowed, pauses, replays, losses, limits>>
\* A replay keeps the time of arrival and starts its tries again.
Replay(d) ==
  /\ replays > 0 /\ ~erased /\ state[d] \in {"saved", "failed"} /\ replays' = replays - 1
  /\ state' = [state EXCEPT ![d] = "waiting"] /\ tries' = [tries EXCEPT ![d] = 0]
  /\ met' = [met EXCEPT ![d] = 0] /\ allowed' = [allowed EXCEPT ![d] = @ + 1]
  /\ UNCHANGED <<clock, arrived, jobs, w, value, latest, up, active, erased, saves, pauses, edits, losses, limits>>
Erase ==
  /\ Erasures > 0 /\ ~erased /\ erased' = TRUE /\ value' = 0 /\ latest' = 0
  /\ state' = [d \in Deliveries |-> IF state[d] = "absent" THEN "absent" ELSE "cleared"]
  /\ UNCHANGED <<clock, arrived, tries, met, jobs, w, up, active, saves, allowed, pauses, edits, replays, losses, limits>>

Work == \/ \E x \in Workers : Hold(x) \/ Ask(x) \/ Save(x) \/ \E d \in Deliveries : Start(x, d)
        \/ \E d \in Deliveries : Recover(d)
Next ==
  \/ Work \/ Toggle \/ Lose \/ Pause \/ Resume \/ Edit \/ Erase
  \/ \E d \in Deliveries : Arrive(d) \/ Send(d) \/ SendAgain(d) \/ Delete(d) \/ Replay(d)
Spec == Init /\ [][Next]_vars
\* The source answers again and again, and a paused connection is resumed.
Fair ==
  /\ Spec /\ WF_vars(Resume) /\ WF_vars(~up /\ Toggle)
  /\ \A d \in Deliveries : SF_vars(Recover(d))
  /\ \A x \in Workers : /\ WF_vars(Hold(x)) /\ SF_vars(Ask(x)) /\ WF_vars(Save(x))
                        /\ \A d \in Deliveries : SF_vars(Start(x, d))

(* ------------------------------- rules ---------------------------------- *)
Tries == IF Retries = 0 THEN 1 ELSE Retries
\* A delivery fails only if the source refused it or was down for every try.
OutageLosesNothing == \A d \in Deliveries : state[d] = "failed" => d \in Refused \/ met[d] > Tries
\* And it is not tried for longer than that.
TriesEnd == \A d \in Deliveries : met[d] <= Tries + 1
\* The stored value is the newest one that arrived or that somebody typed.
NewestWins == value = latest
\* Nothing stays held on an active connection.
HeldOnlyWhilePaused == active => \A d \in Deliveries : state[d] # "held"
\* A delivery is saved once, and once more for each replay.
SavedOnce == \A d \in Deliveries : saves[d] <= allowed[d]
\* Nothing about an erased member is stored again.
StaysGone == erased => value = 0
\* Every delivery that arrived is worked off, whatever is lost on the way.
EveryDeliveryEnds == \A d \in Deliveries : (state[d] = "waiting") ~> (state[d] # "waiting")
=============================================================================
