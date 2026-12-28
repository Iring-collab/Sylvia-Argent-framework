#!/usr/bin/env bash
# Optional Rust and Node/WebAssembly integration tests. No deployment.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
crate=argent/lantern/evidence-rs
out="${CARGO_TARGET_DIR:-$PWD/$crate/target}"
mkdir -p -- "$out"
export CARGO_TARGET_DIR="$(cd "$out" && pwd -P)"
cargo test --locked --manifest-path "$crate/Cargo.toml"
cargo test --locked --manifest-path argent/volition/extensions/always-on-intent/engine-rs/Cargo.toml
cargo build --locked --release --target wasm32-unknown-unknown --manifest-path "$crate/Cargo.toml"
source_file=argent/lantern/resonance-rs/resonance.rs
rustc --edition=2021 --test "$source_file" -o "$CARGO_TARGET_DIR/check-resonance"
"$CARGO_TARGET_DIR/check-resonance"
rustc --edition=2021 --target wasm32-unknown-unknown --crate-type=cdylib \
  -C opt-level=s -C panic=abort -C strip=symbols -C link-arg=--stack-first \
  -C link-arg=-zstack-size=8192 -C link-arg=--initial-memory=65536 \
  -C link-arg=--max-memory=65536 "$source_file" -o "$CARGO_TARGET_DIR/resonance.wasm"
node tools/check-wasm.mjs \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/argent_memory_evidence.wasm" \
  "$CARGO_TARGET_DIR/resonance.wasm"
