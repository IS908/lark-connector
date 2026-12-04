#!/usr/bin/env bash
# Starts lark-connector in the foreground with timestamped logs on stderr.
# Run it inside tmux (or any supervisor) to keep it alive:
#   tmux new-session -d -s lark-connector 'bash scripts/start.sh'
set -euo pipefail
cd "$(dirname "$0")/.."

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt 22 ]; then
  echo "lark-connector needs Node 22 or newer (found $(node -v))" >&2
  exit 1
fi

exec node --import tsx src/index.ts "$@" 2> >(while IFS= read -r line; do printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$line"; done >&2)
