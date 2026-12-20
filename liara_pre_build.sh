#!/bin/sh
set -eu

cd "$(dirname "$0")"

# Liara installs the workspace dependencies before this hook runs. Installing
# again here can block the builder until its deployment timeout.
exit 0
