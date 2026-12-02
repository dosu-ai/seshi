#!/bin/sh
# Install seshi on a managed Mac and set it up for every user (docs/fleet.md).
# For Jamf Pro, Kandji, Intune and Workspace ONE: runs as root, and is safe to run again.
#
# Jamf parameters: $4 the seshi version (latest when empty), $5 the org key (only without an IdP).
set -eu

SESHI_VERSION="${4:-${SESHI_VERSION:-}}"   # e.g. 0.43.0; the latest release when empty
ORG_KEY="${5:-${ORG_KEY:-}}"               # only with [managed] org_key_file below
BIN_DIR="/usr/local/bin"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# The managed config every user's seshi reads (deploy/mdm/managed.example.toml explains each key).
cat > "$WORK/managed.toml" <<'TOML'
server = "https://seshi.acme.internal"

[capture]
remotes = ["github.com/acme"]

[managed]
agents = ["claude-code", "codex", "cursor"]
service = true
# org_key_file = "/Library/Application Support/seshi/org-key"
TOML

# 1. The binary, checked against the release's SHA256SUMS.
set --
[ -n "$SESHI_VERSION" ] && set -- --version "$SESHI_VERSION"
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh |
  sh -s -- --dir "$BIN_DIR" --no-modify-path "$@"

# 2. The managed config, the org key and the login entry for every user.
if [ -n "$ORG_KEY" ]; then
  umask 077
  printf '%s\n' "$ORG_KEY" > "$WORK/org-key"
  "$BIN_DIR/seshi" managed install --config "$WORK/managed.toml" --org-key "$WORK/org-key"
else
  "$BIN_DIR/seshi" managed install --config "$WORK/managed.toml"
fi
