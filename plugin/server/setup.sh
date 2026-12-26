#!/bin/sh
# The server setup is setup.mjs, the same on a Mac, Windows and Linux. This runs it, for whoever knows it by this name.
exec node "$(dirname "$0")/setup.mjs" "$@"
