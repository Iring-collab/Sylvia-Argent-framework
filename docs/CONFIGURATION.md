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
