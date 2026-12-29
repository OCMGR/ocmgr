------------------------------ MODULE Imports ------------------------------
(***************************************************************************)
(* Imports of one source that overlap: walks from the queue, an import     *)
(* that somebody runs at a terminal, polls and live webhooks.              *)
(*                                                                         *)
(* Code (packages/engine/src): backfill.ts, backfill-jobs.ts, runs.ts.     *)
(* Code (packages/connectors/slack/src): api.ts, for the poll marks.       *)
(*                                                                         *)
(* A source has channels, read in order, one page each. New posts can come *)
(* at any moment. A moment in time is written as the number of posts that  *)
(* each channel had then.                                                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  Channels,     \* how many channels, read in the order 1, 2, ...
  Posts,        \* the most posts in a channel
  Queued,       \* queued imports that can be active together
  Heads,        \* imports that the queue starts
  Terminals,    \* imports that somebody runs at a terminal
  Stops,        \* how many times a process stops
  Loads,        \* the most pages that are started
  Marks,        \* TRUE: a poll reads each channel only from its mark (Slack)
                \* FALSE: every import reads the whole source
  StateLost,    \* how many times the marks are lost
  CursorCheck   \* a page is refused if another import moved the position

C == 1..Channels
Walkers == Queued \cup {"terminal"}
None == [c \in C |-> Posts + 1]                       \* later than any moment

VARIABLES
  posts,   \* channel -> posts at the source now
  stored,  \* channel -> posts in Datum
  cur,     \* the saved position: next channel (0 is none), poll or walk, and its start
  marks,   \* what a poll knows: walked, since, and a mark for each channel
  w,       \* importer -> its page
  runs,    \* the import history, oldest first
  asked,   \* the moment when the last import from the beginning started
  heads, terminals, stops, lost
vars == <<posts, stored, cur, marks, w, runs, asked, heads, terminals, stops, lost>>

NoCur == [k |-> 0, poll |-> FALSE, start |-> None]
NoMarks == [walked |-> FALSE, since |-> None, mark |-> [c \in C |-> Posts + 1]]
Idle == [at |-> "idle", head |-> FALSE, fresh |-> TRUE, cur |-> NoCur, marks |-> NoMarks,
         read |-> 0, run |-> 0]

Init ==
  /\ posts = [c \in C |-> 1] /\ stored = [c \in C |-> {}]
  /\ cur = NoCur /\ marks = NoMarks /\ w = [x \in Walkers |-> Idle]
  /\ runs = <<>> /\ asked = [c \in C |-> 0]
  /\ heads = Heads /\ terminals = Terminals /\ stops = Stops /\ lost = StateLost

(* ------------------------------ the source ------------------------------ *)
Post(c) ==
  /\ posts[c] < Posts /\ posts' = [posts EXCEPT ![c] = @ + 1]
  /\ UNCHANGED <<stored, cur, marks, w, runs, asked, heads, terminals, stops, lost>>
\* A webhook can come late, twice or never. It does not move a mark. It only
\* adds posts, so the rule for imports without marks does not need it.
Webhook(c) ==
  /\ Marks /\ \E n \in 1..posts[c] : n \notin stored[c] /\ stored' = [stored EXCEPT ![c] = @ \cup {n}]
  /\ UNCHANGED <<posts, cur, marks, w, runs, asked, heads, terminals, stops, lost>>

(* ------------------------------- a page --------------------------------- *)
\* runs.ts lastCompletedIngestAt: where to begin when the marks are lost.
Done(before) == {i \in 1..before : runs[i].done}
Max(S) == CHOOSE i \in S : \A j \in S : j <= i
Seed ==
  LET last == Max(Done(Len(runs)))
      prior == {i \in Done(Len(runs)) : i < last}
      first == IF prior = {} THEN 1 ELSE Max(prior) + 1
  IN runs[first].start

\* Start a page from position p. An import from the beginning is a whole walk,
\* or a poll once the marks say that a walk has finished.
Begin(x, p, head) ==
  LET n == Len(runs) + 1
      seeded == p.k = 0 /\ Marks /\ ~marks.walked /\ Done(Len(runs)) # {}
      m == IF seeded THEN [marks EXCEPT !.walked = TRUE, !.since = Seed] ELSE marks
      c == IF p.k = 0 THEN [k |-> 1, poll |-> Marks /\ m.walked, start |-> posts] ELSE p
  IN /\ Len(runs) < Loads
     /\ w' = [w EXCEPT ![x] = [at |-> "loaded", head |-> head, fresh |-> TRUE, cur |-> c,
                               marks |-> m, read |-> 0, run |-> n]]
     /\ runs' = Append(runs, [start |-> IF Marks THEN posts ELSE None, done |-> FALSE])

QueueHead(x) ==
  /\ heads > 0 /\ w[x].at = "idle" /\ x \in Queued
  /\ heads' = heads - 1 /\ w' = [w EXCEPT ![x] = [Idle EXCEPT !.at = "queued", !.head = TRUE]]
  /\ UNCHANGED <<posts, stored, cur, marks, runs, asked, terminals, stops, lost>>

\* The first page starts from the beginning, or resumes the saved position.
\* A later page always reads the saved position, and ends if there is none.
Load(x) ==
  /\ x \in Queued /\ w[x].at = "queued"
  /\ IF w[x].head
     THEN \E p \in {NoCur, cur} : Begin(x, p, TRUE)
     ELSE IF cur.k = 0 THEN w' = [w EXCEPT ![x] = Idle] /\ UNCHANGED runs
          ELSE Begin(x, cur, FALSE)
  /\ UNCHANGED <<posts, stored, cur, marks, asked, heads, terminals, stops, lost>>

Terminal ==
  /\ terminals > 0 /\ w["terminal"].at = "idle" /\ terminals' = terminals - 1
  /\ Begin("terminal", NoCur, TRUE)
  /\ UNCHANGED <<posts, stored, cur, marks, asked, heads, stops, lost>>

Fetch(x) ==
  /\ w[x].at = "loaded" /\ w' = [w EXCEPT ![x].at = "read", ![x].read = posts[w[x].cur.k]]
  /\ UNCHANGED <<posts, stored, cur, marks, runs, asked, heads, terminals, stops, lost>>

Refused(x) == ~w[x].fresh /\ (CursorCheck \/ Marks)   \* marks carry their own version

Commit(x) ==
  LET c == w[x].cur  m == w[x].marks  n == w[x].read
      from == IF ~c.poll THEN 0 ELSE IF m.mark[c.k] <= Posts THEN m.mark[c.k]
              ELSE IF m.since[c.k] <= Posts THEN m.since[c.k] ELSE 0
      end == c.k = Channels
      next == IF end THEN NoCur ELSE [c EXCEPT !.k = @ + 1]
      m1 == [m EXCEPT !.mark[c.k] = IF @ <= Posts /\ @ > n THEN @ ELSE n]
      m2 == IF end THEN [m1 EXCEPT !.walked = TRUE, !.since = c.start] ELSE m1
      mine == IF x = "terminal"
              THEN IF end THEN Idle ELSE [w[x] EXCEPT !.at = "loaded", !.cur = next, !.marks = m2, !.fresh = TRUE]
              ELSE IF end THEN Idle ELSE [Idle EXCEPT !.at = "queued"]
  IN
  /\ w[x].at = "read" /\ ~Refused(x)
  /\ stored' = [stored EXCEPT ![c.k] = @ \cup (from + 1)..n]
  /\ cur' = next /\ marks' = IF Marks THEN m2 ELSE marks
  /\ runs' = IF end THEN [runs EXCEPT ![w[x].run].done = TRUE] ELSE runs
  /\ w' = [y \in Walkers |-> IF y = x THEN mine ELSE [w[y] EXCEPT !.fresh = w[y].at = "queued" \/ w[y].at = "idle"]]
  /\ asked' = IF c.k = 1 THEN c.start ELSE asked
  /\ UNCHANGED <<posts, heads, terminals, stops, lost>>

\* A queued page is tried again. An import at a terminal ends with an error.
Again(x) == w' = [w EXCEPT ![x] = IF x = "terminal" THEN Idle ELSE [Idle EXCEPT !.at = "queued", !.head = w[x].head]]
Refuse(x) ==
  /\ w[x].at = "read" /\ Refused(x) /\ Again(x)
  /\ UNCHANGED <<posts, stored, cur, marks, runs, asked, heads, terminals, stops, lost>>
Stop(x) ==
  /\ stops > 0 /\ w[x].at \in {"loaded", "read"} /\ Again(x) /\ stops' = stops - 1
  /\ UNCHANGED <<posts, stored, cur, marks, runs, asked, heads, terminals, lost>>
Lose ==
  /\ lost > 0 /\ Marks /\ marks.walked /\ marks' = NoMarks /\ lost' = lost - 1
  /\ w' = [y \in Walkers |-> [w[y] EXCEPT !.fresh = w[y].at \in {"queued", "idle"}]]
  /\ UNCHANGED <<posts, stored, cur, runs, asked, heads, terminals, stops>>

Next ==
  \/ \E c \in C : Post(c) \/ Webhook(c)
  \/ \E x \in Queued : QueueHead(x) \/ Load(x)
  \/ \E x \in Walkers : Fetch(x) \/ Commit(x) \/ Refuse(x) \/ Stop(x)
  \/ Terminal \/ Lose
Spec == Init /\ [][Next]_vars

(* -------------------------------- rules --------------------------------- *)
Quiet == cur.k = 0 /\ \A x \in Walkers : w[x].at = "idle"
\* BF-2 and BF-4: when the last import ends, everything that was there when
\* somebody last asked for an import from the beginning is in Datum.
WholeWalk == ~Marks /\ Quiet => \A c \in C : (1..asked[c]) \subseteq stored[c]
\* BF-1 and BF-3: a post that is not in Datum is one that the next poll still reads.
From(m, c) == IF m.mark[c] <= Posts THEN m.mark[c] ELSE m.since[c]
NoGap == Marks /\ marks.walked =>
  \A c \in C : \A n \in 1..posts[c] : n \in stored[c] \/ n > From(marks, c)
\* The same after the marks are lost and the history says where to begin.
NoGapAfterLoss == Marks /\ ~marks.walked /\ Done(Len(runs)) # {} =>
  \A c \in C : \A n \in 1..posts[c] : n \in stored[c] \/ n > Seed[c]
Symmetry == Permutations(Queued)
=============================================================================
