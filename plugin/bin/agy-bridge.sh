#!/usr/bin/env bash
set -euo pipefail
NODE="${AGY_BRIDGE_NODE:-$HOME/.local/node/bin/node}"
[ -x "$NODE" ] || NODE="$(command -v node)"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$NODE" "$DIR/agy-bridge.js" "$@"
