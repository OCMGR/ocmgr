-------------------------------- MODULE Runs --------------------------------
(***************************************************************************)
(* One event that an agent handles in one or two runs, while the agent     *)
(* reports progress, asks people for a decision, and hands a step to a     *)
(* second executor. Reports can be repeated, delayed or arrive in another  *)
(* order. The plan of the workflow can change at any moment.               *)
(*                                                                         *)
(* Code (packages/engine/src): workflow.ts, attention.ts,                  *)
(* automation-callback.ts, attention-job.ts.                               *)
(*                                                                         *)
(* A request is an entry in Needs attention that asks for a decision.      *)
(* Nobody can close one by hand: only the run that asked can.              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Reports,          \* reports that the agent sends for one run
  ExecutorReports,  \* reports that the second executor sends for one run
  MayEdit,          \* the plan of the workflow can change
  \* Each switch is TRUE in the code. FALSE removes that protection.
  AskAgain,         \* a second question on the same step opens its request again
  EndClosesAsks,    \* the end of a run closes the questions it no longer asks
  JobClosesAsks,    \* a job closes the questions of runs under an old plan, every minute
  NewRunClosesAsks, \* a new run closes the questions of the one before
  CheckLive,        \* a run that ended takes no more reports
  CheckOrder        \* a report older than the newest one is refused

Runs == {1, 2}
Steps == {"own", "handed"}
Live == {"running", "waiting"}
Ended == {"completed", "failed"}

VARIABLES
  latest,   \* the newest run, 0 before the first
  state,    \* run -> its state
  seq,      \* run -> sequence of the newest accepted report of the agent
  xseq,     \* run -> the same for the executor
  step,     \* run -> step -> "none", "ask" or "done"
  request,  \* run -> step -> "none", "open" or "closed"
  sent,     \* every report that was sent; each can arrive at any time, again and again
  seen,     \* reports that arrived at least once while the run could take them
  current,  \* the plan of these runs is still the newest one
  busy,     \* a report that has checked the plan and has not committed
  swept     \* the job ran, and nothing happened since
vars == <<latest, state, seq, xseq, step, request, sent, seen, current, busy, swept>>

None == [run |-> 0]
Init ==
  /\ latest = 0 /\ state = [r \in Runs |-> "none"]
  /\ seq = [r \in Runs |-> 0] /\ xseq = [r \in Runs |-> 0]
  /\ step = [r \in Runs |-> [s \in Steps |-> "none"]]
  /\ request = [r \in Runs |-> [s \in Steps |-> "none"]]
  /\ sent = {} /\ seen = {} /\ current = TRUE /\ busy = None /\ swept = FALSE

Count(r, who) == Cardinality({m \in sent : m.run = r /\ m.by = who})
Last(r, who) == CHOOSE m \in sent : m.run = r /\ m.by = who /\ m.n = Count(r, who)

\* The agent stops after the report that ends the run.
Send(r, s, a) ==
  /\ r <= latest /\ Count(r, "agent") < Reports
  /\ Count(r, "agent") > 0 => Last(r, "agent").state \notin Ended
  /\ s = "waiting" <=> (a = "ask" /\ s # "failed")
  /\ sent' = sent \cup {[run |-> r, by |-> "agent", n |-> Count(r, "agent") + 1,
                         state |-> s, step |-> "own", says |-> a]}
  /\ UNCHANGED <<latest, state, seq, xseq, step, request, seen, current, busy>>
SendExecutor(r, a) ==
  /\ r <= latest /\ Count(r, "executor") < ExecutorReports /\ a # "none"
  /\ sent' = sent \cup {[run |-> r, by |-> "executor", n |-> Count(r, "executor") + 1,
                         state |-> "running", step |-> "handed", says |-> a]}
  /\ UNCHANGED <<latest, state, seq, xseq, step, request, seen, current, busy>>

Close(open, kept) == [s \in Steps |-> IF open[s] = "open" /\ s \notin kept THEN "closed" ELSE open[s]]

\* The transaction of a report locks the event, so reports and new runs take
\* turns. The plan is a row of its own.
Begin(m) ==
  /\ busy = None /\ m \in sent /\ current /\ m.run = latest
  /\ CheckLive => state[m.run] \in Live
  /\ CheckOrder => m.n > (IF m.by = "agent" THEN seq ELSE xseq)[m.run]
  /\ busy' = m
  /\ UNCHANGED <<latest, state, seq, xseq, step, request, sent, seen, current>>
Commit ==
  /\ busy # None
  /\ LET m == busy
         r == m.run
         asked == IF m.says = "ask" THEN {m.step} ELSE {}
         ends == m.by = "agent" /\ m.state \in Ended
         \* An ended run keeps only what its last report asks.
         before == IF ends /\ EndClosesAsks THEN Close(request[r], asked) ELSE request[r]
     IN /\ step' = IF m.says = "none" THEN step ELSE [step EXCEPT ![r][m.step] = m.says]
        /\ request' = [request EXCEPT ![r] = [before EXCEPT ![m.step] =
             CASE m.says = "done" /\ @ = "open" -> "closed"
               [] m.says = "ask" /\ (@ = "none" \/ AskAgain) -> "open"
               [] OTHER -> @]]
        /\ IF m.by = "agent"
           THEN state' = [state EXCEPT ![r] = m.state] /\ seq' = [seq EXCEPT ![r] = m.n] /\ UNCHANGED xseq
           ELSE xseq' = [xseq EXCEPT ![r] = m.n] /\ UNCHANGED <<state, seq>>
        /\ seen' = seen \cup {m}
  /\ busy' = None /\ UNCHANGED <<latest, sent, current>>

Start ==
  /\ busy = None /\ current /\ latest < 2
  /\ latest' = latest + 1
  /\ state' = [state EXCEPT ![latest + 1] = "running"]
  /\ request' = IF latest = 0 \/ ~NewRunClosesAsks THEN request
                ELSE [request EXCEPT ![latest] = Close(@, {})]
  /\ UNCHANGED <<seq, xseq, step, sent, seen, current, busy>>

Edit ==
  /\ MayEdit /\ current /\ current' = FALSE
  /\ UNCHANGED <<latest, state, seq, xseq, step, request, sent, seen, busy>>
\* The job does not wait for a report that is in the air. The next run of the
\* job sees what that report opened.
Job ==
  /\ ~current /\ ~swept /\ swept' = TRUE
  /\ request' = IF JobClosesAsks THEN [r \in Runs |-> Close(request[r], {})] ELSE request
  /\ UNCHANGED <<latest, state, seq, xseq, step, sent, seen, current, busy>>

Step ==
  \/ \E r \in Runs, s \in Live \cup Ended, a \in {"none", "ask", "done"} : Send(r, s, a)
  \/ \E r \in Runs, a \in {"ask", "done"} : SendExecutor(r, a)
  \/ \E m \in sent : Begin(m)
  \/ Commit \/ Start \/ Edit
Next == (Step /\ swept' = FALSE) \/ Job
Spec == Init /\ [][Next]_vars

(* ------------------------------- rules ---------------------------------- *)
\* While a run waits for an answer, people see the question.
QuestionIsShown ==
  \A r \in Runs, s \in Steps :
    r = latest /\ current /\ state[r] \in Live /\ step[r][s] = "ask" => request[r][s] = "open"
\* An open request is one that the run still asks. After a change of the plan,
\* that is true again when the job has run.
RequestIsAlive ==
  \A r \in Runs, s \in Steps :
    request[r][s] = "open" =>
      /\ step[r][s] = "ask" /\ r = latest /\ (current \/ ~swept)
      /\ state[r] \in Live \/ (s = "own" /\ Last(r, "agent").says = "ask")
\* When every report arrived, the run shows what the last one said.
LastReportWins ==
  \A r \in Runs :
    busy = None /\ Count(r, "agent") > 0 /\ Last(r, "agent") \in seen
      => state[r] = Last(r, "agent").state
\* A run that ended does not change.
EndHolds == [][\A r \in Runs : state[r] \in Ended => state'[r] = state[r] /\ step'[r] = step[r]]_vars
=============================================================================
