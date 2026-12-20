#!/bin/sh
set -eu

cd "$(dirname "$0")"

# Liara installs the workspace dependencies before this hook runs. Re-running
# `npm ci` here deletes the installed tree and can leave the builder waiting
# until its deployment timeout. Only install development dependencies when the
# build tools are genuinely missing.
if [ -x node_modules/.bin/tsc ] && [ -x node_modules/.bin/vite ]; then
  exit 0
fi

npm install --include=dev --ignore-scripts --no-audit --no-fund
