------------------------------- MODULE Access -------------------------------
(***************************************************************************)
(* Who can use one workspace, while owners remove, demote and invite       *)
(* people, and those people create API keys and connect agents.            *)
(*                                                                         *)
(* Code (packages/auth/src): scim.ts, config.ts, connectors.ts,            *)
(* enterprise-grants.ts, refresh-family.ts.                                *)
(* Code (packages/db/src): workspace-access.ts, api-keys.ts.               *)
(* Code (apps/api/src): mcp.ts, consent.ts.                                *)
(*                                                                         *)
(* A request is two steps. The first checks that the person may do it. The *)
(* second is its transaction, which locks the workspace. Any other request *)
(* can commit between the two.                                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  People, First,     \* accounts, and those that own the workspace at the start
  Requests,          \* requests that can be in the air at the same time
  Steps,             \* requests in total
  Kinds,             \* the kinds of request in this run
  Scim,              \* the identity provider also removes and adds people
  \* Each switch is TRUE in the code. FALSE removes that protection.
  RecheckActor,      \* a change of access checks again, under the lock, who asks
  RecheckInviter,    \* an acceptance checks the inviter again, under the lock
  KeyNeedsMember,    \* a new key checks the membership of its issuer under the lock
  KeyNeedsOwner,     \* ... and that the issuer is still an owner
  DemotionEndsKeys,  \* a demotion revokes the admin keys that the person issued
  RemovalEndsKeys,   \* the end of a membership revokes the person's keys
  RemovalEndsGrants, \* the end of a membership ends the person's agent grants
  ConsentNeedsMember,\* Allow checks the membership under the lock
  BindGrant,         \* a token works only with the very grant it was made for
  Generations,       \* a gateway token works only in the generation it was made in
  RecountOwners      \* the last owner is counted again under the lock

None == "none"
VARIABLES
  role,     \* person -> "none", "member" or "owner"
  keys,     \* live API keys
  grant,    \* person -> the consent row of their agent
  tokens,   \* agent tokens made from a consent
  ent,      \* person -> their grant from an identity provider
  etokens,  \* tokens made from such a grant
  invite,   \* the open invitation
  req,      \* requests in the air
  left, ids,
  cut,      \* person -> how often their access was ended on purpose
  abuse     \* somebody changed access without being an owner at that moment
vars == <<role, keys, grant, tokens, ent, etokens, invite, req, left, ids, cut, abuse>>

NoGrant == [id |-> 0, cut |-> 0, member |-> FALSE]
NoInvite == [by |-> None, to |-> None, role |-> None]
Idle == [kind |-> None, by |-> None, who |-> None, id |-> 0, gen |-> 0]
Member(p) == role[p] # None
Owner(p) == role[p] = "owner"
Owners == {p \in People : Owner(p)}

Init ==
  /\ role = [p \in People |-> IF p \in First THEN "owner" ELSE None]
  /\ keys = {} /\ grant = [p \in People |-> NoGrant] /\ tokens = {}
  /\ ent = [p \in People |-> [gen |-> 0, on |-> FALSE, off |-> FALSE]] /\ etokens = {}
  /\ invite = NoInvite /\ req = [r \in Requests |-> Idle]
  /\ left = Steps /\ ids = 1 /\ cut = [p \in People |-> 0] /\ abuse = FALSE

(* ------------------------- the first check ------------------------------ *)
\* "leave" is a removal by the person themselves.
OwnerKinds == {"remove", "demote", "promote", "invite", "disconnect"}
May(kind, by, who) ==
  CASE kind \in OwnerKinds -> Owner(by) /\ who # by
    [] kind = "key" -> Owner(by) /\ who = by
    [] kind = "leave" -> Member(by) /\ who = by
    [] kind = "accept" -> invite.to = by /\ who = by /\ ~Member(by) /\ Owner(invite.by)
    [] kind = "consent" -> Member(by) /\ who = by
    \* An agent renews its token, or exchanges the code that it got.
    [] kind = "token" -> who = by /\ grant[by].id # 0
    [] kind = "assert" -> Member(by) /\ who = by /\ ~ent[by].off
    [] kind = "reconnect" -> Member(by) /\ who = by /\ ent[by].off
    [] OTHER -> FALSE
Useful(kind, who) ==
  CASE kind \in {"remove"} -> Member(who)
    [] kind = "demote" -> Owner(who)
    [] kind = "promote" -> role[who] = "member"
    [] kind = "invite" -> ~Member(who) /\ invite = NoInvite
    [] kind = "disconnect" -> grant[who].id # 0 \/ (ent[who].on /\ ~ent[who].off)
    [] OTHER -> TRUE

Start(r, kind, by, who) ==
  /\ req[r].kind = None /\ left > 0 /\ kind \in Kinds
  /\ May(kind, by, who) /\ Useful(kind, who)
  /\ (~RecountOwners /\ kind \in {"remove", "demote", "leave"} /\ Owner(who)) => Cardinality(Owners) > 1
  /\ req' = [req EXCEPT ![r] = [kind |-> kind, by |-> by, who |-> who,
                                id |-> grant[who].id, gen |-> ent[who].gen]]
  /\ left' = left - 1
  /\ UNCHANGED <<role, keys, grant, tokens, ent, etokens, invite, ids, cut, abuse>>

(* -------------------------- the transaction ----------------------------- *)
Done(r) == req' = [req EXCEPT ![r] = Idle]
\* The request is refused, or the process stops: nothing changes.
Refuse(r) ==
  /\ req[r].kind # None /\ Done(r)
  /\ UNCHANGED <<role, keys, grant, tokens, ent, etokens, invite, left, ids, cut, abuse>>

EndMembership(p, ends) ==
  /\ role' = [role EXCEPT ![p] = None]
  /\ cut' = [cut EXCEPT ![p] = @ + 1]
  /\ keys' = IF RemovalEndsKeys THEN {k \in keys : k.by # p} ELSE keys
  /\ grant' = IF ends THEN [grant EXCEPT ![p] = NoGrant] ELSE grant
  /\ ent' = IF ends /\ ent[p].on
            THEN [ent EXCEPT ![p] = [@ EXCEPT !.gen = @ + 1, !.on = FALSE]] ELSE ent

LastOwner(p) == RecountOwners /\ Owner(p) /\ Cardinality(Owners) = 1
\* Who asks for this change must still be an owner when it commits.
Asked(q) == RecheckActor => Owner(q.by)

CommitRemove(r) == LET q == req[r] IN
  /\ q.kind \in {"remove", "leave"} /\ Member(q.who) /\ ~LastOwner(q.who)
  /\ q.kind = "remove" => Asked(q)
  /\ EndMembership(q.who, RemovalEndsGrants) /\ Done(r)
  /\ abuse' = (abuse \/ (q.kind = "remove" /\ ~Owner(q.by)))
  /\ UNCHANGED <<tokens, etokens, invite, left, ids>>

CommitRole(r) == LET q == req[r] IN
  /\ q.kind \in {"demote", "promote"} /\ Member(q.who) /\ Asked(q)
  /\ q.kind = "demote" => ~LastOwner(q.who)
  /\ role' = [role EXCEPT ![q.who] = IF q.kind = "demote" THEN "member" ELSE "owner"]
  /\ keys' = IF q.kind = "demote" /\ DemotionEndsKeys THEN {k \in keys : k.by # q.who} ELSE keys
  /\ abuse' = (abuse \/ ~Owner(q.by)) /\ Done(r)
  /\ UNCHANGED <<grant, tokens, ent, etokens, invite, left, ids, cut>>

CommitInvite(r) == LET q == req[r] IN
  /\ q.kind = "invite" /\ invite = NoInvite /\ Asked(q)
  /\ \E new \in {"member", "owner"} : invite' = [by |-> q.by, to |-> q.who, role |-> new]
  /\ abuse' = (abuse \/ ~Owner(q.by)) /\ Done(r)
  /\ UNCHANGED <<role, keys, grant, tokens, ent, etokens, left, ids, cut>>

CommitAccept(r) == LET q == req[r] IN
  /\ q.kind = "accept" /\ invite.to = q.by /\ ~Member(q.by)
  /\ RecheckInviter => Owner(invite.by)
  /\ role' = [role EXCEPT ![q.by] = invite.role] /\ invite' = NoInvite
  /\ abuse' = (abuse \/ ~Owner(invite.by)) /\ Done(r)
  /\ UNCHANGED <<keys, grant, tokens, ent, etokens, left, ids, cut>>

CommitKey(r) == LET q == req[r] IN
  /\ q.kind = "key"
  /\ KeyNeedsMember => Member(q.by)
  /\ KeyNeedsOwner => Owner(q.by)
  /\ keys' = keys \cup {[by |-> q.by]} /\ Done(r)
  /\ UNCHANGED <<role, grant, tokens, ent, etokens, invite, left, ids, cut, abuse>>

\* Allow writes a new consent row, or the row that the person already has.
CommitConsent(r) == LET q == req[r] IN
  /\ q.kind = "consent" /\ (ConsentNeedsMember => Member(q.by))
  /\ IF grant[q.by].id # 0 /\ grant[q.by].id = q.id
     THEN grant' = [grant EXCEPT ![q.by] = [id |-> q.id, cut |-> cut[q.by], member |-> Member(q.by)]]
          /\ ids' = ids
     ELSE /\ grant[q.by].id = 0
          /\ grant' = [grant EXCEPT ![q.by] = [id |-> ids, cut |-> cut[q.by], member |-> Member(q.by)]]
          /\ ids' = ids + 1
  /\ Done(r) /\ UNCHANGED <<role, keys, tokens, ent, etokens, invite, left, cut, abuse>>

\* The token names the grant that the request read. The provider checks that
\* row again just before it signs, but a revocation can come right after.
CommitToken(r) == LET q == req[r] IN
  /\ q.kind = "token"
  /\ tokens' = tokens \cup {[by |-> q.by, id |-> q.id]} /\ Done(r)
  /\ UNCHANGED <<role, keys, grant, ent, etokens, invite, left, ids, cut, abuse>>

CommitAssert(r) == LET q == req[r] g == ent[q.by] IN
  /\ q.kind = "assert" /\ Member(q.by) /\ ~g.off
  /\ Generations => g.gen = q.gen
  /\ ent' = [ent EXCEPT ![q.by] = [@ EXCEPT !.on = TRUE]]
  /\ etokens' = etokens \cup {[by |-> q.by, gen |-> q.gen, cut |-> cut[q.by]]} /\ Done(r)
  /\ UNCHANGED <<role, keys, grant, tokens, invite, left, ids, cut, abuse>>

CommitDisconnect(r) == LET q == req[r] IN
  /\ q.kind = "disconnect" /\ Asked(q)
  /\ grant' = [grant EXCEPT ![q.who] = NoGrant]
  /\ ent' = IF ent[q.who].on
            THEN [ent EXCEPT ![q.who] = [gen |-> @.gen + 1, on |-> TRUE, off |-> TRUE]] ELSE ent
  /\ cut' = [cut EXCEPT ![q.who] = @ + 1] /\ Done(r)
  /\ UNCHANGED <<role, keys, tokens, etokens, invite, left, ids, abuse>>

CommitReconnect(r) == LET q == req[r] IN
  /\ q.kind = "reconnect" /\ Member(q.by) /\ ent[q.by].off
  /\ ent' = [ent EXCEPT ![q.by] = [gen |-> @.gen + 1, on |-> TRUE, off |-> FALSE]] /\ Done(r)
  /\ UNCHANGED <<role, keys, grant, tokens, etokens, invite, left, ids, cut, abuse>>

(* ------------------------ the identity provider ------------------------- *)
\* One transaction under the same lock. It always ended the grants.
ScimRemove(p) ==
  /\ Scim /\ left > 0 /\ Member(p) /\ (Owner(p) => Cardinality(Owners) > 1)
  /\ EndMembership(p, TRUE) /\ left' = left - 1
  /\ UNCHANGED <<tokens, etokens, invite, req, ids, abuse>>
ScimAdd(p) ==
  /\ Scim /\ left > 0 /\ ~Member(p)
  /\ role' = [role EXCEPT ![p] = "member"] /\ left' = left - 1
  /\ UNCHANGED <<keys, grant, tokens, ent, etokens, invite, req, ids, cut, abuse>>

Next ==
  \/ \E r \in Requests :
       \/ \E k \in Kinds, by, who \in People : Start(r, k, by, who)
       \/ Refuse(r) \/ CommitRemove(r) \/ CommitRole(r) \/ CommitInvite(r) \/ CommitAccept(r)
       \/ CommitKey(r) \/ CommitConsent(r) \/ CommitToken(r) \/ CommitAssert(r)
       \/ CommitDisconnect(r) \/ CommitReconnect(r)
  \/ \E p \in People : ScimRemove(p) \/ ScimAdd(p)
Spec == Init /\ [][Next]_vars

(* ------------------------------ the rules ------------------------------- *)
\* What the server accepts on each request: the live role, the live grant.
Works(t) == Member(t.by) /\ grant[t.by].id # 0 /\ (BindGrant => grant[t.by].id = t.id)
WorksE(t) == Member(t.by) /\ ent[t.by].on /\ ~ent[t.by].off /\ (Generations => ent[t.by].gen = t.gen)

\* Nobody gives, changes or takes away access unless they own the workspace at that moment.
OnlyOwners == ~abuse
\* An admin key works only while the person who issued it is an owner.
KeysWithinRole == \A k \in keys : Owner(k.by)
\* A key works only while the person who issued it belongs to the workspace.
KeysOfMembers == \A k \in keys : Member(k.by)
\* An agent that works was allowed after the last time that its access was ended.
NothingFromBefore ==
  /\ \A p \in People : (Member(p) /\ grant[p].id # 0) => (grant[p].cut = cut[p] /\ grant[p].member)
  /\ \A t \in etokens : WorksE(t) => t.cut = cut[t.by]
\* A disconnected grant never works again.
DisconnectHolds == \A t \in tokens : Works(t) => t.id = grant[t.by].id
SomebodyOwns == Owners # {}
Symmetry == Permutations(People \ First) \cup Permutations(Requests)
=============================================================================
