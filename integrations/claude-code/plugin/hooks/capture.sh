#!/bin/sh
# seshi's Claude Code plugin runs this on each of Claude Code's events. It is pluginScript() in
# integrations/claude-code/src/cloud.ts: change it there.
event="$1"
# Outside a cloud session, the plugin's hook as it always was.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exec seshi hook claude-code "$event"
# A repository with seshi's own cloud hooks (seshi capture install claude-code --cloud) captures
# through them: both would upload each session twice.
[ -f "$CLAUDE_PROJECT_DIR/.claude/seshi-cloud.sh" ] && exit 0
# The server and the seshi release come from the org's managed settings (env). The token does
# not: it is the cloud environment's network secret for the server's host.
server="$SESHI_SERVER"
[ -n "$server" ] || exit 0
version="${DOSU_SESHI_VERSION:-latest}"
# The folder cloudScript() names for this server: its host, and a hash of the whole URL.
host=${server#*://}
host=${host%%[/?#]*}
host=$(printf '%s' "${host%:[0-9]*}" | tr -c 'A-Za-z0-9.-' _)
key=$(printf '%s' "$server" | { sha256sum || shasum -a 256; } 2>/dev/null | cut -c1-16)
[ ${#key} -eq 16 ] || { echo "seshi: found neither sha256sum nor shasum" >&2; exit 0; }
# Every seshi command here uploads to this server, with a CLI config, capture state, spool and
# uploader of its own, kept apart from those of any other server: nothing another seshi on the
# VM set up reads or sends these sessions.
SESHI_SERVER="$server"
XDG_CONFIG_HOME="$HOME/.config/seshi-cloud-$host-$key"
XDG_STATE_HOME="$HOME/.local/state/seshi-cloud-$host-$key"
export SESHI_SERVER XDG_CONFIG_HOME XDG_STATE_HOME
# Set once a sign-in to this server succeeded on this VM; no event is captured before then. A
# later SessionStart (resume, clear, compact) whose sign-in fails keeps it, so one failed retry
# does not stop the rest of the session.
ready="$XDG_STATE_HOME/signed-in"
if [ "$event" = SessionStart ]; then
  payload=$(cat)
  if ! command -v seshi >/dev/null 2>&1; then
    npm install -g "@dosu/seshi@$version" >/dev/null 2>&1 ||
      { echo "seshi: could not install @dosu/seshi@$version" >&2; exit 0; }
    command -v seshi >/dev/null 2>&1 ||
      { echo "seshi: installed @dosu/seshi@$version, but seshi is not on PATH" >&2; exit 0; }
  fi
  seshi login --server "$server" --proxy-auth >/dev/null || {
    echo "seshi: could not sign in to $server; is its host an allowed domain with a network secret?" >&2
    [ -f "$ready" ] || exit 0
  }
  mkdir -p "$XDG_STATE_HOME" && : >"$ready"
  printf '%s' "$payload" | seshi hook claude-code SessionStart
  exit 0
fi
[ -f "$ready" ] || exit 0
command -v seshi >/dev/null 2>&1 || exit 0
seshi hook claude-code "$event"
exit 0
