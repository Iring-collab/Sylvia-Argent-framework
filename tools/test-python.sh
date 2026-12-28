#!/usr/bin/env bash
# Run each discovery root in a fresh interpreter (several modules have a core/).
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
export PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1
python3 -c 'from jsonschema import Draft202012Validator' || {
  echo "The contract suite needs jsonschema. See docs/GETTING_STARTED.md." >&2
  exit 1
}
for suite in tests argent/{aegis,incarnation/tests,lantern/core,morph,polaris/test,pulse,weave} \
  integrations/local_mcp memory_sync; do
  echo "==> $suite"
  python3 -m unittest discover -s "$suite" -p 'test*.py'
done
