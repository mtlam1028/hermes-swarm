#!/usr/bin/env bash
# C8 — reproducible judge environment for hermes-swarm.
#
# Builds a clean Hermes Agent v1.1.1 runtime from the pinned commit
# (uv sync --frozen), then runs the same gate the catalog CI runs plus the
# offline unit suite. Usage: scripts/bootstrap.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HERMES_REPO="${HERMES_REPO:-https://github.com/NousResearch/hermes-agent.git}"
HERMES_SHA="${HERMES_SHA:-4f19896848cf7d09d934ec99c12f1c2e6c7de6ec}"
RUNTIME_DIR="${SWARM_HERMES_RUNTIME:-${XDG_CACHE_HOME:-$HOME/.cache}/hermes-swarm-runtime/hermes-1.1.1}"
PYTHON_VERSION="${PYTHON_VERSION:-3.14}"

UV="${UV:-}"
if [ -z "$UV" ]; then
  if command -v uv >/dev/null 2>&1; then
    UV="$(command -v uv)"
  elif [ -x "$HOME/.local/bin/uv" ]; then
    UV="$HOME/.local/bin/uv"
  else
    echo "bootstrap: uv not found. Install uv (https://docs.astral.sh/uv/) or set UV=/path/to/uv" >&2
    exit 1
  fi
fi

echo "==> Hermes pinned commit: $HERMES_SHA"
echo "==> Runtime directory:     $RUNTIME_DIR"

if [ ! -d "$RUNTIME_DIR/.git" ]; then
  mkdir -p "$(dirname "$RUNTIME_DIR")"
  git clone --filter=blob:none --no-checkout "$HERMES_REPO" "$RUNTIME_DIR"
fi

if ! git -C "$RUNTIME_DIR" cat-file -e "${HERMES_SHA}^{commit}" 2>/dev/null; then
  git -C "$RUNTIME_DIR" fetch --depth=1 origin "$HERMES_SHA"
fi
git -C "$RUNTIME_DIR" checkout --detach "$HERMES_SHA"
ACTUAL="$(git -C "$RUNTIME_DIR" rev-parse HEAD)"
if [ "$ACTUAL" != "$HERMES_SHA" ]; then
  echo "bootstrap: runtime is at $ACTUAL, expected $HERMES_SHA" >&2
  exit 1
fi

echo "==> uv sync --frozen"
(cd "$RUNTIME_DIR" && "$UV" sync --frozen --python "$PYTHON_VERSION")

HERMES="$RUNTIME_DIR/.venv/bin/hermes"
PY="$RUNTIME_DIR/.venv/bin/python"
if [ ! -x "$HERMES" ]; then
  echo "bootstrap: $HERMES was not built" >&2
  exit 1
fi

cd "$REPO_ROOT"
echo "==> hermes plugins manifest . --check"
"$HERMES" plugins manifest . --check

echo "==> hermes plugins validate . --require-sdk --install-deps"
"$HERMES" plugins validate . --require-sdk --install-deps

echo "==> offline unit suite"
PYTHONPATH="$REPO_ROOT" "$PY" -m unittest discover -s "$REPO_ROOT/tests" -p 'test_*.py' -v

echo "==> desktop plugin contract load test (Node ESM, stubbed SDK)"
if command -v node >/dev/null 2>&1; then
  node "$REPO_ROOT/tests-js/desktop_plugin.test.mjs"
else
  echo "bootstrap: node is required for the desktop plugin contract test" >&2
  exit 1
fi

echo "==> animation state logic test (Node, stubbed SDK)"
if command -v node >/dev/null 2>&1; then
  node "$REPO_ROOT/tests-js/animations.test.mjs"
else
  echo "bootstrap: node is required for the animation state logic test" >&2
  exit 1
fi

echo "==> pane tabs logic test (Node, stubbed SDK)"
if command -v node >/dev/null 2>&1; then
  node "$REPO_ROOT/tests-js/pane_tabs.test.mjs"
else
  echo "bootstrap: node is required for the pane tabs logic test" >&2
  exit 1
fi

echo "==> bootstrap OK (runtime: $RUNTIME_DIR, sha: $HERMES_SHA)"
