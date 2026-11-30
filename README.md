# Sylvia · ARGENT Framework

ARGENT (银辉) is a modular framework for persistent AI personas, source-linked memory, privacy enforcement, conversation continuity and cross-host coordination. Model providers, user interfaces and execution environments are replaceable hosts, not additional personality or memory authorities.

**Release status: 0.1.0 development snapshot / initial portable-core distribution.** All nine domain modules contain implementation code. This first distribution includes the standalone LANTERN lexical/optional semantic candidate service, ATLAS isolated storage adapters and a selection of domain tests. It is not yet the complete standalone application: host integration, full memory synchronization, the complete BEACON server and a unified model runtime still require publication work. No claims of production readiness or production equivalence are made.

## Start here

- [Architecture and module map](docs/ARCHITECTURE.md)
- [Local data, persona and privacy configuration](docs/CONFIGURATION.md)
- [Publication scope and limitations](docs/RELEASE_SCOPE.md)
- [License](LICENSE): Apache-2.0 for original framework code.

### Local smoke tests

Prerequisites: Python 3.10+ and Node.js 22.13+ (Node's built-in SQLite module). Use a POSIX environment for Unix socket and file permission tests. No external account, model API, credentials, or private data are required.

```sh
python -m unittest argent.weave.test_change_scope argent.pulse.test_status_probe tests.test_public_core
npm test
node examples/core-demo.mjs
```

These commands are the intended test entrypoints; execution status is documented in the release scope. The example exercises portable policies on synthetic inputs, not a live AI.

### Try the isolated recall service

See [configuration guide](docs/CONFIGURATION.md) for an example source and socket request. Search results are **candidates**, not permission to disclose source content. The trusted host is responsible for source authorization, provenance verification, final output gating and actual model integration.

This is a manually published source snapshot, not a synchronized mirror. No personal persona, memories, credentials, live configurations or private Git history are included.
