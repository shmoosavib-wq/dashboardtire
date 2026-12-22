#!/bin/sh
set -eu

cd "$(dirname "$0")"

# Liara's automatic install can leave workspace CLI binaries unavailable.
npm ci --include=dev
