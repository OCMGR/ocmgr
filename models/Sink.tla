-------------------------------- MODULE Sink --------------------------------
(***************************************************************************)
(* One person or company, and its one record in a CRM or warehouse.        *)
(* The sweep turns committed events into delivery rows, workers claim and  *)
(* send them, the destination can fail or answer too late, a person can    *)
(* switch the sink off and on and retry a failed row, and the subject can  *)
(* be erased (a person) or dissolved and come back (a company). A person   *)
(* can also archive the sink and make another one for the same connection  *)
(* and mapping, which writes the same record.                              *)
(*                                                                         *)
(* Code: packages/engine/src/sinks/selection.ts (sweep), delivery.ts       *)
(* (claim, call, settle), queries.ts (retry), configuration.ts (switch).   *)
(*                                                                         *)
(* Claims and settles are one transaction each. The graph fence orders a   *)
(* claim with an erasure, and the subject lock orders claims with each     *)
(* other, so each is one step here. The call is a step of its own.         *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  Workers,
  MaxChanges,    \* times the subject changes
  MaxAttempts,   \* MAX_SINK_ATTEMPTS
  MaxSwitches,   \* times the sink is switched off
  MaxRetries,    \* times a person retries a failed row
  Returns,       \* TRUE: a company, which can come back. FALSE: a person
  Sinks,         \* 1..n: how many sinks follow each other for this record
  \* The rules the code keeps. FALSE switches one off, to show what it is for.
  LeaseCovers,   \* the call always ends before its lease does
  InOrder,       \* a row waits for every earlier pending row of its subject
  OffKeeps,      \* switching the sink on brings back what being off skipped (K1)
  CleanupStays,  \* an erasure or dissolution never uses up its attempts (K2)
  ReturnChecked  \* a dissolution is not sent once the company is back and was
                 \* written again, and two sinks never clear and write one
                 \* record at the same time (K3)

Blank == 0
Nobody == "nobody"
Expired == "expired"

VARIABLES
  version,   \* what the subject looks like now
  alive,     \* not erased, not dissolved
  events,    \* committed events, in commit order
  sink,      \* the live sink; the ones before it are archived
  enabled,
  rows,      \* sink_deliveries for this subject, in sequence order
  pc,        \* worker -> [at, row, body]
  far,       \* the record at the destination
  switches, retries

vars == <<version, alive, events, sink, enabled, rows, pc, far, switches, retries>>
Idle == [at |-> "idle", row |-> 0, body |-> 0]

Init ==
  /\ version = 1 /\ alive = TRUE /\ sink = 1 /\ enabled = TRUE
  /\ events = <<[kind |-> "upsert", read |-> {}]>>
  /\ rows = <<>> /\ far = Blank
  /\ pc = [w \in Workers |-> Idle]
  /\ switches = 0 /\ retries = 0

Record(kind) == events' = Append(events, [kind |-> kind, read |-> {}])

Change ==
  /\ alive /\ version <= MaxChanges
  /\ version' = version + 1 /\ Record("upsert")
  /\ UNCHANGED <<sink, alive, enabled, rows, pc, far, switches, retries>>
Remove ==
  /\ alive /\ alive' = FALSE /\ Record("cleanup")
  /\ UNCHANGED <<sink, version, enabled, rows, pc, far, switches, retries>>
Return ==
  /\ Returns /\ ~alive /\ version <= MaxChanges
  /\ alive' = TRUE /\ version' = version + 1 /\ Record("upsert")
  /\ UNCHANGED <<sink, enabled, rows, pc, far, switches, retries>>
SwitchOff ==
  /\ enabled /\ switches < MaxSwitches
  /\ enabled' = FALSE /\ switches' = switches + 1
  /\ UNCHANGED <<sink, version, alive, events, rows, pc, far, retries>>
SwitchOn ==
  /\ ~enabled /\ enabled' = TRUE
  /\ rows' = IF OffKeeps
       THEN [i \in DOMAIN rows |->
               IF rows[i].status = "off" /\ rows[i].sink = sink THEN [rows[i] EXCEPT !.status = "pending"] ELSE rows[i]]
       ELSE rows
  /\ UNCHANGED <<sink, version, alive, events, pc, far, switches, retries>>

(* deleteSink, then createSink. A new sink reads what is recorded from now.*)
(* It must be verified and switched on first, so a call that the old one   *)
(* had already made has ended by then.                                     *)
Replace ==
  /\ sink + 1 \in Sinks /\ \A w \in Workers : pc[w].at # "call"
  /\ sink' = sink + 1 /\ enabled' = TRUE
  /\ events' = [i \in DOMAIN events |-> [events[i] EXCEPT !.read = @ \cup {sink + 1}]]
  /\ UNCHANGED <<version, alive, rows, pc, far, switches, retries>>

-----------------------------------------------------------------------------
(* sweepSinkEventsPage. A sink that is off or archived reads only the      *)
(* cleanup topic. Once it is on, the unread rest is read, oldest first. A  *)
(* cleanup is owed only if an attempt may have left a copy (sinkHasCopy).  *)
Live(s) == s = sink /\ enabled
Reads(s, i) == s <= sink /\ s \notin events[i].read /\ (Live(s) \/ events[i].kind = "cleanup")
(* Which cleanup a row is, or after how many of them a write was sent.     *)
Cuts(n) == Cardinality({i \in 1..n : events[i].kind = "cleanup"})
Copied(s) == \E i \in DOMAIN rows : rows[i].tried /\ rows[i].sink = s
Sweep(s) ==
  \E i \in DOMAIN events :
    /\ Reads(s, i) /\ \A j \in 1..(i - 1) : ~Reads(s, j)
    /\ events' = [events EXCEPT ![i].read = @ \cup {s}]
    /\ rows' = IF (events[i].kind = "upsert" /\ alive) \/ (events[i].kind = "cleanup" /\ Copied(s))
                 THEN Append(rows, [kind |-> events[i].kind, sink |-> s, status |-> "pending",
                                    attempts |-> 0, tried |-> FALSE, lease |-> Nobody,
                                    cuts |-> IF events[i].kind = "cleanup" THEN Cuts(i) ELSE 0])
                 ELSE rows
    /\ UNCHANGED <<sink, version, alive, enabled, pc, far, switches, retries>>

Free(r) == r.lease \in {Nobody, Expired}
Pending(i) == rows[i].status = "pending"

(* A cleanup first retires the earlier writes that nobody is sending.      *)
Retired(i) ==
  IF rows[i].kind = "cleanup"
    THEN [j \in DOMAIN rows |-> IF j < i /\ rows[j].sink = rows[i].sink /\ Pending(j) /\ rows[j].kind = "upsert" /\ Free(rows[j])
                                  THEN [rows[j] EXCEPT !.status = "skipped", !.lease = Nobody]
                                  ELSE rows[j]]
    ELSE rows
Behind(i, all) ==
  \E j \in DOMAIN all :
    /\ j # i /\ all[j].sink = all[i].sink /\ all[j].status = "pending"
    /\ (j < i \/ ~Free(all[j]))

(* The same record through another sink. A dissolution claims under the     *)
(* exclusive fence, so one step checks and claims. What another sink sent  *)
(* counts only if it was sent after the company was dissolved.             *)
CameBack(i) ==
  /\ ReturnChecked /\ rows[i].kind = "cleanup" /\ alive
  /\ \E j \in DOMAIN rows : /\ rows[j].kind = "upsert" /\ rows[j].status = "sent"
                             /\ IF rows[j].sink = rows[i].sink THEN j > i
                                                             ELSE rows[j].cuts >= rows[i].cuts
Busy(i) ==
  /\ ReturnChecked /\ Returns
  /\ \E j \in DOMAIN rows :
       /\ rows[j].sink # rows[i].sink /\ Pending(j) /\ rows[j].lease \in Workers
       /\ "cleanup" \in {rows[i].kind, rows[j].kind}

(* The real counter goes on for a cleanup. Here it stops at the limit.     *)
Unbounded(r) == CleanupStays /\ r.kind = "cleanup"
Least(n) == IF n > MaxAttempts THEN MaxAttempts ELSE n

Claim(w, i) ==
  /\ pc[w].at = "idle" /\ Pending(i) /\ Free(rows[i])
  /\ LET all == Retired(i) IN
     /\ ~CameBack(i) => ~Busy(i) /\ ~(InOrder /\ Behind(i, all))
     /\ IF CameBack(i) THEN rows' = [rows EXCEPT ![i].status = "skipped"] /\ UNCHANGED pc
        ELSE IF rows[i].kind = "upsert" /\ (~alive \/ ~Live(rows[i].sink))
          THEN /\ rows' = [all EXCEPT ![i].status = IF alive THEN "off" ELSE "skipped"]
               /\ UNCHANGED pc
          ELSE /\ IF rows[i].attempts >= MaxAttempts /\ ~Unbounded(rows[i])
                    THEN rows' = [all EXCEPT ![i].status = "failed"] /\ UNCHANGED pc
                    ELSE /\ rows' = [all EXCEPT ![i].attempts = Least(@ + 1), ![i].tried = TRUE,
                                                ![i].lease = w]
                         /\ pc' = [pc EXCEPT ![w] = [at |-> "call", row |-> i,
                                     body |-> IF rows[i].kind = "upsert" THEN version ELSE Blank]]
  /\ UNCHANGED <<sink, version, alive, events, enabled, far, switches, retries>>

(* The destination writes, or not, and says so, or not.                    *)
Call(w) ==
  /\ pc[w].at = "call"
  /\ \/ far' = pc[w].body /\ pc' = [pc EXCEPT ![w].at = "ok"]
     \/ far' = pc[w].body /\ pc' = [pc EXCEPT ![w].at = "error"]
     \/ UNCHANGED far /\ pc' = [pc EXCEPT ![w].at = "error"]
  /\ UNCHANGED <<sink, version, alive, events, enabled, rows, switches, retries>>

(* ownsSinkAttempt: only the exact claim may settle its row.               *)
Settle(w) ==
  /\ pc[w].at \in {"ok", "error"}
  /\ LET i == pc[w].row
         last == rows[i].attempts >= MaxAttempts IN
     rows' = IF rows[i].lease # w THEN rows
             ELSE IF pc[w].at = "ok"
               THEN [rows EXCEPT ![i].status = "sent", ![i].lease = Nobody,
                                 ![i].cuts = IF rows[i].kind = "upsert" THEN Cuts(Len(events)) ELSE @]
             ELSE IF ~last \/ Unbounded(rows[i]) THEN [rows EXCEPT ![i].lease = Nobody]
             ELSE [rows EXCEPT ![i].status = "failed", ![i].lease = Nobody]
  /\ pc' = [pc EXCEPT ![w] = Idle]
  /\ UNCHANGED <<sink, version, alive, events, enabled, far, switches, retries>>

Die(w) ==
  /\ pc[w].at # "idle" /\ pc' = [pc EXCEPT ![w] = Idle]
  /\ UNCHANGED <<sink, version, alive, events, enabled, rows, far, switches, retries>>
Expire(i) ==
  /\ Pending(i) /\ rows[i].lease \in Workers
  /\ LET w == rows[i].lease IN LeaseCovers => ~(pc[w].at = "call" /\ pc[w].row = i)
  /\ rows' = [rows EXCEPT ![i].lease = Expired]
  /\ UNCHANGED <<sink, version, alive, events, enabled, pc, far, switches, retries>>

(* retrySinkDelivery                                                       *)
Retry(i) ==
  /\ rows[i].status = "failed" /\ retries < MaxRetries
  /\ retries' = retries + 1
  /\ rows' = [rows EXCEPT ![i].status = "pending", ![i].attempts = 0]
  /\ UNCHANGED <<sink, version, alive, events, enabled, pc, far, switches>>

Next ==
  \/ Change \/ Remove \/ Return \/ SwitchOff \/ SwitchOn \/ Replace
  \/ \E s \in Sinks : Sweep(s)
  \/ \E w \in Workers : Call(w) \/ Settle(w) \/ Die(w) \/ \E i \in DOMAIN rows : Claim(w, i)
  \/ \E i \in DOMAIN rows : Expire(i) \/ Retry(i)
Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Nothing is left that the sweep or a worker would do on its own.         *)
Quiet ==
  /\ \A s \in Sinks, i \in DOMAIN events : ~Reads(s, i)
  /\ \A i \in DOMAIN rows : ~Pending(i)
  /\ \A w \in Workers : pc[w].at = "idle"

(* SK-2, SK-7. The destination ends with the latest state, unless the last *)
(* write used up its attempts, which the row shows.                        *)
EndsCurrent ==
  LET mine == {i \in DOMAIN rows : rows[i].sink = sink}
      last == CHOOSE i \in mine : \A j \in mine : j <= i IN
  (* A new sink says nothing before its first change.                      *)
  Quiet /\ enabled /\ alive /\ mine # {} /\ rows[last].status # "failed"
    => far = version

(* SK-5. The destination ends without the erased person, or the dissolved  *)
(* company, and nobody has to press anything.                              *)
EndsClean == Quiet /\ ~alive => far = Blank

(* SK-2. An older state never replaces a newer one.                        *)
NeverBack == [][far' # Blank => far' >= far]_far
=============================================================================
