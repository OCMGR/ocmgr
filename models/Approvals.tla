------------------------------ MODULE Approvals ------------------------------
(***************************************************************************)
(* Permission for agents to use the actions of one protected connection.   *)
(* Agents ask, owners decide, and agents call. Owners can be demoted, the  *)
(* connection can be connected again to another account, and the service   *)
(* can change an action, all while a decision or a call is in the air.     *)
(*                                                                         *)
(* Code (packages/engine/src): gateway-requests.ts, gateway-transport.ts,  *)
(* gateway-catalogue.ts, gateway.ts, attention-job.ts.                     *)
(*                                                                         *)
(* A decision has two steps. The first reads the request and asks the      *)
(* service for its actions, which can take seconds. The second is the      *)
(* transaction. A call has the same two steps.                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Owners,         \* people who own the workspace at the start
  Requests,       \* requests for access; each asks for a different set of actions
  Edits,          \* how often the account, and the action, can change
  \* Each switch is TRUE in the code. FALSE removes that protection.
  RecheckOwner,   \* the decision checks again, in its transaction, who decides
  RecheckState,   \* ... that the request is still open
  RecheckPolicy,  \* ... and that the permission it was based on did not change
  RecheckAccount, \* ... and that the account did not change
  RecheckCall     \* a call reads the permission again just before it leaves

None == "none"
VARIABLES
  owner,     \* who owns the workspace now
  account,   \* version of the connected account
  action,    \* version of the action at the service
  policy,    \* what agents may do: which request gave it, and for which versions
  revision,  \* number of the policy
  request,   \* request -> state and what it was based on
  deciding,  \* owner -> the decision in the air
  call,      \* the call in the air
  wrong      \* names of the rules that a step broke
vars == <<owner, account, action, policy, revision, request, deciding, call, wrong>>

NoPolicy == [from |-> None, account |-> 0, action |-> 0]
NoRequest == [state |-> "none", account |-> 0, action |-> 0, revision |-> 0]
Idle == [request |-> None, approve |-> FALSE, action |-> 0]
Init ==
  /\ owner = Owners /\ account = 1 /\ action = 1 /\ policy = NoPolicy /\ revision = 0
  /\ request = [r \in Requests |-> NoRequest] /\ deciding = [o \in Owners |-> Idle]
  /\ call = NoPolicy /\ wrong = {}

Broken(name, broken) == IF broken THEN wrong \cup {name} ELSE wrong

Propose(r) ==
  /\ request[r].state = "none"
  /\ request' = [request EXCEPT ![r] =
       [state |-> "open", account |-> account, action |-> action, revision |-> revision]]
  /\ UNCHANGED <<owner, account, action, policy, revision, deciding, call, wrong>>
Expire(r) ==
  /\ request[r].state = "open" /\ request' = [request EXCEPT ![r].state = "expired"]
  /\ UNCHANGED <<owner, account, action, policy, revision, deciding, call, wrong>>
\* The owner sees the request. Datum checks that the action is still the same.
Review(o, r, yes) ==
  /\ o \in owner /\ deciding[o] = Idle /\ request[r].state = "open"
  /\ yes => request[r].action = action
  /\ deciding' = [deciding EXCEPT ![o] = [request |-> r, approve |-> yes, action |-> action]]
  /\ UNCHANGED <<owner, account, action, policy, revision, request, call, wrong>>
Decide(o) ==
  LET d == deciding[o]
      q == request[d.request]
      refused ==
        \/ RecheckOwner /\ o \notin owner
        \/ RecheckState /\ q.state # "open"
        \/ d.approve /\ RecheckPolicy /\ q.revision # revision
        \/ d.approve /\ RecheckAccount /\ q.account # account
  IN /\ d # Idle /\ deciding' = [deciding EXCEPT ![o] = Idle]
     /\ IF refused THEN UNCHANGED <<policy, revision, request, wrong>>
        ELSE /\ request' = [request EXCEPT ![d.request].state = IF d.approve THEN "approved" ELSE "declined"]
             /\ wrong' = wrong
                  \cup (IF o \notin owner THEN {"owner"} ELSE {})
                  \cup (IF q.state # "open" THEN {"twice"} ELSE {})
                  \cup (IF d.approve /\ (q.revision # revision \/ q.account # account) THEN {"stale"} ELSE {})
             /\ IF d.approve
                THEN /\ policy' = [from |-> d.request, account |-> q.account, action |-> q.action]
                     /\ revision' = revision + 1
                ELSE UNCHANGED <<policy, revision>>
     /\ UNCHANGED <<owner, account, action, call>>

Demote(o) ==
  /\ o \in owner /\ Cardinality(owner) > 1 /\ owner' = owner \ {o}
  /\ UNCHANGED <<account, action, policy, revision, request, deciding, call, wrong>>
Reconnect ==
  /\ account <= Edits /\ account' = account + 1
  /\ UNCHANGED <<owner, action, policy, revision, request, deciding, call, wrong>>
ActionChanges ==
  /\ action <= Edits /\ action' = action + 1
  /\ UNCHANGED <<owner, account, policy, revision, request, deciding, call, wrong>>

\* A call compares the action at the service with the one that was approved.
StartCall ==
  /\ call = NoPolicy /\ policy # NoPolicy /\ policy.account = account
  /\ call' = policy
  /\ UNCHANGED <<owner, account, action, policy, revision, request, deciding, wrong>>
Forward ==
  /\ call # NoPolicy /\ call' = NoPolicy
  /\ LET leaves == call.action = action /\ (RecheckCall => call = policy /\ call.account = account)
     IN wrong' = Broken("call", leaves /\ (call # policy \/ call.account # account))
  /\ UNCHANGED <<owner, account, action, policy, revision, request, deciding>>

Next ==
  \/ \E r \in Requests : Propose(r) \/ Expire(r)
  \/ \E o \in Owners, r \in Requests, yes \in BOOLEAN : Review(o, r, yes)
  \/ \E o \in Owners : Decide(o) \/ Demote(o)
  \/ Reconnect \/ ActionChanges \/ StartCall \/ Forward
Spec == Init /\ [][Next]_vars

(* ------------------------------- rules ---------------------------------- *)
\* Whoever decides is an owner when the decision is saved.
OwnerDecides == "owner" \notin wrong
\* A request is decided once, and never after it expired.
OneDecision == "twice" \notin wrong
\* An approval gives what the owner reviewed, to the account they saw.
ApprovedAsReviewed == "stale" \notin wrong
\* A call leaves only while it is allowed.
CallIsAllowed == "call" \notin wrong
=============================================================================
