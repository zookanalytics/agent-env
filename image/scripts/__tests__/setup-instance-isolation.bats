#!/usr/bin/env bats
# setup-instance-isolation.bats
# Unit tests for setup-instance-isolation.sh with mocked filesystem
#
# Run with: bats image/scripts/__tests__/setup-instance-isolation.bats
# Or via Docker: docker run --rm -v "$PWD":/workspace bats/bats /workspace/image/scripts/__tests__/setup-instance-isolation.bats

# Setup: Create temp directories before each test
setup() {
  # Create isolated test environment
  export TEMP_ROOT=$(mktemp -d)
  export HOME="$TEMP_ROOT/home"
  export SHARED_DATA_DIR="$TEMP_ROOT/shared-data"
  # Always override: the image sets this to the real /shared-data store
  export CLAUDE_SECURESTORAGE_CONFIG_DIR="$SHARED_DATA_DIR/claude/secure-storage"
  STORE="$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"

  mkdir -p "$HOME"
  mkdir -p "$SHARED_DATA_DIR"

  # Create minimal .zshrc
  touch "$HOME/.zshrc"

  # Path to script under test - prefer repo version for development
  SCRIPT="${BATS_TEST_DIRNAME}/../setup-instance-isolation.sh"

  # If repo script is not available (e.g., in a container), fall back to installed version
  if [ ! -f "$SCRIPT" ]; then
    SCRIPT="/usr/local/bin/setup-instance-isolation.sh"
  fi
}

# Teardown: Clean up temp directories after each test
teardown() {
  rm -rf "$TEMP_ROOT"
}

# Helper: Run script with given AGENT_INSTANCE
run_isolation_script() {
  local workspace_id="$1"
  export AGENT_INSTANCE="$workspace_id"
  run bash "$SCRIPT"
}

# Helper: Write a Claude credentials file
# Args: $1 = path, $2 = expiresAt (ms epoch), $3 = token label
write_creds() {
  mkdir -p "$(dirname "$1")"
  printf '{"claudeAiOauth":{"accessToken":"%s","refreshToken":"r-%s","expiresAt":%s}}\n' \
    "$3" "$3" "$2" > "$1"
}

# =============================================================================
# Test: E003 - Fails if AGENT_INSTANCE is unset
# =============================================================================
@test "E003: fails if AGENT_INSTANCE unset" {
  unset AGENT_INSTANCE
  run bash "$SCRIPT"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E003"* ]]
  [[ "$output" == *"AGENT_INSTANCE is not set"* ]]
}

# =============================================================================
# Test: E004 - Fails if AGENT_INSTANCE contains invalid characters
# =============================================================================
@test "E004: fails if AGENT_INSTANCE contains invalid chars" {
  run_isolation_script "agent/1"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E004"* ]]
  [[ "$output" == *"invalid characters"* ]]
}

@test "E004: fails with spaces in AGENT_INSTANCE" {
  run_isolation_script "agent 1"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E004"* ]]
}

@test "E004: fails with special chars in AGENT_INSTANCE" {
  run_isolation_script "agent\$1"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E004"* ]]
}

# =============================================================================
# Test: E001 - Fails if /shared-data is read-only
# =============================================================================
@test "E001: fails if shared-data is read-only" {
  # Make shared-data read-only
  chmod 555 "$SHARED_DATA_DIR"

  run_isolation_script "test-instance"

  # Restore permissions for cleanup
  chmod 755 "$SHARED_DATA_DIR"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E001"* ]] || [[ "$output" == *"E002"* ]]
}

# =============================================================================
# Test: E005 reports the underlying error instead of a bare "not writable"
# =============================================================================
@test "E005: includes the underlying error when a directory is not writable" {
  # Root ignores permission bits, so chmod cannot make the probe fail
  [ "$(id -u)" -ne 0 ] || skip "requires a non-root user"
  mkdir -p "$SHARED_DATA_DIR/claude"
  chmod 555 "$SHARED_DATA_DIR/claude"

  run_isolation_script "test-instance"

  chmod 755 "$SHARED_DATA_DIR/claude"

  [ "$status" -eq 1 ]
  [[ "$output" == *"E005: ERROR: Directory not writable: $SHARED_DATA_DIR/claude"* ]]
  [[ "$output" == *"Cause:"*"Permission denied"* ]]
}

# =============================================================================
# Test: Creates correct directory structure
# =============================================================================
@test "creates correct directory structure" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify directories exist
  [ -d "$SHARED_DATA_DIR/claude" ]
  [ -d "$SHARED_DATA_DIR/gemini" ]
  [ -d "$SHARED_DATA_DIR/instance/test-instance/claude" ]
}

# =============================================================================
# Test: Write checks must not use the fixed `.write-test` name. Concurrent
# instances sharing that name deleted each other's probe and failed with E005.
# This guards against the fixed name returning; it does not simulate a race.
# =============================================================================
@test "write check ignores a probe file left by another instance" {
  # Simulate another container mid-check: its probe name is taken and cannot be rm'd
  mkdir -p "$SHARED_DATA_DIR/.write-test" "$SHARED_DATA_DIR/claude/.write-test"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" != *"E005"* ]]
  # The other instance's probe is left alone
  [ -d "$SHARED_DATA_DIR/claude/.write-test" ]
}

# =============================================================================
# Test: Always creates Claude config symlink (~/.claude.json)
# =============================================================================
@test "always creates Claude config symlink" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify symlink always created
  [ -L "$HOME/.claude.json" ]
  [ "$(readlink "$HOME/.claude.json")" = "$SHARED_DATA_DIR/claude/config.json" ]

  # Verify bootstrapped file exists
  [ -f "$SHARED_DATA_DIR/claude/config.json" ]
}

# =============================================================================
# Test: Creates Gemini symlink to shared directory
# =============================================================================
@test "creates Gemini symlink to shared directory" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify symlink
  [ -L "$HOME/.gemini" ]
  [ "$(readlink "$HOME/.gemini")" = "$SHARED_DATA_DIR/gemini" ]
}

# =============================================================================
# Test: Sets HISTFILE correctly in .zshrc
# =============================================================================
@test "sets HISTFILE correctly in .zshrc" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify marker and HISTFILE in .zshrc (marker is trailing comment)
  grep -q "\[setup-instance-isolation:HISTFILE\]" "$HOME/.zshrc"
  grep -q "^export HISTFILE=.*test-instance.*zsh_history" "$HOME/.zshrc"
}

# =============================================================================
# Test: Backs up existing non-symlink ~/.claude.json
# =============================================================================
@test "backs up existing non-symlink ~/.claude.json" {
  # Pre-create local MCP config file
  echo '{"mcpServers": {}}' > "$HOME/.claude.json"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify backup exists
  [ -f "$HOME/.claude.json.bak" ]

  # Verify original is now a symlink
  [ -L "$HOME/.claude.json" ]
}

# =============================================================================
# Test: Uses timestamped backup when .bak already exists
# =============================================================================
@test "uses timestamped backup when .bak already exists" {
  # Pre-create local MCP config file
  echo '{"mcpServers": {}}' > "$HOME/.claude.json"

  # Pre-create a .bak file
  echo '{"mcpServers": {"old": {}}}' > "$HOME/.claude.json.bak"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify original .bak still exists (wasn't overwritten)
  [ -f "$HOME/.claude.json.bak" ]

  # Verify a timestamped backup was created
  ls "$HOME/.claude.json.bak."* 2>/dev/null
  [ $? -eq 0 ]
}

# =============================================================================
# Test: Does not create .bak for empty directories
# =============================================================================
@test "does not create backup for empty directories" {
  # Pre-create empty .claude and .gemini directories
  mkdir -p "$HOME/.claude"
  mkdir -p "$HOME/.gemini"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"Removing empty directory"* ]]

  # Verify NO .bak directories were created
  [ ! -d "$HOME/.claude.bak" ]
  [ ! -d "$HOME/.gemini.bak" ]

  # Verify symlinks are correctly set up
  [ -L "$HOME/.claude" ]
  [ -L "$HOME/.gemini" ]
}

# =============================================================================
# Test: Idempotent - safe to run twice
# =============================================================================
@test "idempotent - safe to run twice" {
  run_isolation_script "test-instance"
  [ "$status" -eq 0 ]

  # Run again
  run_isolation_script "test-instance"
  [ "$status" -eq 0 ]

  # Verify symlinks still correct
  [ -L "$HOME/.claude" ]
  [ -L "$HOME/.gemini" ]
}

# =============================================================================
# Test: Bootstraps empty settings.json if not exists
# =============================================================================
@test "bootstraps empty settings.json if not exists" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify settings file exists
  [ -f "$SHARED_DATA_DIR/claude/settings.json" ]

  # Verify it's valid JSON
  jq empty "$SHARED_DATA_DIR/claude/settings.json"
  [ $? -eq 0 ]

  # Verify symlink in per-instance claude dir
  [ -L "$HOME/.claude/settings.json" ]
}

# =============================================================================
# Test: Creates ~/.claude symlink to per-instance directory
# =============================================================================
@test "creates ~/.claude symlink to per-instance directory" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify symlink
  [ -L "$HOME/.claude" ]
  [ "$(readlink "$HOME/.claude")" = "$SHARED_DATA_DIR/instance/test-instance/claude" ]
}

# =============================================================================
# Test: Exports AGENT_INSTANCE to .zshrc
# =============================================================================
@test "exports AGENT_INSTANCE to .zshrc" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # Verify AGENT_INSTANCE export in .zshrc (marker is trailing comment)
  grep -q "^export AGENT_INSTANCE=" "$HOME/.zshrc"
  grep -q "\[setup-instance-isolation:AGENT_INSTANCE\]" "$HOME/.zshrc"
}

# =============================================================================
# Test: Valid instance IDs with hyphens and underscores
# =============================================================================
@test "accepts valid instance IDs with hyphens" {
  run_isolation_script "my-test-instance"
  [ "$status" -eq 0 ]
}

@test "accepts valid instance IDs with underscores" {
  run_isolation_script "my_test_instance"
  [ "$status" -eq 0 ]
}

@test "accepts alphanumeric instance IDs" {
  run_isolation_script "agent123"
  [ "$status" -eq 0 ]
}

# =============================================================================
# Test: Rollback on mid-script failure (uses FAIL_AT_STEP)
# =============================================================================
@test "rollback restores state on mid-script failure" {
  # Pre-create a local .claude.json that will be backed up
  echo '{"mcpServers": {}}' > "$HOME/.claude.json"

  # Fail after step 5 (after symlinks created, before settings)
  export FAIL_AT_STEP=5

  run_isolation_script "test-instance"

  [ "$status" -eq 1 ]
  [[ "$output" == *"TEST MODE: Simulating failure"* ]]
  [[ "$output" == *"Rolling back"* ]]

  # Verify rollback actually cleaned up filesystem state:
  # 1. Symlinks created before failure should be removed
  [ ! -L "$HOME/.claude" ] || [ ! -e "$HOME/.claude" ]

  # 2. Backup file should be restored OR still exist for manual recovery
  [ -f "$HOME/.claude.json.bak" ] || [ -f "$HOME/.claude.json" ]

  # 3. The rollback output should indicate action was taken
  [[ "$output" == *"Restoring"* ]] || [[ "$output" == *"Removing"* ]]
}

# =============================================================================
# Test: Disables conflicting HISTFILE exports in .zshrc
# =============================================================================
@test "disables conflicting HISTFILE exports in .zshrc" {
  # Pre-create .zshrc with an existing HISTFILE export
  echo 'export HISTFILE="$HOME/.zsh_history"' >> "$HOME/.zshrc"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]

  # The original export should be commented out
  grep -q "#DISABLED_BY_ISOLATION#" "$HOME/.zshrc"
}

# =============================================================================
# Test: Shows success message on completion
# =============================================================================
@test "shows success message on completion" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"Instance isolation complete"* ]]
  [[ "$output" == *"test-instance"* ]]
}

# =============================================================================
# Shared Claude Credential Store Tests
# Claude Code reads/writes credentials directly in CLAUDE_SECURESTORAGE_CONFIG_DIR;
# the script only creates that directory and seeds it once from legacy files.
# =============================================================================

@test "first instance: creates private store dir, nothing to seed" {
  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"No existing credentials found"* ]]
  [ -d "$CLAUDE_SECURESTORAGE_CONFIG_DIR" ]
  [ "$(stat -c %a "$CLAUDE_SECURESTORAGE_CONFIG_DIR")" = "700" ]
  [ ! -e "$STORE" ]
  [ ! -e "$HOME/.claude/.credentials.json" ]
}

@test "seeds store from legacy shared credentials file" {
  write_creds "$SHARED_DATA_DIR/claude/credentials.json" 1000 "legacy"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"Seeded shared credential store"* ]]
  [ -f "$STORE" ] && [ ! -L "$STORE" ]
  grep -q '"legacy"' "$STORE"
  [ "$(stat -c %a "$STORE")" = "600" ]
  # Legacy file is copied, not moved
  [ -f "$SHARED_DATA_DIR/claude/credentials.json" ]
}

@test "seeds store from freshest credentials by expiresAt, not mtime" {
  write_creds "$SHARED_DATA_DIR/claude/credentials.json" 1000 "stale-legacy"
  write_creds "$SHARED_DATA_DIR/instance/inst-A/claude/.credentials.json" 9000 "freshest"
  touch -d "1 day ago" "$SHARED_DATA_DIR/instance/inst-A/claude/.credentials.json"
  write_creds "$SHARED_DATA_DIR/instance/inst-B/claude/.credentials.json" 5000 "newer-mtime"

  run_isolation_script "inst-C"

  [ "$status" -eq 0 ]
  grep -q '"freshest"' "$STORE"
}

@test "seeding skips symlinks, invalid JSON, and entries without a refresh token" {
  write_creds "$SHARED_DATA_DIR/instance/good/claude/.credentials.json" 1000 "good"
  write_creds "$TEMP_ROOT/elsewhere.json" 9999 "via-symlink"
  mkdir -p "$SHARED_DATA_DIR/instance/linked/claude"
  ln -s "$TEMP_ROOT/elsewhere.json" "$SHARED_DATA_DIR/instance/linked/claude/.credentials.json"
  mkdir -p "$SHARED_DATA_DIR/instance/broken/claude" "$SHARED_DATA_DIR/instance/norefresh/claude"
  echo 'not json' > "$SHARED_DATA_DIR/instance/broken/claude/.credentials.json"
  echo '{"claudeAiOauth":{"accessToken":"x","expiresAt":99999}}' \
    > "$SHARED_DATA_DIR/instance/norefresh/claude/.credentials.json"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  grep -q '"good"' "$STORE"
}

@test "never replaces an existing store, even with fresher legacy credentials" {
  write_creds "$STORE" 1000 "live"
  write_creds "$SHARED_DATA_DIR/instance/other/claude/.credentials.json" 9000 "fresher-copy"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"Shared credential store already present"* ]]
  grep -q '"live"' "$STORE"
}

@test "removes legacy per-instance credentials symlink" {
  write_creds "$SHARED_DATA_DIR/claude/credentials.json" 1000 "legacy"
  mkdir -p "$SHARED_DATA_DIR/instance/test-instance/claude"
  ln -s "$SHARED_DATA_DIR/claude/credentials.json" \
    "$SHARED_DATA_DIR/instance/test-instance/claude/.credentials.json"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"Removed legacy"* ]]
  [ ! -e "$HOME/.claude/.credentials.json" ]
  [ ! -L "$HOME/.claude/.credentials.json" ]
}

@test "warns when CLAUDE_SECURESTORAGE_CONFIG_DIR is unset, uses default dir" {
  unset CLAUDE_SECURESTORAGE_CONFIG_DIR
  write_creds "$SHARED_DATA_DIR/claude/credentials.json" 1000 "legacy"

  run_isolation_script "test-instance"

  [ "$status" -eq 0 ]
  [[ "$output" == *"CLAUDE_SECURESTORAGE_CONFIG_DIR is not set"* ]]
  grep -q '"legacy"' "$SHARED_DATA_DIR/claude/secure-storage/.credentials.json"
}

@test "credential store setup is idempotent" {
  write_creds "$SHARED_DATA_DIR/claude/credentials.json" 1000 "legacy"

  run_isolation_script "test-instance"
  [ "$status" -eq 0 ]
  run_isolation_script "test-instance"
  [ "$status" -eq 0 ]

  [[ "$output" == *"Shared credential store already present"* ]]
  grep -q '"legacy"' "$STORE"
  [ -z "$(find "$CLAUDE_SECURESTORAGE_CONFIG_DIR" -name '.credentials.seed.*')" ]
}
