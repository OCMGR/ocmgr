------------------------------- MODULE Graph -------------------------------
(***************************************************************************)
(* The member graph while deliveries, the matcher, profile rebuilds,       *)
(* people and an erasure all work at the same time.                        *)
(*                                                                         *)
(* Code (packages/db/src): workspace-lock.ts, cluster.ts.                  *)
(* Code (packages/engine/src): ingest.ts, ingest-member-locks.ts, match.ts,*)
(* merge-members.ts, unmerge.ts, profiles.ts, redact.ts, enrichment.ts.    *)
(*                                                                         *)
(* A writer that can overlap others is split into the steps between which  *)
(* PostgreSQL lets another transaction commit. A writer that holds the     *)
(* graph fence alone is one step, because nothing else can run beside it.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Ids,            \* accounts; a member is named by one of them
  Ingesters,      \* delivery workers
  Matchers,       \* match jobs
  Rebuilders,     \* profile rebuild jobs
  Deliveries,     \* deliveries of each account
  PersonSteps,    \* merges and undos by people
  Erasures,       \* erasures
  Lookups,        \* enrichment calls
  \* Each switch is TRUE in the code. FALSE removes that protection.
  ExclusiveFence, \* people and erasures wait for every other writer
  MatcherMutex,   \* one matcher at a time
  RereadOwners,   \* read who owns an account again after locking its member
  TombstoneUnderFence, \* a delivery checks for an erasure inside the fence
  RecheckLookup,  \* an enrichment answer is checked again before it is saved
  OneTransaction  \* an erasure is one transaction, not two

None == "none"
Pairs == {p \in SUBSET Ids : Cardinality(p) = 2}
Workers == Ingesters \cup Matchers \cup Rebuilders
Empty == [i \in Ids |-> 0]

VARIABLES
  owner,    \* account -> member
  held,     \* member -> every account it ever held (the audit history)
  links,    \* open links, each a pair of accounts
  apart,    \* active "not the same person" pairs
  facts,    \* account -> number of stored observations
  erased,   \* accounts with a permanent erasure mark
  profile,  \* member -> the facts its stored profile was made from
  dirty,    \* members with a profile rebuild waiting
  left,     \* account -> deliveries still to come
  holder,   \* member -> the worker with its row lock
  w,        \* worker -> its transaction
  lookup,   \* the enrichment call in the air
  answers,  \* accounts whose enrichment answer is stored
  keys,     \* accounts with matching keys, made from their stored facts
  half,     \* erased accounts that wait for a second transaction (old code)
  alive,    \* the process that runs an erasure has not stopped
  steps, erasures, lookups

vars == <<owner, held, links, apart, facts, erased, profile, dirty, left, holder, w,
          lookup, answers, keys, half, alive, steps, erasures, lookups>>

Idle == [at |-> "idle", id |-> None, pair |-> {}, seen |-> {}, own |-> [i \in Ids |-> i],
         read |-> Empty, skip |-> FALSE]
Open == {x \in Workers : w[x].at \notin {"idle", "early"}}   \* hold the shared fence
Alone == ExclusiveFence => Open = {}

Of(own, m) == {i \in Ids : own[i] = m}
Facts(own, f, m) == [i \in Ids |-> IF own[i] = m THEN f[i] ELSE 0]
Members == {owner[i] : i \in Ids}

RECURSIVE Reach(_, _)
Reach(S, L) == LET T == S \cup UNION {p \in L : p \cap S # {}} IN IF T = S THEN S ELSE Reach(T, L)

\* Two members that a "not the same" pair keeps apart.
Kept(own, m, n) == \E p \in apart : \E i, j \in p : i # j /\ own[i] = m /\ own[j] = n
Gone(own, m) == \E i \in Of(own, m) : i \in erased

Init ==
  /\ owner = [i \in Ids |-> i] /\ held = [m \in Ids |-> {m}] /\ links = {} /\ apart = {}
  /\ facts = [i \in Ids |-> 1] /\ erased = {}
  /\ profile = [m \in Ids |-> [i \in Ids |-> IF i = m THEN 1 ELSE 0]]
  /\ dirty = {} /\ left = [i \in Ids |-> Deliveries]
  /\ holder = [m \in Ids |-> None] /\ w = [x \in Workers |-> Idle]
  /\ lookup = [at |-> "none", m |-> None, key |-> None] /\ answers = {}
  /\ keys = Ids /\ half = {} /\ alive = TRUE
  /\ steps = PersonSteps /\ erasures = Erasures /\ lookups = Lookups

Release(x) == [m \in Ids |-> IF holder[m] = x THEN None ELSE holder[m]]
End(x) == /\ w' = [w EXCEPT ![x] = Idle] /\ holder' = Release(x)
Free(S, x) == \A m \in S : holder[m] \in {None, x}
Take(S, x) == [m \in Ids |-> IF m \in S THEN x ELSE holder[m]]
Still == UNCHANGED <<lookup, answers, keys, half, alive, steps, erasures, lookups>>

(* ------------------------------ a delivery ------------------------------ *)
\* Without TombstoneUnderFence the erasure check happens before the fence.
EarlyCheck(x, i) ==
  /\ ~TombstoneUnderFence /\ w[x].at = "idle" /\ left[i] > 0
  /\ \A y \in Ingesters : w[y].id # i
  /\ w' = [w EXCEPT ![x] = [Idle EXCEPT !.at = "early", !.id = i, !.skip = i \in erased]]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder>> /\ Still

IngestStart(x, i) ==
  /\ left[i] > 0
  /\ IF TombstoneUnderFence
     THEN w[x].at = "idle" /\ \A y \in Ingesters : w[y].id # i
     ELSE w[x].at = "early" /\ w[x].id = i
  /\ w' = [w EXCEPT ![x] = [Idle EXCEPT !.at = "found", !.id = i, !.own = owner,
             !.skip = IF TombstoneUnderFence THEN i \in erased ELSE w[x].skip]]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder>> /\ Still

IngestSkip(x) ==
  /\ w[x].at = "found" /\ w[x].skip
  /\ left' = [left EXCEPT ![w[x].id] = @ - 1] /\ End(x)
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty>> /\ Still

IngestLock(x) ==
  LET m == w[x].own[w[x].id] IN
  /\ w[x].at = "found" /\ ~w[x].skip /\ Free({m}, x)
  /\ holder' = Take({m}, x) /\ w' = [w EXCEPT ![x].at = "locked"]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left>> /\ Still

\* The matcher moved the account while this delivery waited: start again.
IngestMoved(x) ==
  /\ w[x].at = "locked" /\ RereadOwners /\ owner[w[x].id] # w[x].own[w[x].id]
  /\ End(x)
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left>> /\ Still

IngestRead(x) ==
  LET i == w[x].id  m == w[x].own[i] IN
  /\ x \in Ingesters /\ w[x].at = "locked" /\ (RereadOwners => owner[i] = m)
  /\ w' = [w EXCEPT ![x].at = "ready",
             ![x].read = [Facts(owner, facts, m) EXCEPT ![i] = facts[i] + 1]]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder>> /\ Still

IngestCommit(x) ==
  LET i == w[x].id  m == w[x].own[i] IN
  /\ x \in Ingesters /\ w[x].at = "ready"
  /\ facts' = [facts EXCEPT ![i] = @ + 1] /\ profile' = [profile EXCEPT ![m] = w[x].read]
  /\ left' = [left EXCEPT ![i] = @ - 1] /\ End(x) /\ keys' = keys \cup {i}
  /\ UNCHANGED <<owner, held, links, apart, erased, dirty>>
  /\ UNCHANGED <<lookup, answers, half, alive, steps, erasures, lookups>>

(* ------------------------------ the matcher ----------------------------- *)
MatchStart(x, p) ==
  /\ w[x].at = "idle" /\ (MatcherMutex => \A y \in Matchers : w[y].at = "idle")
  /\ \A i, j \in p : i # j => owner[i] # owner[j]
  /\ p \subseteq keys
  /\ w' = [w EXCEPT ![x] = [Idle EXCEPT !.at = "scored", !.pair = p, !.own = owner]]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder>> /\ Still

MatchLock(x) ==
  LET S == {w[x].own[i] : i \in w[x].pair} IN
  /\ w[x].at = "scored" /\ Free(S, x)
  /\ holder' = Take(S, x)
  /\ w' = [w EXCEPT ![x].at = "held", ![x].own = IF RereadOwners THEN owner ELSE @]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left>> /\ Still

MatchCommit(x) ==
  LET p == w[x].pair  own == w[x].own IN
  /\ w[x].at = "held"
  /\ \E i, j \in p :
       /\ i # j
       /\ IF own[i] = own[j] \/ Kept(own, own[i], own[j]) \/ Kept(own, own[j], own[i])
             \/ Gone(own, own[i]) \/ Gone(own, own[j])
             \/ ~(holder[own[i]] = x /\ holder[own[j]] = x)
          THEN UNCHANGED <<owner, held, links, dirty>>
          ELSE /\ links' = links \cup {p}
               /\ owner' = [k \in Ids |-> IF own[k] = own[j] THEN own[i] ELSE owner[k]]
               /\ held' = [held EXCEPT ![own[i]] = @ \cup Of(own, own[j])]
               /\ dirty' = dirty \cup {own[i], own[j]}
  /\ End(x)
  /\ UNCHANGED <<apart, facts, erased, profile, left>> /\ Still

(* ---------------------------- profile rebuild --------------------------- *)
RebuildStart(x, m) ==
  /\ w[x].at = "idle" /\ m \in dirty /\ Free({m}, x)
  /\ \A y \in Rebuilders : w[y].id # m
  /\ holder' = Take({m}, x)
  /\ w' = [w EXCEPT ![x] = [Idle EXCEPT !.at = "rebuild", !.id = m, !.read = Facts(owner, facts, m)]]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left>> /\ Still

RebuildCommit(x) ==
  /\ w[x].at = "rebuild"
  \* A member that was merged away is skipped.
  /\ profile' = IF w[x].id \in Members THEN [profile EXCEPT ![w[x].id] = w[x].read] ELSE profile
  /\ dirty' = dirty \ {w[x].id}
  /\ End(x)
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, left>> /\ Still

(* ------------------ people, alone behind the graph fence ---------------- *)
\* A merge of a pair that stands as "not the same" revokes it only on request.
Merge(p, allow) ==
  /\ steps > 0 /\ Alone
  /\ \E i, j \in p :
      LET m == owner[i]  n == owner[j]
          own == [k \in Ids |-> IF owner[k] = n THEN m ELSE owner[k]] IN
      /\ m # n /\ ~Gone(owner, m) /\ ~Gone(owner, n)
      /\ allow \/ ~(Kept(owner, m, n) \/ Kept(owner, n, m))
      /\ owner' = own /\ held' = [held EXCEPT ![m] = @ \cup Of(owner, n)] /\ links' = links \cup {p}
      /\ apart' = {q \in apart : ~(\E a, b \in q : owner[a] = m /\ owner[b] = n)}
      /\ profile' = [profile EXCEPT ![m] = Facts(own, facts, m), ![n] = Empty]
  /\ steps' = steps - 1
  /\ UNCHANGED <<facts, erased, dirty, left, holder, w, lookup, answers, keys, half, alive, erasures, lookups>>

Undo(p) ==
  /\ steps > 0 /\ Alone /\ p \in links
  /\ \E i \in p :   \* the side that keeps the member
     LET L == links \ {p}  A == Reach({i}, L) IN
     /\ ~Gone(owner, owner[i]) /\ links' = L
     /\ IF p \subseteq A
        THEN UNCHANGED <<owner, held, apart, profile>>
        ELSE \E n \in Ids \ Members :
             LET own == [k \in Ids |-> IF k \in Of(owner, owner[i]) \ A THEN n ELSE owner[k]] IN
             /\ owner' = own /\ held' = [held EXCEPT ![n] = @ \cup Of(own, n)] /\ apart' = apart \cup {p}
             /\ profile' = [profile EXCEPT ![owner[i]] = Facts(own, facts, owner[i]),
                                           ![n] = Facts(own, facts, n)]
  /\ steps' = steps - 1
  /\ UNCHANGED <<facts, erased, dirty, left, holder, w, lookup, answers, keys, half, alive, erasures, lookups>>

Erase(m) ==
  /\ erasures > 0 /\ Alone /\ m \in Members /\ ~Gone(owner, m)
  /\ erased' = erased \cup Of(owner, m)
  /\ facts' = [i \in Ids |-> IF owner[i] = m THEN 0 ELSE facts[i]]
  \* Every member that ever held one of the accounts, not only this one: a
  \* split can leave an old profile on a member that points at somebody else.
  /\ profile' = [n \in Ids |-> IF held[n] \cap Of(owner, m) # {}
                               THEN IF n = m THEN Empty ELSE Facts(owner, facts, n)
                               ELSE profile[n]]
  /\ answers' = answers \ Of(owner, m)
  \* The matching keys go too, and every holder of a copy is told.
  /\ IF OneTransaction
     THEN keys' = keys \ Of(owner, m) /\ UNCHANGED <<half, alive>>
     ELSE half' = half \cup Of(owner, m) /\ alive' = TRUE /\ UNCHANGED keys
  /\ erasures' = erasures - 1
  /\ UNCHANGED <<owner, held, links, apart, dirty, left, holder, w, lookup, steps, lookups>>

\* The old code did that in a second transaction, which a stop could prevent.
Finish ==
  /\ half # {} /\ Alone /\ alive
  /\ keys' = keys \ half /\ half' = {}
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder, w,
                 lookup, answers, alive, steps, erasures, lookups>>

Stop ==
  /\ half # {} /\ alive /\ alive' = FALSE
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder, w,
                 lookup, answers, keys, half, steps, erasures, lookups>>

(* ---- enrichment: ask about one address, save the answer much later ----- *)
Ask(i) ==
  /\ lookup.at = "none" /\ lookups > 0 /\ facts[i] > 0
  /\ lookup' = [at |-> "asked", m |-> owner[i], key |-> i] /\ lookups' = lookups - 1
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder, w, answers, keys, half, alive, steps, erasures>>

Answer ==
  /\ lookup.at = "asked" /\ Alone
  /\ LET k == lookup.key IN
     answers' = IF RecheckLookup /\ (k \in erased \/ Gone(owner, lookup.m))
                THEN answers ELSE answers \cup {k}
  /\ lookup' = [at |-> "none", m |-> None, key |-> None]
  /\ UNCHANGED <<owner, held, links, apart, facts, erased, profile, dirty, left, holder, w, keys, half, alive, steps, erasures, lookups>>

Next ==
  \/ \E x \in Ingesters :
       \/ \E i \in Ids : EarlyCheck(x, i) \/ IngestStart(x, i)
       \/ IngestSkip(x) \/ IngestLock(x) \/ IngestMoved(x) \/ IngestRead(x) \/ IngestCommit(x)
  \/ \E x \in Matchers : MatchLock(x) \/ MatchCommit(x) \/ \E p \in Pairs : MatchStart(x, p)
  \/ \E x \in Rebuilders : RebuildCommit(x) \/ \E m \in Ids : RebuildStart(x, m)
  \/ \E p \in Pairs : Undo(p) \/ \E allow \in BOOLEAN : Merge(p, allow)
  \/ \E m \in Ids : Erase(m) \/ Ask(m)
  \/ Answer \/ Finish \/ Stop

Spec == Init /\ [][Next]_vars

(* -------------------------------- rules --------------------------------- *)
\* GR-1: two accounts share a member exactly when open links connect them.
Partition == \A i, j \in Ids : (owner[i] = owner[j]) <=> (j \in Reach({i}, links))
\* GR-3: "not the same" always wins.
KeptApart == \A p \in apart : \A i, j \in p : i # j => owner[i] # owner[j]
\* ER-1 and ER-2: nothing about an erased account is stored, now or later.
StaysGone == \A i \in erased : facts[i] = 0 /\ i \notin answers /\ \A m \in Ids : profile[m][i] = 0
\* ER-1: the matching keys of an erased account go away with its erasure.
KeysGoLast == keys \cap erased \subseteq half
\* DV-1: a profile with no rebuild waiting matches the facts.
ProfilesCurrent ==
  \A m \in Members : (m \notin dirty /\ holder[m] = None) => profile[m] = Facts(owner, facts, m)
\* The database holds back nothing forever: no lock outlives its transaction.
NoStrayLock == \A m \in Ids : holder[m] # None => w[holder[m]].at # "idle"

\* ER-4: every erasure that began is finished, if no writer waits forever. With
\* one transaction this always holds. The rule is about time, so the old code has
\* its own small configuration without symmetry.
Works(x) == IngestSkip(x) \/ IngestLock(x) \/ IngestMoved(x) \/ IngestRead(x) \/ IngestCommit(x)
            \/ MatchLock(x) \/ MatchCommit(x) \/ RebuildCommit(x)
FairSpec == Spec /\ SF_vars(Finish) /\ \A x \in Workers : SF_vars(Works(x))
ErasureFinishes == half # {} ~> half = {}

Symmetry == Permutations(Ids) \cup Permutations(Ingesters) \cup Permutations(Matchers)
=============================================================================
