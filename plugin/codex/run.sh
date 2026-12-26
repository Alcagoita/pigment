#!/bin/sh
# Runs hook.mjs or panel.mjs with a Node that takes the core's TypeScript as it is (22.18 or later):
# the one the ChatGPT app brings, so there is nothing to install, else the computer's own.
here=$(cd "$(dirname "$0")" && pwd)
entry=$1
shift
# After a command of the chat's: only one that may have moved the branch is worth starting Node for.
if [ "${1:-}" = git ]; then
  given=$(cat)
  case "$given" in *git*|*gh\ *) ;; *) exit 0 ;; esac
  printf '%s' "$given" | sh "$here/run.sh" "$entry"
  exit
fi
run() { exec "$node" --disable-warning=ExperimentalWarning "$here/$entry.mjs" "$@"; }
node=/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node
[ -x "$node" ] && run "$@"
for node in \
  "${CODEX_MCP_NODE_PATH:-}" \
  "${HOME:-}/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node" \
  "$(command -v node 2>/dev/null)" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node
do
  [ -n "$node" ] && [ -x "$node" ] || continue
  [ "$("$node" -p 'process.features.typescript ? 1 : 0' 2>/dev/null)" = 1 ] || continue
  run "$@"
done
echo "Pigment needs Node.js 22.18 or later, from nodejs.org. Nothing is being counted until it's there." >&2
exit 1
