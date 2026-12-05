#!/bin/bash
# DevContainer sanity check - extensible script verifying container expectations
# Add checks as container capabilities grow
set -u  # Fail on undefined variables

PASS=0
FAIL=0

check() {
  if eval "$2" > /dev/null 2>&1; then
    echo "✓ $1"
    PASS=$((PASS + 1))
  else
    echo "✗ $1"
    FAIL=$((FAIL + 1))
  fi
}

echo "Running DevContainer sanity checks..."
echo "---"

# Core runtimes
check "bun runtime" "bun --version"
check "node runtime" "node --version"
check "pnpm runtime" "pnpm --version"
check "uv runtime" "uv --version"
check "uv finds system python" "uv python find --system"

# AI CLIs
check "claude cli" "command -v claude"
check "gemini cli" "command -v gemini"
check "skills cli" "npx --yes skills --version"

# DevContainer tools
check "git available" "git --version"
check "gh cli available" "gh --version"

echo "---"
echo "Passed: $PASS, Failed: $FAIL"
[ $FAIL -eq 0 ]
