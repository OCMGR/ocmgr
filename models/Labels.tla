------------------------------- MODULE Labels -------------------------------
(***************************************************************************)
(* Which person a note, a tag and a value belong to while people merge     *)
(* members, undo merges and erase somebody.                                *)
(*                                                                         *)
(* Code (packages/db/src): labels.ts, erasure-labels.ts, erasure-subjects.ts*)
(* Code (packages/engine/src): label-returns.ts, unmerge.ts, redact.ts.    *)
(*                                                                         *)
(* All of these writers hold the graph lock alone, so each one is one step.*)
(* A member is a number. Its anchor is the account that its id names. A    *)
(* note is one row. Members can have the same tag, and a merge then keeps  *)
(* one row of the two. Each member has one value of a custom field, and a  *)
(* merge keeps the value of the member that keeps its id.                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Accounts,    \* 1..n; account i starts alone on member i
  Notes,       \* notes that people write
  TagSteps,    \* how often people add or remove the tag
  Values,      \* values that people write in one custom field
  Undos,       \* merges that people undo
  Merges,      \* merges
  Erasures,    \* erasures
  \* Each switch is TRUE in the code. FALSE removes that repair or protection.
  GiveBack,    \* an undone merge returns the rows that the merge moved
  ByOrigin,    \* the member that a row was written on decides, not the last move
  NameHeld,    \* a merge records the rows that it drops
  DateHeld,    \* and when they were written, to find whose they were
  SkipUndone,  \* a merge that was undone before gives nothing a second time
  Rehome,      \* a returned row leaves behind what others there had
  NameCopies,  \* a copy of a dropped row is on the audit trail as well
  KeepDropped, \* and so is one that has no place on the new member
  DateCarried, \* a merge records when a value that it moves was written
  EndCarry,    \* a return ends what earlier moves say about a row
  OwnSpans     \* a row that left a member is dated by who was on it then

Members == 1..(Cardinality(Accounts) + Undos)

VARIABLES
  now,      \* counts the steps
  owner,    \* account -> member
  anchor,   \* member -> account, 0 before it exists
  links,    \* open links, each a pair of accounts
  past,     \* past[t]: `owner` after step t
  notes,    \* note -> its row
  tag,      \* member -> when its tag row was written, 0 for none
  value,    \* member -> its value: what it says and when it was written
  log,      \* the audit rows of moves
  splits,   \* the audit rows of undone merges
  erased,   \* accounts of erased people
  \* What people meant, which the code does not store:
  had,      \* accounts whose person must have the tag
  may,      \* accounts whose person can have it
  took,     \* accounts whose person lost it when somebody removed it
  own,      \* account -> the value that its person must have, 0 for none
  left      \* steps left of each kind

vars == <<now, owner, anchor, links, past, notes, tag, value, log, splits,
          erased, had, may, took, own, left>>

Of(o, m) == {i \in Accounts : o[i] = m}
Live == {i \in Accounts : i \notin erased}
Unwritten == [on |-> 0, first |-> 0, at |-> 0, beside |-> {}]
Nothing == [id |-> 0, at |-> 0]
Tick(o) == now' = now + 1 /\ past' = Append(past, o)

RECURSIVE Reach(_, _)
Reach(S, L) == LET T == S \cup UNION {p \in L : p \cap S # {}} IN IF T = S THEN S ELSE Reach(T, L)

Init ==
  /\ now = 1 /\ owner = [i \in Accounts |-> i] /\ links = {} /\ log = <<>> /\ splits = <<>>
  /\ anchor = [m \in Members |-> IF m \in Accounts THEN m ELSE 0]
  /\ past = <<[i \in Accounts |-> i]>>
  /\ notes = [n \in Notes |-> Unwritten] /\ tag = [m \in Members |-> 0]
  /\ value = [m \in Members |-> Nothing] /\ own = [i \in Accounts |-> 0]
  /\ erased = {} /\ had = {} /\ may = {} /\ took = {}
  /\ left = [tag |-> TagSteps, value |-> Values, undo |-> Undos, merge |-> Merges, erase |-> Erasures]

(* -------------------------- reading the audit --------------------------- *)
\* The moves that carried a row to where it is, newest first (`labelHistory`).
RECURSIVE Chain(_, _, _, _)
Chain(row, member, created, bound) ==
  LET K == {k \in 1..Len(log) : /\ k < bound /\ log[k].to = member /\ log[k].at >= created
                                /\ row \in log[k].moved}
  IN IF K = {} THEN <<>>
     ELSE LET k == CHOOSE k \in K : \A x \in K : x <= k
          IN <<k>> \o Chain(row, log[k].from, created, k)
History(row, member, created) == Chain(row, member, created, Len(log) + 1)
Origin(c, member) ==
  IF c = <<>> THEN member ELSE log[IF ByOrigin THEN c[Len(c)] ELSE c[1]].from

\* A merge stamps the value that it moves. An older stamp or a newer one is a
\* value that somebody wrote on that member.
RECURSIVE ValueOrigin(_, _, _)
ValueOrigin(member, at, bound) ==
  LET K == {k \in 1..Len(log) : k < bound /\ log[k].to = member /\ log[k].at = at /\ log[k].value}
  IN IF K = {} THEN member
     ELSE LET k == CHOOSE k \in K : \A x \in K : x <= k
              was == IF DateCarried THEN log[k].was
                     ELSE LET E == {x \in 1..(k - 1) : log[x].to = log[k].from /\ log[x].value}
                          IN IF E = {} THEN 0 ELSE log[CHOOSE x \in E : \A y \in E : y <= x].at
          IN ValueOrigin(log[k].from, was, k)

\* The members that the tag and the value dropped by move `k` were written on.
TagFrom(k) == IF DateHeld THEN Origin(Chain(0, log[k].from, log[k].held, k), log[k].from) ELSE log[k].from
ValueFrom(k) == IF DateHeld THEN ValueOrigin(log[k].from, log[k].dropped.at, k) ELSE log[k].from

(* -------------------------------- people -------------------------------- *)
Write(n, m) ==
  /\ notes[n] = Unwritten /\ \A x \in Notes : x < n => notes[x] # Unwritten
  /\ notes' = [notes EXCEPT ![n] = [on |-> m, first |-> m, at |-> now + 1, beside |-> Of(owner, m)]]
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, tag, value, log, splits, erased, had, may, took, own, left>>

AddTag(m) ==
  /\ left.tag > 0 /\ tag[m] = 0 /\ left' = [left EXCEPT !.tag = @ - 1]
  /\ tag' = [tag EXCEPT ![m] = now + 1]
  /\ had' = had \cup {anchor[m]}
  /\ may' = may \cup {anchor[m]} \cup (took \cap Of(owner, m))
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, value, log, splits, erased, took, own>>

RemoveTag(m) ==
  /\ left.tag > 0 /\ tag[m] # 0 /\ left' = [left EXCEPT !.tag = @ - 1]
  /\ tag' = [tag EXCEPT ![m] = 0]
  /\ had' = had \ Of(owner, m) /\ may' = may \ Of(owner, m)
  /\ took' = took \cup (may \cap Of(owner, m))
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, value, log, splits, erased, own>>

\* The person whose value somebody replaces does not have it any more.
SetValue(m) ==
  LET id == Values + 1 - left.value IN
  /\ left.value > 0 /\ left' = [left EXCEPT !.value = @ - 1]
  /\ value' = [value EXCEPT ![m] = [id |-> id, at |-> now + 1]]
  /\ own' = [i \in Accounts |-> IF i = anchor[m] THEN id
                                ELSE IF value[m].id # 0 /\ own[i] = value[m].id THEN 0 ELSE own[i]]
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, tag, log, splits, erased, had, may, took>>

\* `s` keeps its id. The code picks the older member; here it is either.
Merge(i, j) ==
  LET s == owner[i]  l == owner[j]  o == [x \in Accounts |-> IF owner[x] = l THEN s ELSE owner[x]]
      M == {n \in Notes : notes[n].on = l}
      carry == tag[l] # 0 /\ tag[s] = 0
      brings == value[l].id # 0 /\ value[s].id = 0
  IN /\ left.merge > 0 /\ s # l /\ left' = [left EXCEPT !.merge = @ - 1]
     /\ owner' = o /\ links' = links \cup {{i, j}} /\ Tick(o)
     /\ notes' = [n \in Notes |-> IF n \in M
                    THEN [notes[n] EXCEPT !.on = s, !.beside = @ \cup Of(o, s)] ELSE notes[n]]
     /\ tag' = [tag EXCEPT ![l] = 0, ![s] = IF carry THEN tag[l] ELSE @]
     /\ log' = Append(log, [from |-> l, to |-> s, at |-> now + 1, returned |-> FALSE,
                            moved |-> M \cup (IF carry THEN {0} ELSE {}),
                            held |-> IF NameHeld /\ tag[l] # 0 /\ tag[s] # 0 THEN tag[l] ELSE 0,
                            value |-> brings, was |-> IF brings THEN value[l].at ELSE 0,
                            dropped |-> IF NameHeld /\ value[s].id # 0 THEN value[l] ELSE Nothing])
     /\ value' = [value EXCEPT ![l] = Nothing,
                              ![s] = IF brings THEN [id |-> value[l].id, at |-> now + 1] ELSE @]
     /\ UNCHANGED <<anchor, splits, erased, had, may, took, own>>

\* An undo since move `k` took the person of the dropped row to a new member,
\* or gave them a row where they stayed.
UndoneBefore(k, member, Is(_)) ==
  \/ \E x \in 1..Len(splits) : splits[x].at > log[k].at /\ anchor[member] \in splits[x].out
  \/ \E x \in (k + 1)..Len(log) : log[x].returned /\ log[x].from = member /\ Is(log[x])

RECURSIVE Listed(_)
Listed(K) == IF K = {} THEN <<>> ELSE LET k == CHOOSE k \in K : \A x \in K : k <= x IN <<k>> \o Listed(K \ {k})
Newest(K) == CHOOSE k \in K : \A x \in K : x <= k
Undo(p) ==
  LET m == owner[CHOOSE x \in p : TRUE]
      keep == Reach({anchor[m]}, links \ {p})
      out == Of(owner, m) \ keep
      new == CHOOSE x \in Members : anchor[x] = 0 /\ \A y \in Members : anchor[y] = 0 => x <= y
      o == [x \in Accounts |-> IF x \in out THEN new ELSE owner[x]]
      Holder(member) == o[anchor[member]]
      Goes(member) == GiveBack /\ member # m /\ Holder(member) = new
      Back == {n \in Notes : notes[n].on = m /\ Goes(Origin(History(n, m, notes[n].at), m))}
      tagBack == tag[m] # 0 /\ Goes(Origin(History(0, m, tag[m]), m))
      valueBack == value[m].id # 0 /\ Goes(ValueOrigin(m, value[m].at, Len(log) + 1))
      \* Merges that dropped the tag or the value of a person who is on `x` now.
      Tags(x) == {k \in 1..Len(log) : /\ log[k].held # 0 /\ Holder(TagFrom(k)) = x
                                      /\ (SkipUndone => ~UndoneBefore(k, TagFrom(k), LAMBDA r : 0 \in r.moved))}
      Kept(x) == {k \in 1..Len(log) : /\ log[k].dropped.id # 0 /\ Holder(ValueFrom(k)) = x
                                      /\ (SkipUndone => ~UndoneBefore(k, ValueFrom(k), LAMBDA r : r.value))}
      copy == GiveBack /\ tag[m] # 0 /\ ~tagBack /\ Tags(new) # {}
      gives == GiveBack /\ ~valueBack /\ Kept(new) # {}
      stay == Rehome /\ tagBack /\ Tags(m) # {}
      leaves == Rehome /\ valueBack /\ Kept(m) # {}
      moved == Back \cup (IF tagBack THEN {0} ELSE {})
      Move(from, to, back) == [from |-> from, to |-> to, at |-> now + 1, returned |-> back, moved |-> {},
                               held |-> 0, value |-> FALSE, was |-> 0, dropped |-> Nothing]
      A == IF moved = {} /\ ~valueBack THEN <<>>
           ELSE <<[Move(m, new, TRUE) EXCEPT !.moved = moved, !.value = valueBack, !.was = value[m].at]>>
      \* A copy is a row that came home, so a later undo knows whose it is.
      TagHome(to) == IF ~NameCopies THEN <<>>
                     ELSE <<[Move(TagFrom(Newest(Tags(to))), to, TRUE) EXCEPT !.moved = {0}]>>
      ValueHome(to) == IF ~NameCopies THEN <<>>
                       ELSE <<[Move(ValueFrom(Newest(Kept(to))), to, TRUE) EXCEPT !.value = TRUE]>>
      B == IF stay THEN TagHome(m) ELSE IF copy THEN TagHome(new) ELSE <<>>
      C == IF leaves THEN ValueHome(m) ELSE IF gives THEN ValueHome(new) ELSE <<>>
      \* Dropped rows with no place on the new member, because another one is there.
      Again(k) == [Move(ValueFrom(k), new, TRUE) EXCEPT !.dropped = [id |-> log[k].dropped.id, at |-> now + 1]]
      TagAgain(k) == [Move(TagFrom(k), new, TRUE) EXCEPT !.held = now + 1]
      D == IF ~KeepDropped \/ ~GiveBack THEN <<>>
           ELSE LET K == Listed(Kept(new) \ (IF gives THEN {Newest(Kept(new))} ELSE {}))
                    T == Listed(IF tag[m] = 0 THEN {} ELSE Tags(new) \ (IF copy THEN {Newest(Tags(new))} ELSE {}))
                IN [x \in DOMAIN K |-> Again(K[x])] \o [x \in DOMAIN T |-> TagAgain(T[x])]
  IN /\ left.undo > 0 /\ p \in links /\ left' = [left EXCEPT !.undo = @ - 1]
     /\ links' = links \ {p} /\ owner' = o /\ Tick(o)
     /\ \E a \in out : anchor' = [anchor EXCEPT ![new] = a]
     /\ splits' = Append(splits, [at |-> now + 1, out |-> out])
     /\ notes' = [n \in Notes |-> IF n \in Back
                    THEN [notes[n] EXCEPT !.on = new, !.beside = Of(past[notes[n].at], notes[n].first)]
                    ELSE notes[n]]
     /\ tag' = [tag EXCEPT ![new] = IF tagBack THEN tag[m] ELSE IF copy THEN now + 1 ELSE 0,
                           ![m] = IF tagBack THEN (IF stay THEN now + 1 ELSE 0) ELSE @]
     /\ value' = [value EXCEPT
          ![new] = IF valueBack THEN [id |-> value[m].id, at |-> now + 1]
                   ELSE IF gives THEN [id |-> log[Newest(Kept(new))].dropped.id, at |-> now + 1] ELSE Nothing,
          ![m] = IF ~valueBack THEN @
                 ELSE IF leaves THEN [id |-> log[Newest(Kept(m))].dropped.id, at |-> now + 1] ELSE Nothing]
     /\ log' = log \o A \o B \o C \o D
     /\ UNCHANGED <<erased, had, may, took, own>>

(* ------------------------------- erasures -------------------------------- *)
\* Does the audit say that `n` is about somebody in X (`decide`)?
Copy(n, X) ==
  LET r == notes[n]
      c == History(n, r.on, r.at)
      B == {x \in 1..Len(c) : log[c[x]].returned}
      end == IF EndCarry /\ B # {} THEN (CHOOSE x \in B : \A y \in B : x <= y) - 1 ELSE Len(c)
      \* The accounts that the first member had when it lost its id.
      died == UNION {Of(past[log[k].at - 1], r.first) :
                       k \in {k \in 1..Len(log) : log[k].from = r.first /\ ~log[k].returned}}
  IN \/ X \cap Of(past[r.at], r.first) # {}
     \/ ~OwnSpans /\ r.on # r.first /\ X \cap died # {}
     \/ \E x \in 1..end : X \cap Of(past[log[c[x]].at], log[c[x]].to) # {}

Erase(m) ==
  LET X == Of(owner, m) IN
  /\ left.erase > 0 /\ left' = [left EXCEPT !.erase = @ - 1]
  /\ erased' = erased \cup X
  /\ notes' = [n \in Notes |-> IF notes[n].on # 0 /\ (notes[n].on = m \/ Copy(n, X))
                 THEN [notes[n] EXCEPT !.on = 0] ELSE notes[n]]
  /\ tag' = [tag EXCEPT ![m] = 0] /\ value' = [value EXCEPT ![m] = Nothing]
  /\ had' = had \ X /\ may' = may \ X /\ own' = [i \in Accounts |-> IF i \in X THEN 0 ELSE own[i]]
  /\ links' = {p \in links : p \cap X = {}}
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, log, splits, took>>

Next ==
  \/ \E m \in {owner[i] : i \in Live} :
       \/ AddTag(m) \/ RemoveTag(m) \/ SetValue(m) \/ Erase(m) \/ \E n \in Notes : Write(n, m)
  \/ \E i, j \in Live : Merge(i, j)
  \/ \E p \in links : Undo(p)

Spec == Init /\ [][Next]_vars

(* -------------------------------- rules --------------------------------- *)
Written == {n \in Notes : notes[n] # Unwritten}
About(n) == anchor[notes[n].first]
\* A note is on the member of the person that it was written about.
NoteWithItsPerson == \A n \in Written : notes[n].on # 0 => notes[n].on = owner[About(n)]
\* A person who had the tag has it, and nobody else gets it.
TagWithItsPeople ==
  \A i \in Live : /\ i \in had => tag[owner[i]] # 0
                  /\ tag[owner[i]] # 0 => Of(owner, owner[i]) \cap may # {}
\* A person who is alone on a member has their own value, and a member never
\* shows a value of somebody who is not on it.
ValueWithItsPerson ==
  \A i \in Live : own[i] # 0 =>
    /\ value[owner[i]].id # 0
    /\ Of(owner, owner[i]) = {i} => value[owner[i]].id = own[i]
ValueOfSomebodyThere ==
  \A i \in Live : value[owner[i]].id # 0 => \E x \in Of(owner, owner[i]) : own[x] = value[owner[i]].id
\* Nothing about an erased person stays, also not beside somebody else.
NothingStays == \A n \in Written : notes[n].on # 0 => notes[n].beside \cap erased = {}
\* An erasure takes no note about other people only.
OthersKeepTheirs == \A n \in Written : notes[n].on = 0 => notes[n].beside \cap erased # {}
=============================================================================
