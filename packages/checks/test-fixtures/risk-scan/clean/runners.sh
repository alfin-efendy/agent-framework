#!/usr/bin/env bash
set -euo pipefail

# Every package-runner invocation here is pinned to an exact version, including a
# scoped package and an option-prefixed invocation, so the risk scan stays quiet.
bunx sample@1.2.3
npx --yes sample@2.0.0
bunx --bun @scope/sample@3.1.0
