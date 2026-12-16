----------------------------- MODULE ChatRecovery -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANT BumpOnRecovery

Cores == {"desktop", "serve"}
Messages == {"hero/1", "rock/1"}
Idle == "idle"

VARIABLES driver, revision, local, accepted, pending, acknowledged, held, blocks,
          asleep, stale, staleWrite

vars == <<driver, revision, local, accepted, pending, acknowledged, held, blocks,
          asleep, stale, staleWrite>>

Init ==
    /\ driver = Idle
    /\ revision = 1
    /\ local = [c \in Cores |-> 0]
    /\ accepted = {}
    /\ pending = {}
    /\ acknowledged = {}
    /\ held = {}
    /\ blocks = {}
    /\ asleep = {}
    /\ stale = FALSE
    /\ staleWrite = FALSE

\* The first send claims an idle chat. A follow-up saves its pending delivery
\* before the provider gets it. Either transaction advances the revision.
Send(c, m) ==
    /\ c \notin asleep
    /\ driver \in {Idle, c}
    /\ m \notin accepted
    /\ driver' = c
    /\ revision' = revision + 1
    /\ local' = [local EXCEPT ![c] = revision']
    /\ accepted' = accepted \cup {m}
    /\ pending' = pending \cup {m}
    /\ UNCHANGED <<acknowledged, held, blocks, asleep, stale, staleWrite>>

Acknowledge(m) ==
    /\ driver \notin asleep
    /\ m \in pending \ acknowledged
    /\ acknowledged' = acknowledged \cup {m}
    /\ UNCHANGED <<driver, revision, local, accepted, pending, held, blocks, asleep, stale, staleWrite>>

Sleep ==
    /\ driver # Idle
    /\ driver \notin asleep
    /\ asleep' = asleep \cup {driver}
    /\ UNCHANGED <<driver, revision, local, accepted, pending, acknowledged, held, blocks, stale, staleWrite>>

\* Only a live observer that waited through the expiry period may settle a driver.
Expire ==
    /\ driver \in asleep
    /\ Cores \ asleep # {}
    /\ ~stale
    /\ stale' = TRUE
    /\ UNCHANGED <<driver, revision, local, accepted, pending, acknowledged, held, blocks, asleep, staleWrite>>

Wake(c) ==
    /\ c \in asleep
    /\ asleep' = asleep \ {c}
    /\ stale' = IF driver = c THEN FALSE ELSE stale
    /\ UNCHANGED <<driver, revision, local, accepted, pending, acknowledged, held, blocks, staleWrite>>

\* A core can still hold a completion after its chat was settled. As in
\* ChatStore.write the SQL predicate checks the revision, not the driver.
Finish(c) ==
    /\ c \notin asleep
    /\ local[c] = revision
    /\ staleWrite' = (driver # c)
    /\ revision' = revision + 1
    /\ driver' = Idle
    /\ blocks' = blocks \cup acknowledged
    /\ held' = held \cup (pending \ acknowledged)
    /\ pending' = {}
    /\ acknowledged' = {}
    /\ stale' = FALSE
    /\ UNCHANGED <<local, accepted, asleep>>

Settle ==
    /\ stale
    /\ driver' = Idle
    /\ revision' = IF BumpOnRecovery THEN revision + 1 ELSE revision
    /\ blocks' = blocks \cup acknowledged
    /\ held' = held \cup (pending \ acknowledged)
    /\ pending' = {}
    /\ acknowledged' = {}
    /\ stale' = FALSE
    /\ UNCHANGED <<local, accepted, asleep, staleWrite>>

Resolve == Settle \/ (\E c \in Cores : Finish(c))
Next ==
    \/ \E c \in Cores, m \in Messages : Send(c, m)
    \/ \E m \in Messages : Acknowledge(m)
    \/ Sleep \/ Expire \/ (\E c \in Cores : Wake(c))
    \/ Resolve
    \/ /\ driver = Idle /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ SF_vars(Resolve) /\ WF_vars(Expire)
        /\ (\A c \in Cores : WF_vars(Wake(c)))

NoStaleWrite == ~staleWrite
OneDisposition ==
    /\ acknowledged \subseteq pending
    /\ accepted = pending \cup held \cup blocks
    /\ Cardinality(accepted) = Cardinality(pending) + Cardinality(held) + Cardinality(blocks)
    /\ (driver = Idle) = (pending = {})
Recovered == \A m \in Messages : (m \in accepted) ~> (m \in blocks \cup held)
=============================================================================
