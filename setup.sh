#!/bin/sh
# Convenience wrapper: same as `node scripts/setup.mjs`. Pass --doctor or --uninstall.
command -v node >/dev/null 2>&1 || { echo "Periscope needs Node.js 18+ (https://nodejs.org)."; exit 1; }
exec node "$(dirname "$0")/scripts/setup.mjs" "$@"
