#!/bin/sh
# Install seshi on a Linux machine and set it up for every user (docs/fleet.md).
# For Ansible, Puppet, Chef, Salt or Fleet: runs as root, and is safe to run again.
# The login entry is a systemd user timer enabled for every user (systemctl --global).
set -eu

SESHI_VERSION="${SESHI_VERSION:-}"   # e.g. 0.43.0; the latest release when empty
ORG_KEY="${ORG_KEY:-}"               # only with [managed] org_key_file below
BIN_DIR="/opt/seshi/bin"   # only root may write it, or any user could replace what every user runs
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
# org_key_file = "/etc/seshi/org-key"
TOML

# 1. The binary (glibc), checked against the release's SHA256SUMS.
set --
[ -n "$SESHI_VERSION" ] && set -- --version "$SESHI_VERSION"
install -d -m 0755 -o root "$BIN_DIR"
# Downloaded first, so a failed download stops here rather than run nothing and go on.
curl -fsSL -o "$WORK/install.sh" https://github.com/dosu-ai/seshi/releases/latest/download/install.sh
sh "$WORK/install.sh" --dir "$BIN_DIR" --no-modify-path "$@"
# On PATH for people's terminals; hooks and the login entry name $BIN_DIR/seshi itself.
mkdir -p /usr/local/bin
ln -sf "$BIN_DIR/seshi" /usr/local/bin/seshi

# 2. The managed config, the org key and the login entry for every user.
if [ -n "$ORG_KEY" ]; then
  (umask 077 && printf '%s\n' "$ORG_KEY" > "$WORK/org-key")
  "$BIN_DIR/seshi" managed install --config "$WORK/managed.toml" --org-key "$WORK/org-key"
else
  "$BIN_DIR/seshi" managed install --config "$WORK/managed.toml"
fi
