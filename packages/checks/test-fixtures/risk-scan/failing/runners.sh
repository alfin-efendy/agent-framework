#!/usr/bin/env bash
set -euo pipefail

# Option-prefixed but unpinned: the package carries no exact version.
bunx --bun sample

# Scoped but unpinned: a scope marker is not a version.
npx @scope/sample
