#!/bin/sh
set -e
dest="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/codex-crew"
mkdir -p "$dest"
cp -R "$(dirname "$0")/skills/codex-crew/." "$dest/"
echo "installed to $dest"
node "$dest/scripts/codex-crew.mjs" doctor
