------------------------------ MODULE Publish ------------------------------
(***************************************************************************)
(* One recorded event on its way to Outpost, with every kind of worker     *)
(* that may publish it: two drain lanes, the retry job that takes a failed *)
(* attempt over, and a person's explicit recovery. Workers die at any      *)
(* step, and results get lost.                                             *)
(*                                                                         *)
(* Code: packages/events/src/log.ts (claims, attempts, results),           *)
(* publish-batch.ts (lanes and handoff), jobs.ts (events.publish),         *)
(* publish.ts and recovery.ts, and Outpost v1.11.1.                        *)
(*                                                                         *)
(* A job row in pg-boss outlives its process: a job that dies is run again *)
(* under the same id until its retries are spent. A process that was only  *)
(* slow keeps going beside its replacement. `Zombie` steps are those.      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Lanes,         \* drain jobs, each with its own id
  MaxAttempts,   \* EVENT_PUBLISH_MAX_ATTEMPTS
  MaxRuns,       \* how often pg-boss runs one job
  MaxHours,      \* how many times the idempotency hour may pass
  MaxPeople,     \* explicit recoveries
  StopForever,   \* TRUE: Outpost may refuse the event for good
  \* The rules the code keeps. FALSE switches one off, to show what it is for.
  ClaimGuard,    \* an attempt needs the row's owner to be this job
  AttemptFirst,  \* the attempt is spent before the call, not after it
  PersonKeeps    \* a person's try leaves the event to automatic publishing (P1)

Child == "child"            \* the events.publish retry job
Person == "person"          \* explicit recovery, never an owner
Jobs == Lanes \cup {Child}
Workers == Jobs \cup {Person}
None == "none"

VARIABLES
  owner,        \* publish_job_id
  stale,        \* the owner's claim is older than 180 minutes
  fromStale,    \* publish_job_id is null, publish_claimed_at is not
  attempts,     \* spent attempts
  published,    \* published_at is set
  stopped,      \* publish_stopped_at is set
  job,          \* job -> "idle", "ready", "failed", "done"
  runs,         \* job -> runs started
  pc,           \* worker -> set of steps its live processes are at
  key,          \* Outpost holds the idempotency key
  hours, people,
  accepts       \* times Outpost accepted the event

vars == <<owner, stale, fromStale, attempts, published, stopped, job, runs,
          pc, key, hours, people, accepts>>

Init ==
  /\ owner = None /\ stale = FALSE /\ fromStale = FALSE /\ attempts = 0
  /\ published = FALSE /\ stopped = FALSE
  /\ job = [j \in Jobs |-> IF j \in Lanes THEN "ready" ELSE "idle"]
  /\ runs = [j \in Jobs |-> 0]
  /\ pc = [w \in Workers |-> {}]
  /\ key = FALSE /\ hours = 0 /\ people = 0
  /\ accepts = 0

Goto(w, from, to) == pc' = [pc EXCEPT ![w] = (@ \ {from}) \cup (IF to = "end" THEN {} ELSE {to})]
Row == <<owner, stale, fromStale, attempts, published, stopped>>
Queue == <<job, runs>>
Remote == <<key, accepts>>
Rest == <<hours, people>>

Open == ~published /\ ~stopped /\ attempts < MaxAttempts

(* automaticClaimable: no owner, and never attempted or released as stale. *)
Claimable == Open /\ owner = None /\ (attempts = 0 \/ fromStale)

-----------------------------------------------------------------------------
(* A pg-boss run. The job row stays "ready" until the run ends, so a       *)
(* replacement can start beside a process that expired but did not die.    *)
Start(j) ==
  /\ job[j] = "ready" /\ runs[j] < MaxRuns
  /\ pc[j] \cap {"claim"} = {}
  /\ runs' = [runs EXCEPT ![j] = @ + 1]
  /\ pc' = [pc EXCEPT ![j] = @ \cup {"claim"}]
  /\ job' = [job EXCEPT ![j] = "running"]
  /\ UNCHANGED <<Row, Remote, Rest>>

(* The run expires after 120 seconds. The process may still be alive.      *)
Expire(j) ==
  /\ job[j] = "running"
  /\ job' = [job EXCEPT ![j] = IF runs[j] < MaxRuns THEN "ready" ELSE "failed"]
  /\ UNCHANGED <<Row, runs, pc, Remote, Rest>>

Die(w, step) ==
  /\ step \in pc[w]
  /\ Goto(w, step, "end")
  /\ UNCHANGED <<Row, Queue, Remote, Rest>>

Finish(j) == job' = [job EXCEPT ![j] = IF @ = "running" THEN "done" ELSE @]

(* claimPublishDrain, ownedPublishDrain and claimAutomaticPublish: one     *)
(* locked update. A row the lane already owns comes back with its attempts *)
(* and, when it has any, goes straight to the handoff.                     *)
Claim(l) ==
  /\ "claim" \in pc[l] /\ l \in Lanes
  /\ IF Open /\ (owner = l \/ Claimable)
       THEN /\ owner' = l /\ stale' = FALSE /\ fromStale' = FALSE
            /\ Goto(l, "claim", IF attempts = 0 THEN "attempt" ELSE "handoff")
            /\ UNCHANGED <<attempts, published, stopped, Queue>>
       ELSE /\ Goto(l, "claim", "end") /\ Finish(l)
            /\ UNCHANGED <<Row, runs>>
  /\ UNCHANGED <<Remote, Rest>>

(* adoptPublishOwner, then claimAutomaticPublish. The child is enqueued by *)
(* a lane, whose id it carries.                                            *)
ClaimChild ==
  /\ "claim" \in pc[Child]
  /\ IF Open /\ owner \in Jobs
       THEN /\ owner' = Child /\ stale' = FALSE
            /\ Goto(Child, "claim", "attempt")
            /\ UNCHANGED <<fromStale, attempts, published, stopped, Queue>>
       ELSE /\ Goto(Child, "claim", "end") /\ Finish(Child)
            /\ UNCHANGED <<Row, runs>>
  /\ UNCHANGED <<Remote, Rest>>

(* attemptPublishChunk and markAttempted. A lane attempts only an event    *)
(* that was never attempted. A person needs no live owner.                 *)
MayAttempt(w) ==
  /\ ~published
  /\ IF w = Person
       THEN owner = None \/ stale \/ stopped \/ attempts >= MaxAttempts
       ELSE /\ ~stopped /\ attempts < MaxAttempts
            /\ ClaimGuard => owner \in {w, None}
            /\ w \in Lanes => attempts = 0
Attempt(w) ==
  /\ "attempt" \in pc[w]
  /\ IF MayAttempt(w)
       THEN /\ attempts' = IF AttemptFirst THEN attempts + 1 ELSE attempts
            /\ IF w = Person THEN /\ UNCHANGED <<owner, stale>>
                                 /\ fromStale' = (fromStale \/ (PersonKeeps /\ Claimable))
                             ELSE owner' = w /\ stale' = FALSE /\ fromStale' = FALSE
            /\ Goto(w, "attempt", "call")
            /\ UNCHANGED <<published, stopped, Queue>>
       ELSE /\ Goto(w, "attempt", "end")
            /\ IF w \in Jobs THEN Finish(w) ELSE UNCHANGED job
            /\ UNCHANGED <<Row, runs>>
  /\ UNCHANGED <<Remote, Rest>>

(* The publish. Outpost accepts an id once per hour. Its answer may be     *)
(* lost, or it may refuse the event for now or for good.                   *)
Call(w) ==
  /\ "call" \in pc[w]
  /\ \/ /\ key' = TRUE
        /\ accepts' = IF key THEN accepts ELSE accepts + 1
        /\ \/ Goto(w, "call", "accepted")
           \/ Goto(w, "call", "failed")
     \/ Goto(w, "call", "failed") /\ UNCHANGED Remote
     \/ StopForever /\ Goto(w, "call", "refused") /\ UNCHANGED Remote
  /\ UNCHANGED <<Row, Queue, Rest>>

Spent == IF AttemptFirst THEN attempts ELSE attempts + 1

(* markPublished / markPublishedChunk: any worker with an acceptance.      *)
Accepted(w) ==
  /\ "accepted" \in pc[w]
  /\ Goto(w, "accepted", "end")
  /\ IF published THEN UNCHANGED Row
     ELSE /\ published' = TRUE /\ stopped' = FALSE /\ owner' = None
          /\ stale' = FALSE /\ fromStale' = FALSE /\ attempts' = Spent
  /\ IF w \in Jobs THEN Finish(w) ELSE UNCHANGED job
  /\ UNCHANGED <<runs, Remote, Rest>>

(* markFailed. A lane hands a retryable failure to the child; the child    *)
(* throws, and pg-boss runs it again.                                      *)
Failed(w) ==
  /\ "failed" \in pc[w]
  /\ Goto(w, "failed", IF w \in Lanes THEN "handoff" ELSE "end")
  /\ attempts' = IF published THEN attempts ELSE Spent
  /\ job' = IF w = Child /\ job[Child] = "running"
              THEN [job EXCEPT ![Child] = IF runs[Child] < MaxRuns THEN "ready" ELSE "failed"]
              ELSE job
  /\ UNCHANGED <<owner, stale, fromStale, published, stopped, runs, Remote, Rest>>
Refused(w) ==
  /\ "refused" \in pc[w]
  /\ Goto(w, "refused", "end")
  /\ attempts' = IF published THEN attempts ELSE Spent
  /\ stopped' = (stopped \/ ~published)
  /\ IF w \in Jobs THEN Finish(w) ELSE UNCHANGED job
  /\ UNCHANGED <<owner, stale, fromStale, published, runs, Remote, Rest>>

(* processPage: ownedPublishState, then enqueue events.publish. The queue  *)
(* is "short" and keyed on the event, so an enqueue beside a waiting child *)
(* coalesces, and the lane then fails and is run again.                    *)
Handoff(l) ==
  /\ "handoff" \in pc[l]
  /\ Goto(l, "handoff", "end")
  /\ IF ~(Open /\ owner = l) THEN Finish(l) /\ UNCHANGED runs
     ELSE IF job[Child] = "ready"
       THEN /\ job' = [job EXCEPT ![l] = IF @ # "running" THEN @
                                         ELSE IF runs[l] < MaxRuns THEN "ready" ELSE "failed"]
            /\ UNCHANGED runs
       ELSE /\ job' = [job EXCEPT ![Child] = "ready", ![l] = IF @ = "running" THEN "done" ELSE @]
            /\ runs' = [runs EXCEPT ![Child] = 0]
  /\ UNCHANGED <<Row, Remote, Rest>>

-----------------------------------------------------------------------------
(* Every live run refreshes the claim, so an owner turns stale only when   *)
(* its job is over or nobody ran it. A process that is only slow is not    *)
(* live for this purpose: nothing refreshes its claim.                     *)
GoStale ==
  /\ owner # None /\ ~stale /\ hours < MaxHours
  /\ stale' = TRUE /\ key' = FALSE /\ hours' = hours + 1
  /\ UNCHANGED <<owner, fromStale, attempts, published, stopped, Queue, pc,
                 people, accepts>>
KeyExpires ==
  /\ key /\ hours < MaxHours
  /\ key' = FALSE /\ hours' = hours + 1
  /\ UNCHANGED <<Row, Queue, pc, people, accepts>>

(* reclaimStalePublishOwners, then events.sweep offers the row to a lane.  *)
Reclaim ==
  /\ Open /\ owner # None /\ stale
  /\ owner' = None /\ stale' = FALSE /\ fromStale' = (attempts > 0)
  /\ UNCHANGED <<attempts, published, stopped, Queue, pc, Remote, Rest>>
Sweep(l) ==
  /\ Claimable /\ job[l] \in {"done", "failed", "idle"}
  /\ job' = [job EXCEPT ![l] = "ready"] /\ runs' = [runs EXCEPT ![l] = 0]
  /\ UNCHANGED <<Row, pc, Remote, Rest>>

Recover ==
  /\ people < MaxPeople /\ ~published
  /\ people' = people + 1
  /\ pc' = [pc EXCEPT ![Person] = @ \cup {"attempt"}]
  /\ UNCHANGED <<Row, Queue, Remote, hours>>

Work(w) ==
  \/ w \in Lanes /\ (Claim(w) \/ Handoff(w))
  \/ w = Child /\ ClaimChild
  \/ Attempt(w) \/ Call(w) \/ Accepted(w) \/ Failed(w) \/ Refused(w)

Next ==
  \/ \E w \in Workers : Work(w)
  \/ \E w \in Workers : \E s \in pc[w] : Die(w, s)
  \/ \E j \in Jobs : Start(j) \/ Expire(j)
  \/ \E l \in Lanes : Sweep(l)
  \/ Reclaim \/ GoStale \/ KeyExpires \/ Recover

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* EV-2. An event that is not published always has somebody to do it: a    *)
(* live process, a job that will run, a sweep that can offer it, a claim   *)
(* that will turn stale, or a recorded stop that a person can see.         *)
SomebodyLeft ==
  \/ published \/ stopped \/ attempts >= MaxAttempts
  \/ Claimable
  \/ owner # None

(* EV-3. Inside the idempotency hour, Outpost accepts the event once.      *)
OncePerHour == accepts <= 1 + hours

(* An event marked published was accepted.                                 *)
PublishedMeansAccepted == published => accepts > 0

(* The attempt limit holds for automatic work, whatever dies.              *)
AttemptLimit == attempts <= MaxAttempts + people
=============================================================================
