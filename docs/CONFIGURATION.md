# Configure an independent local instance

Do not put real memories, identity evidence, access tokens, live service credentials or personal persona files in a public repository.

## Persona and privacy

Use the examples in `argent/polaris/assets/persona/` and `argent/aegis/rules/` as writing guides. Copy them to local files named `Persona_v1.0.md` and `Privacy_Fence.md` respectively. Keep these local. The host must select and version the authoritative governance files and verify actual load status. The example policy is guidance; it is not an installed security control.

MORPH starts from explicitly initialized trait definitions with no personal state. A verified, immutable source event is required to update evidence-based tendencies. Configure model-specific prompts and calibration in your host; no private baseline or model profile is shipped.

## Memory and isolated retrieval

The public authority marker selects `argent/atlas/memory/`. Empty event and episode directories are supplied. Write a **synthetic** event locally for the quickstart:

```sh
cp examples/synthetic-event.json argent/atlas/memory/events/synthetic-event.json
ROOT="$(pwd)"
RUN="$(mktemp -d)"
chmod 700 "$RUN"
node argent/lantern/adapters/standalone/recall-service.mjs --sandbox \
  --repo-root "$ROOT" --runtime-root "$RUN"
```

The runtime directory must be separate from the repository and private. In another terminal, query the local Unix socket (replace the path with the printed temporary directory if necessary):

```sh
printf '%s\n' '{"query":"orchid","limit":5}' | nc -U /path/to/runtime/recall.sock
```

Stop the process with Ctrl-C and remove the temporary runtime directory when finished. The index is a derived cache. It is not the authority for the original source; never grant source access based solely on an index hit. The optional semantic artifact and embedding socket must be explicitly configured together inside the isolated fixture roots. The socket is local; do not expose it as an unauthenticated network service.

## Host requirements

A host supplies verified session and message IDs, authenticated audience/source access, source lineage, model adapter, and independently enforced output permissions. Never accept model-provided authentication claims. BEACON routing describes execution policy, not a standalone permission grant. Do not connect this development snapshot to a live production deployment without the missing integrations.

## Explicit event transport (WEAVE)

The public source repository is not a destination for personal data. Use a separate access-controlled private data repository (or an isolated local bare Git repository for testing). The target must have the same authority-layout marker as your data checkout. The code does not contain any default remote.

From the framework code checkout, with absolute paths to your separate data root and candidate:

```sh
python memory_sync/write_event.py --root "$DATA_ROOT" --candidate "$CANDIDATE"
python memory_sync/merge.py --root "$DATA_ROOT"
python memory_sync/sync.py --root "$DATA_ROOT" --remote "$PRIVATE_REMOTE" --branch main
python memory_sync/incremental_sync.py --root "$DATA_ROOT" --ref HEAD
```

The first command publishes a canonical immutable event locally; the second builds a derived index; the third explicitly sends events to the supplied remote. The final command inspects a local Git checkout and plans scope-specific refresh tasks. Use `--ack --completed <scope...>` only after the host performs those tasks. No background service is installed; refresh manually. Keep legacy pins and any authorized-redaction records in a private deployment only. The Git transport supports an explicit watch option for users' own deployments, but this project has no automated publication or sync to the public source repository.

## BEACON local API

The Relay/Todo HTTP service listens on loopback only. It uses a separate private directory, creates local credentials on first start, and does not launch a model, script executor, remote export, notification, or browser session.

```sh
RELAY_ROOT="$(mktemp -d)"
chmod 700 "$RELAY_ROOT"
ARGENT_RELAY_ROOT="$RELAY_ROOT" RELAY_AUTO_MIGRATE=1 node argent/beacon/adapters/node-host/relay-host.mjs
```

The initial schema migration flag is for a new isolated database. In a separate shell set `RELAY_ROOT` to that same directory and read the locally generated `tokens.json` without sharing its contents.

```sh
TOKEN="$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["gpt-work"])' "$RELAY_ROOT/tokens.json")"
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3100/relay/v1/health
curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"Synthetic task","owner":"gpt","priority":"P2"}' \
  http://127.0.0.1:3100/relay/v1/todo/create
```

API routes use the existing `/relay/v1/` protocol. The operator principal has administrative privileges; do not expose its token to agents. Todo read/write principals are separately configurable. Browser UI authentication, voice assets and script execution are deliberately excluded from this distribution; the Todo module retains reusable UI rendering functions. No automatic Git export runs.

## Sandbox host and model

`integrations/argent_standalone/host-bridge.mjs` archives explicitly authorized native messages with immutable source evidence. `turn-runtime.mjs` accepts a trusted host-service object and a model callback. The supplied `turn-runtime.test.mjs` exercises the assembly using a synthetic model and the actual AEGIS output gate; this is not a provider adapter. No private personality baseline is included. The public model-profile module returns neutral behavior until the deployment supplies its own independently verified profile.
