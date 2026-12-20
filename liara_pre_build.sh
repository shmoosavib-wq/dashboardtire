#!/bin/sh
set -eu

cd "$(dirname "$0")"

# Liara's default install omits workspace build tools. Rebuild the dependency
# tree from the builder cache so Prisma, TypeScript and Vite are available without
# waiting on an external registry during deployment.
npm ci --include=dev --offline --ignore-scripts --no-audit --no-fund
