# Architecture

The nine first-level modules own distinct domains; an adapter connects a domain to a host or persistence implementation. The public tree is not a copy of a running deployment.

| Module | Domain | Included in this initial snapshot |
|---|---|---|
| POLARIS | Persona and governance sources | Governance path resolution, configurable persona placeholder |
| AEGIS | Authorization and privacy | Host attestation and fail-closed output decision |
| ATLAS | Canonical memory, provenance and source integrity | Authority layout, event schema, isolated raw storage and read-side projection |
| WEAVE | Change classification and synchronization | Change scope planner (transport and cursor persistence pending) |
| LANTERN | Retrieval and resolution | Rank fusion, revision gate, SQLite candidate index, lexical and optional semantic socket service |
| SILVERLINE | Context continuity | Focus, bounded context composition and peripheral awareness selectors |
| MORPH | Tendency evolution | Evidence-gated deterministic projection engine and configurable public quarantine marker |
| PULSE | Diagnostics and stalled progress | Effective revision diagnostics and StallGuard observer |
| BEACON | Communication and task coordination | Routing, ledger replay and response-reference contracts (server and persistence integration pending) |

The host owns real authorization, model identity and invocation, raw event acquisition, side effects, delivery and actual runtime lifecycle. A candidate is not an authorization, a stored record is not a delivered model input, and a published source snapshot is not a production deployment.

## Typical turn

1. The host loads the configured persona and privacy policy.
2. AEGIS evaluates independently established access and disclosure conditions.
3. ATLAS stores authorized original events and retains source/revision evidence.
4. WEAVE classifies source changes for downstream synchronization and indexing.
5. LANTERN returns source-linked candidates.
6. SILVERLINE selects bounded context for the current conversation; MORPH may supply evidence-based tendency context.
7. The host calls a model and applies the independent output gate.
8. PULSE observes progress, and BEACON coordinates authorized tasks and messages.

This is a logical flow; the unified host runtime is not included in this initial snapshot.
