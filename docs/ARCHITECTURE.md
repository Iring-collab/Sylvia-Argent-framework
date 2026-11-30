# Architecture

The nine first-level modules own distinct domains; an adapter connects a domain to a host or persistence implementation. The public tree is not a copy of a running deployment.

| Module | Domain | Included in this snapshot |
|---|---|---|
| POLARIS | Persona and governance sources | Governance path resolution, configurable persona placeholder |
| AEGIS | Authorization and privacy | Host attestation and fail-closed output decision |
| ATLAS | Canonical memory, provenance and source integrity | Authority layout, immutable event writer, isolated cooperative raw storage, ownership fencing, recovery and host bridge |
| WEAVE | Change classification and synchronization | Git append-only event transport, change-scope planner and per-scope acknowledgement cursors |
| LANTERN | Retrieval and resolution | Rank fusion, revision gate, SQLite candidate index, lexical and optional semantic socket service |
| SILVERLINE | Context continuity | Focus, bounded context composition and peripheral awareness selectors |
| MORPH | Tendency evolution | Evidence-gated projection, frozen-baseline compiler, dynamic packet and neutral model calibration |
| PULSE | Diagnostics and stalled progress | Effective revision diagnostics and StallGuard observer |
| BEACON | Communication and task coordination | Relay HTTP API, SQLite Todo store, routing, ledger replay and response references |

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

The sandbox turn assembly in `integrations/argent_standalone/turn-runtime.mjs` connects governance, native messages, retrieval authorization, context composition, optional baseline/packet, model callback and final release gate. Host services remain injected; no live production model provider or complete MCP service is bundled yet.
