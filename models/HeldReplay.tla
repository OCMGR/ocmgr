----------------------------- MODULE HeldReplay -----------------------------
(***************************************************************************)
(* One destination that is switched off and on while events are recorded,   *)
(* published and delivered.                                                *)
(*                                                                         *)
(* Code: packages/events/src/held.ts, publish.ts, log.ts, outpost.ts and   *)
(* Outpost v1.11.1 (internal/publishmq/eventhandler.go,                    *)
(* internal/deliverymq/messagehandler.go, internal/deliverymq/retry.go).   *)
(*                                                                         *)
(* Every time is one tick of `clock`, so no two are equal. "15 minutes     *)
(* ago" is the variable `recent`: TimePasses moves everything recorded so  *)
(* far outside the lookback of a disable we make ourselves.                *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Events,        \* event ids
  MaxHolds,      \* how many times the destination may be switched off
  MaxFails,      \* how many delivery attempts the endpoint may refuse
  MaxPasses,     \* how many times 15 minutes may pass
  MaxCrashes,    \* how many publishes may lose their result
  QuietPass,     \* TRUE: 15 minutes never pass with work waiting in Outpost
  \* Repairs. TRUE is the code as it is; FALSE is the code before the repair,
  \* and gives the ordering that packages/events/test/held-orderings.test.ts
  \* reproduces.
  CarryUnfinished,  \* M2: a new window covers an unfinished earlier catch-up
  WindowByPublish,  \* M1: the lookback also uses the time of publication
  KeepSkipFence,    \* M3: "deliver" keeps the fence of an earlier skip
  QuietEnableDelivers, \* M4: enabling without a choice catches up; it does not skip
  ResendFailed      \* M5: catch-up sends an event whose attempts all failed and
                    \* whose retry is gone; the window reaches back to them

None == 0
HoldIds == 1..MaxHolds
Ids == Events \X (0..MaxHolds)   \* <<e, 0>> native id, <<e, h>> held_h_e

VARIABLES
  clock, recent, passes, fails, crashes,
  created,     \* event -> created_at tick (clock_timestamp at insert)
  visible,     \* events whose transaction has committed
  published,   \* events whose published_at is set
  publishedAt, \* event -> tick of published_at
  accepted,    \* transport ids whose Outpost idempotency key exists
  queue,       \* transport ids waiting in deliverymq
  retry,       \* transport ids with a scheduled Outpost retry
  attemptLag,  \* attempts made but not yet in the delivery log
  log,         \* attempts in the delivery log: <<id, ok>>
  arrived,     \* transport id -> successful deliveries at the endpoint
  enabled, fence,
  holds,       \* hold -> record; disabledAt = None means unused
  receipt,     \* hold -> event -> state
  sentAt,      \* hold -> event -> tick of the try that Outpost answered
  released,    \* <<e, h>> whose payload read committed, not yet at Outpost
  skipBroken   \* an event skipped for good was delivered afterwards

vars == <<clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
          queue, retry, attemptLag, log, arrived, enabled, fence, holds,
          receipt, sentAt, released, skipBroken>>

NoHold == [disabledAt |-> None, since |-> None, choice |-> "none",
           asked |-> FALSE, counted |-> FALSE, decidedAt |-> None, step |-> "none", enabledAt |-> None]

Used == {h \in HoldIds : holds[h].disabledAt # None}
Latest == IF Used = {} THEN 0 ELSE CHOOSE h \in Used : \A k \in Used : k <= h
Min(a, b) == IF a < b THEN a ELSE b
MinOf(S) == CHOOSE x \in S : \A y \in S : x <= y

Init ==
  /\ clock = 1 /\ recent = 1 /\ passes = 0 /\ fails = 0 /\ crashes = 0
  /\ created = [e \in Events |-> None] /\ visible = {}
  /\ published = {} /\ publishedAt = [e \in Events |-> None] /\ accepted = {} /\ queue = {} /\ retry = {}
  /\ attemptLag = {} /\ log = {}
  /\ arrived = [i \in Ids |-> 0]
  /\ enabled = TRUE /\ fence = None
  /\ holds = [h \in HoldIds |-> NoHold]
  /\ receipt = [h \in HoldIds |-> [e \in Events |-> "none"]]
  /\ sentAt = [h \in HoldIds |-> [e \in Events |-> None]]
  /\ released = {} /\ skipBroken = FALSE

(* recordEvent, log.ts:125. created_at is stamped at the insert; nobody    *)
(* can read the event until its transaction commits.                       *)
Create(e) ==
  /\ created[e] = None
  /\ clock' = clock + 1
  /\ created' = [created EXCEPT ![e] = clock + 1]
  /\ UNCHANGED <<sentAt, recent, passes, fails, crashes, published, publishedAt, accepted, queue, retry,
                 attemptLag, log, arrived, enabled, fence, holds, receipt,
                 released, skipBroken, visible>>
Commit(e) ==
  /\ created[e] # None /\ e \notin visible
  /\ visible' = visible \cup {e}
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, published, publishedAt,
                 accepted, queue, retry, attemptLag, log, arrived, enabled,
                 fence, holds, receipt, released, skipBroken>>

TimePasses ==
  /\ passes < MaxPasses
  /\ QuietPass => queue = {} /\ attemptLag = {}
  /\ \A e \in Events : created[e] # None => e \in visible  \* no 15-minute transactions
  /\ clock' = clock + 1 /\ recent' = clock + 1 /\ passes' = passes + 1
  /\ UNCHANGED <<sentAt, fails, crashes, created, visible, published, publishedAt, accepted, queue, retry, attemptLag,
                 log, arrived, enabled, fence, holds, receipt, released,
                 skipBroken>>

(* eventhandler.go Handle: match first. No match leaves no idempotency key.*)
Match(e) == enabled /\ (fence = None \/ created[e] >= fence)
Accept(e, h) ==
  LET id == <<e, h>> IN
  IF Match(e) /\ id \notin accepted
    THEN accepted' = accepted \cup {id} /\ queue' = queue \cup {id}
    ELSE UNCHANGED <<accepted, queue>>

(* publishChunk / publishEvent, publish.ts. A lost result leaves the row   *)
(* pending and the same id is published again.                             *)
Publish(e) ==
  /\ e \in visible /\ e \notin published
  /\ Accept(e, 0)
  /\ \/ /\ published' = published \cup {e} /\ clock' = clock + 1
        /\ publishedAt' = [publishedAt EXCEPT ![e] = clock + 1]
        /\ UNCHANGED crashes
     \/ /\ crashes < MaxCrashes /\ crashes' = crashes + 1
        /\ UNCHANGED <<published, publishedAt, clock>>
  /\ UNCHANGED << sentAt, recent, passes, fails, created, visible, retry, attemptLag,
                 log, arrived, enabled, fence, holds, receipt, released,
                 skipBroken>>

(* An event a completed skip promised never to send.                       *)
SkippedForGood(e) ==
  \E h \in Used : /\ holds[h].choice = "skip" /\ holds[h].asked
                  /\ holds[h].enabledAt # None
                  /\ created[e] > holds[h].disabledAt
                  /\ created[e] < holds[h].decidedAt

(* messagehandler.go Handle: a disabled destination drops the task, also   *)
(* when the task is a retry. Nothing is logged and nothing is rescheduled. *)
Deliver(id) ==
  /\ id \in queue
  /\ queue' = queue \ {id}
  /\ IF ~enabled
       THEN UNCHANGED <<attemptLag, arrived, retry, fails, skipBroken>>
       ELSE \/ /\ arrived' = [arrived EXCEPT ![id] = @ + 1]
               /\ attemptLag' = attemptLag \cup {<<id, TRUE>>}
               /\ skipBroken' = (skipBroken \/ SkippedForGood(id[1]))
               /\ UNCHANGED <<retry, fails>>
            \/ /\ fails < MaxFails
               /\ fails' = fails + 1
               /\ attemptLag' = attemptLag \cup {<<id, FALSE>>}
               /\ retry' = retry \cup {id}
               /\ UNCHANGED <<arrived, skipBroken>>
  /\ UNCHANGED <<sentAt, clock, recent, passes, crashes, created, visible, published, publishedAt, accepted, log,
                 enabled, fence, holds, receipt, released>>

FlushLog ==
  /\ attemptLag # {}
  /\ log' = log \cup attemptLag /\ attemptLag' = {}
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 queue, retry, arrived, enabled, fence, holds, receipt,
                 released, skipBroken>>

(* retry.go: a retry waits for its prior attempt to reach the log.         *)
RetryDue(id) ==
  /\ id \in retry /\ <<id, FALSE>> \in log
  /\ retry' = retry \ {id} /\ queue' = queue \cup {id}
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 attemptLag, log, arrived, enabled, fence, holds, receipt,
                 released, skipBroken>>

Logged(e, ok) == \E a \in log : a[1][1] = e /\ a[2] = ok

(* setDestinationHeld(enabled = false) -> windowFor(observedAtDisable).    *)
(* `observed` = FALSE is discoverDestinationHolds: the full 72 hours.      *)
LastSkip == LET S == {holds[h].decidedAt : h \in {k \in Used : holds[k].choice = "skip"}}
            IN IF S = {} THEN None ELSE CHOOSE x \in S : \A y \in S : y <= x
(* unfinishedSince: what an earlier catch-up has not recorded, has not     *)
(* sent, or gave to Outpost too recently to know that it was delivered.    *)
(* The code keeps the time of the first try and adds the time for which    *)
(* one ID is tried again. That is never later than the time used here.     *)
Owed(h, e) ==
  /\ created[e] >= holds[h].since
  /\ \/ receipt[h][e] \in {"none", "held", "cancelled", "sending"}
     \/ receipt[h][e] \in {"published", "skipped"} /\ sentAt[h][e] >= recent
Disable(observed) ==
  /\ enabled /\ Latest < MaxHolds
  /\ LET h == Latest + 1
         now == clock + 1
         pending == {created[e] : e \in {x \in Events :
                       /\ x \in visible
                       /\ \/ x \notin published
                          \/ WindowByPublish /\ publishedAt[x] >= recent
                          \/ ResendFailed /\ Logged(x, FALSE) /\ ~Logged(x, TRUE)}}
         floor == MinOf({recent, now} \cup pending)
         carried == IF CarryUnfinished /\ Latest # 0 /\ holds[Latest].choice = "deliver"
                      THEN MinOf({floor} \cup {created[e] : e \in {x \in visible : Owed(Latest, x)}})
                      ELSE floor
     IN /\ holds' = [holds EXCEPT ![h] =
                       [NoHold EXCEPT !.disabledAt = now,
                                      !.since = IF observed THEN carried ELSE 1]]
        /\ clock' = now
  /\ enabled' = FALSE
  /\ UNCHANGED <<sentAt, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted, queue,
                 retry, attemptLag, log, arrived, fence, receipt, released,
                 skipBroken>>

(* setDestinationHeld(enabled = true), then enableHeld. The steps are      *)
(* separate transactions and remote calls. Recovery in processHeldPage     *)
(* resumes at the same step, so a crash needs no action of its own.        *)
Decided(h, c, asked) ==
  /\ clock' = clock + 1
  /\ holds' = [holds EXCEPT ![h].choice = c, ![h].decidedAt = clock + 1,
                            ![h].asked = asked, ![h].step = "decided"]
  /\ UNCHANGED <<sentAt, recent, passes, fails, crashes, created, visible, published, publishedAt,
                 accepted, queue, retry, attemptLag, log, arrived, enabled,
                 fence, receipt, released, skipBroken>>
Decide(c) ==
  LET h == Latest IN
  /\ h # 0 /\ ~enabled /\ holds[h].choice = "none"
  /\ Decided(h, c, TRUE)
(* Enabling without a choice: allowed when destinationWithHeld counts no   *)
(* events. The count and the decision are separate transactions. The code  *)
(* used to record the missing choice as "skip".                            *)
CountNone ==
  LET h == Latest IN
  /\ h # 0 /\ ~enabled /\ holds[h].choice = "none" /\ ~holds[h].counted
  /\ \A e \in visible : created[e] >= holds[h].since => receipt[h][e] = "attempted"
  /\ holds' = [holds EXCEPT ![h].counted = TRUE]
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published,
                 publishedAt, accepted, queue, retry, attemptLag, log, arrived,
                 enabled, fence, receipt, released, skipBroken>>
DecideUnasked ==
  LET h == Latest IN
  /\ h # 0 /\ ~enabled /\ holds[h].choice = "none" /\ holds[h].counted
  /\ Decided(h, IF QuietEnableDelivers THEN "deliver" ELSE "skip", FALSE)
SetFence ==
  LET h == Latest IN
  /\ h # 0 /\ holds[h].step = "decided"
  /\ fence' = IF holds[h].choice = "skip" THEN holds[h].decidedAt
              ELSE IF KeepSkipFence THEN LastSkip ELSE None
  /\ holds' = [holds EXCEPT ![h].step = "fenced"]
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 queue, retry, attemptLag, log, arrived, enabled, receipt,
                 released, skipBroken>>
RemoteEnable ==
  LET h == Latest IN
  /\ h # 0 /\ holds[h].step = "fenced"
  /\ enabled' = TRUE
  /\ holds' = [holds EXCEPT ![h].step = "remote"]
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 queue, retry, attemptLag, log, arrived, fence, receipt,
                 released, skipBroken>>
RecordEnabled ==
  LET h == Latest IN
  /\ h # 0 /\ holds[h].step = "remote"
  /\ clock' = clock + 1
  /\ holds' = [holds EXCEPT ![h].step = "done", ![h].enabledAt = clock + 1]
  /\ UNCHANGED <<sentAt, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted, queue,
                 retry, attemptLag, log, arrived, enabled, fence, receipt,
                 released, skipBroken>>

(* processHeldPage: a superseded hold is treated as skip and ends at the   *)
(* next hold's disable.                                                    *)
Choice(h) == IF h # Latest THEN "skip" ELSE holds[h].choice
Upper(h) == IF holds[h].enabledAt # None THEN holds[h].enabledAt
            ELSE IF h # Latest THEN holds[Latest].disabledAt ELSE clock + 1

InWindow(h, e) == e \in visible /\ created[e] >= holds[h].since
                  /\ created[e] < Upper(h)

RecordReceipt(h, e) ==
  /\ h \in Used /\ receipt[h][e] = "none" /\ InWindow(h, e)
  /\ receipt' = [receipt EXCEPT ![h][e] = "held"]
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 queue, retry, attemptLag, log, arrived, enabled, fence, holds,
                 released, skipBroken>>

(* attemptedIds plus aliases: attempts under the native id or any held id.  *)
(* The repair looks at the outcome: failed attempts count only while their *)
(* scheduled retry is still to come, and only once the destination is on:  *)
(* a retry that comes due before that is dropped. The code works it out    *)
(* from the time and number of the last attempt.                           *)
RetryAlive(e) == \E h \in 0..MaxHolds : <<e, h>> \in retry
Attempted(h, e) == \/ Logged(e, TRUE)
                   \/ /\ Logged(e, FALSE)
                      /\ ResendFailed => RetryAlive(e) /\ holds[h].step = "done"

(* The body of processHeldPage for one pending receipt.                    *)
Check(h, e) ==
  /\ h \in Used
  /\ receipt[h][e] \in {"held", "sending"}
       \cup (IF Choice(h) # "none" THEN {"cancelled"} ELSE {})
  /\ <<e, h>> \notin released
  /\ LET next == IF Attempted(h, e) THEN "attempted"
                 ELSE IF Choice(h) = "none" THEN "cancelled"
                 ELSE IF Choice(h) = "skip" THEN "skipped"
                 ELSE "sending"
     IN /\ next = "sending" => holds[h].step = "done"
        /\ receipt' = [receipt EXCEPT ![h][e] = next]
        /\ released' = IF next = "sending" /\ enabled
                         THEN released \cup {<<e, h>>} ELSE released
        /\ receipt' # receipt \/ released' # released
  /\ UNCHANGED <<sentAt, clock, recent, passes, fails, crashes, created, visible, published, publishedAt, accepted,
                 queue, retry, attemptLag, log, arrived, enabled, fence, holds,
                 skipBroken>>

(* runHeldChunk: the targeted publish and its result. A duplicate counts   *)
(* as published, no match counts as skipped. A lost result leaves it       *)
(* `sending`.                                                              *)
SendHeld(e, h) ==
  /\ <<e, h>> \in released
  /\ released' = released \ {<<e, h>>}
  /\ Accept(e, h)
  /\ \/ /\ receipt' = [receipt EXCEPT ![h][e] =
                         IF Match(e) THEN "published" ELSE "skipped"]
        /\ clock' = clock + 1
        /\ sentAt' = [sentAt EXCEPT ![h][e] = clock + 1]
        /\ UNCHANGED crashes
     \/ /\ crashes < MaxCrashes /\ crashes' = crashes + 1
        /\ UNCHANGED <<receipt, clock, sentAt>>
  /\ UNCHANGED <<recent, passes, fails, created, visible, published, publishedAt,
                 retry, attemptLag, log, arrived, enabled, fence, holds, skipBroken>>

Automatic ==
  \/ \E e \in Events : Commit(e) \/ Publish(e)
  \/ \E id \in Ids : Deliver(id) \/ RetryDue(id)
  \/ FlushLog
  \/ SetFence \/ RemoteEnable \/ RecordEnabled
  \/ \E h \in HoldIds, e \in Events :
       RecordReceipt(h, e) \/ Check(h, e) \/ SendHeld(e, h)

Next ==
  \/ Automatic
  \/ \E e \in Events : Create(e)
  \/ TimePasses
  \/ \E o \in BOOLEAN : Disable(o)
  \/ \E c \in {"deliver", "skip"} : Decide(c)
  \/ CountNone \/ DecideUnasked

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
Quiet == ~ENABLED Automatic

Arrivals(e) == {h \in 0..MaxHolds : arrived[<<e, h>>] > 0}

(* Skip covers what was recorded before the destination came back on.      *)
Excused(e) == \E h \in Used : holds[h].choice = "skip" /\ holds[h].asked
                              /\ (holds[h].enabledAt = None \/ created[e] < holds[h].enabledAt)

(* EV-2, HD-5, HD-6. No event is lost. When all automatic work has finished and the          *)
(* destination is on, every recorded event reached it, unless a skip       *)
(* covered it.                                                             *)
NoEventLost ==
  (Quiet /\ enabled) =>
    \A e \in Events : created[e] # None => Arrivals(e) # {} \/ Excused(e)

(* HD-3.                                                                  *)
SkipHolds == ~skipBroken

(* One transport id is delivered successfully at most once inside the      *)
(* idempotency window.                                                     *)
NoRepeatOfOneId == \A i \in Ids : arrived[i] <= 1

(* HD-4. Documented as possible: ordinary publishing can race catch-up.          *)
NoRepeatOfOneEvent == \A e \in Events : Cardinality(Arrivals(e)) <= 1
=============================================================================
