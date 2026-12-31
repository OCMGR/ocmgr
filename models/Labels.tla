------------------------------- MODULE Labels -------------------------------
(***************************************************************************)
(* Which person a note, a tag and a value belong to while people merge     *)
(* members, undo merges and erase somebody.                                *)
(*                                                                         *)
(* Code (packages/db/src): label-origins.ts, labels.ts, erasure-labels.ts, *)
(* erasure-subjects.ts. Code (packages/engine/src): label-returns.ts,      *)
(* labels.ts, unmerge.ts, redact.ts.                                       *)
(*                                                                         *)
(* All of these writers hold the graph lock alone, so each one is one step.*)
(* A member is a number. Its anchor is the account that its id names. Each *)
(* row says whose it is: 0 is the member that it is on, and a merge writes *)
(* the account of the member that it takes the row from. A note is one     *)
(* row. A member shows one tag and one value of a custom field. The rows   *)
(* of the other people who are merged there wait behind it, in order.      *)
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
  FirstOrigin, \* a second merge leaves the account that the first one wrote
  Wait,        \* the second of two equal rows waits, and is not dropped
  Follow,      \* the rows that wait behind a row go with it to the next member
  Uncover,     \* when the row that shows goes away, the next one shows
  TakeAll,     \* taking a tag off removes the rows that wait behind it
  Replace,     \* a new value also replaces one that waits for the same person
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
  tag,      \* member -> its rows of the tag; the first one shows
  value,    \* member -> its rows of the custom field; the first one shows
  log,      \* the audit rows of moved notes
  erased,   \* accounts of erased people
  \* What people meant, which the code does not store:
  had,      \* accounts whose person has the tag
  own,      \* account -> the value that its person has, 0 for none
  left      \* steps left of each kind

vars == <<now, owner, anchor, links, past, notes, tag, value, log, erased, had, own, left>>

Of(o, m) == {i \in Accounts : o[i] = m}
Live == {i \in Accounts : i \notin erased}
Unwritten == [on |-> 0, whose |-> 0, first |-> 0, at |-> 0, beside |-> {}]
\* Only the erasure of notes reads the past, so a run without notes does not keep it.
Tick(o) == IF Notes = {} THEN UNCHANGED <<now, past>> ELSE now' = now + 1 /\ past' = Append(past, o)

RECURSIVE Reach(_, _)
Reach(S, L) == LET T == S \cup UNION {p \in L : p \cap S # {}} IN IF T = S THEN S ELSE Reach(T, L)

Init ==
  /\ now = 1 /\ owner = [i \in Accounts |-> i] /\ links = {} /\ log = <<>>
  /\ anchor = [m \in Members |-> IF m \in Accounts THEN m ELSE 0]
  /\ past = <<[i \in Accounts |-> i]>>
  /\ notes = [n \in Notes |-> Unwritten] /\ tag = [m \in Members |-> <<>>]
  /\ value = [m \in Members |-> <<>>] /\ own = [i \in Accounts |-> 0]
  /\ erased = {} /\ had = {}
  /\ left = [tag |-> TagSteps, value |-> Values, undo |-> Undos, merge |-> Merges, erase |-> Erasures]

(* -------------------------------- people -------------------------------- *)
Write(n, m) ==
  /\ notes[n] = Unwritten /\ \A x \in Notes : x < n => notes[x] # Unwritten
  /\ notes' = [notes EXCEPT ![n] =
       [on |-> m, whose |-> 0, first |-> m, at |-> now + 1, beside |-> Of(owner, m)]]
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, tag, value, log, erased, had, own, left>>

AddTag(m) ==
  /\ left.tag > 0 /\ tag[m] = <<>> /\ left' = [left EXCEPT !.tag = @ - 1]
  /\ tag' = [tag EXCEPT ![m] = <<[whose |-> 0]>>]
  /\ had' = had \cup {anchor[m]}
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, value, log, erased, own>>

\* Somebody who takes the tag off a merged member takes it off everybody there.
RemoveTag(m) ==
  /\ left.tag > 0 /\ tag[m] # <<>> /\ left' = [left EXCEPT !.tag = @ - 1]
  /\ tag' = [tag EXCEPT ![m] = IF TakeAll THEN <<>> ELSE Tail(@)]
  /\ had' = had \ Of(owner, m)
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, value, log, erased, own>>

\* The person whose value somebody replaces does not have it any more.
SetValue(m) ==
  LET id == Values + 1 - left.value
      Stays(r) == ~Replace \/ r.whose \notin {0, anchor[m]}
      rest == IF value[m] = <<>> THEN <<>> ELSE SelectSeq(Tail(value[m]), Stays)
      gone == IF value[m] = <<>> THEN 0 ELSE Head(value[m]).id
  IN
  /\ left.value > 0 /\ left' = [left EXCEPT !.value = @ - 1]
  /\ value' = [value EXCEPT ![m] = <<[id |-> id, whose |-> 0]>> \o rest]
  /\ own' = [i \in Accounts |-> IF i = anchor[m] THEN id
                                ELSE IF gone # 0 /\ own[i] = gone THEN 0 ELSE own[i]]
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, links, notes, tag, log, erased, had>>

\* `s` keeps its id. The code picks the older member; here it is either.
Merge(i, j) ==
  LET s == owner[i]  l == owner[j]  o == [x \in Accounts |-> IF owner[x] = l THEN s ELSE owner[x]]
      M == {n \in Notes : notes[n].on = l}
      Mark(r) == [r EXCEPT !.whose = IF @ # 0 /\ FirstOrigin THEN @ ELSE anchor[l]]
      Join(own_, theirs) ==
        LET brought == IF Follow \/ theirs = <<>> THEN theirs ELSE <<Head(theirs)>>
            marked == [k \in DOMAIN brought |-> Mark(brought[k])]
        IN IF own_ = <<>> \/ Wait THEN own_ \o marked ELSE own_
  IN /\ left.merge > 0 /\ s # l /\ left' = [left EXCEPT !.merge = @ - 1]
     /\ owner' = o /\ links' = links \cup {{i, j}} /\ Tick(o)
     /\ notes' = [n \in Notes |-> IF n \in M
                    THEN [Mark(notes[n]) EXCEPT !.on = s, !.beside = @ \cup Of(o, s)] ELSE notes[n]]
     /\ tag' = [tag EXCEPT ![l] = <<>>, ![s] = Join(tag[s], tag[l])]
     /\ value' = [value EXCEPT ![l] = <<>>, ![s] = Join(value[s], value[l])]
     /\ log' = IF Notes = {} THEN log
               ELSE Append(log, [from |-> l, to |-> s, at |-> now + 1, returned |-> FALSE, moved |-> M])
     /\ UNCHANGED <<anchor, erased, had, own>>

\* The part with the anchor keeps the id. The other part gets a new member.
Undo(p) ==
  LET m == owner[CHOOSE x \in p : TRUE]
      out == Of(owner, m) \ Reach({anchor[m]}, links \ {p})
      new == CHOOSE x \in Members : anchor[x] = 0 /\ \A y \in Members : anchor[y] = 0 => x <= y
      o == [x \in Accounts |-> IF x \in out THEN new ELSE owner[x]]
      Goes(r) == GiveBack /\ r.whose # 0 /\ o[r.whose] = new
      Stays(r) == ~Goes(r)
      \* Without `Uncover` only the row that shows has a place anywhere.
      Known(q) == IF Uncover \/ q = <<>> THEN q ELSE <<Head(q)>>
      Back == {n \in Notes : notes[n].on = m /\ Goes(notes[n])}
  IN /\ left.undo > 0 /\ p \in links /\ left' = [left EXCEPT !.undo = @ - 1]
     /\ links' = links \ {p} /\ owner' = o /\ Tick(o)
     /\ \E a \in out : anchor' = [anchor EXCEPT ![new] = a]
     /\ notes' = [n \in Notes |-> IF n \in Back
                    THEN [notes[n] EXCEPT !.on = new, !.beside = Of(past[notes[n].at], notes[n].first)]
                    ELSE notes[n]]
     /\ tag' = [tag EXCEPT ![new] = SelectSeq(Known(tag[m]), Goes), ![m] = SelectSeq(Known(@), Stays)]
     /\ value' = [value EXCEPT ![new] = SelectSeq(Known(value[m]), Goes), ![m] = SelectSeq(Known(@), Stays)]
     /\ log' = IF Back = {} THEN log
               ELSE Append(log, [from |-> m, to |-> new, at |-> now + 1, returned |-> TRUE, moved |-> Back])
     /\ UNCHANGED <<erased, had, own>>

(* ------------------------------- erasures -------------------------------- *)
\* The moves that carried a note to where it is, newest first (`labelHistory`).
RECURSIVE Chain(_, _, _, _)
Chain(n, member, created, bound) ==
  LET K == {k \in 1..Len(log) : /\ k < bound /\ log[k].to = member /\ log[k].at >= created
                                /\ n \in log[k].moved}
  IN IF K = {} THEN <<>>
     ELSE LET k == CHOOSE k \in K : \A x \in K : x <= k
          IN <<k>> \o Chain(n, log[k].from, created, k)

\* Does the audit say that `n` is about somebody in X (`decide`)?
Copy(n, X) ==
  LET r == notes[n]
      c == Chain(n, r.on, r.at, Len(log) + 1)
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
  /\ tag' = [tag EXCEPT ![m] = <<>>] /\ value' = [value EXCEPT ![m] = <<>>]
  /\ had' = had \ X /\ own' = [i \in Accounts |-> IF i \in X THEN 0 ELSE own[i]]
  /\ links' = {p \in links : p \cap X = {}}
  /\ Tick(owner)
  /\ UNCHANGED <<owner, anchor, log>>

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
\* A member shows the tag exactly when a person on it has it.
TagWithItsPeople ==
  \A i \in Live : (tag[owner[i]] # <<>>) <=> (Of(owner, owner[i]) \cap had # {})
\* A member shows a value of a person on it, and none when nobody there has one.
\* So a person who is alone on a member has their own value.
ValueWithItsPerson ==
  \A i \in Live :
    LET theirs == {own[x] : x \in Of(owner, owner[i])} \ {0}
    IN IF value[owner[i]] = <<>> THEN theirs = {} ELSE Head(value[owner[i]]).id \in theirs
\* Nothing about an erased person stays, also not beside somebody else.
NothingStays == \A n \in Written : notes[n].on # 0 => notes[n].beside \cap erased = {}
\* An erasure takes no note about other people only.
OthersKeepTheirs == \A n \in Written : notes[n].on = 0 => notes[n].beside \cap erased # {}
=============================================================================
