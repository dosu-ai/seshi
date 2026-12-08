#!/bin/sh
# seshi's Claude Code plugin runs this on SessionStart, beside `seshi hook claude-code SessionStart`.
# It is pluginScript() in integrations/claude-code/src/cloud.ts: change it there.
# Outside a Claude Code cloud session it does nothing.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
# In one, it sets seshi up for the server the org names in its managed settings (env), so that
# the plugin's hooks capture the session as on a laptop. The token is not in the settings: it is
# the cloud environment's network secret for the server's host, which its proxy adds.
server="$CLOUD_SESHI_SERVER"
[ -n "$server" ] || exit 0
version="${CLOUD_SESHI_VERSION:-0.59.0}"
log="${XDG_STATE_HOME:-$HOME/.local/state}/seshi/cloud-setup.log"
say() {
  echo "seshi: $*" >&2
  mkdir -p "${log%/*}" && echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >>"$log"
}
printf '%s\n' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?' ||
  { say "CLOUD_SESHI_VERSION '$version' is not a seshi release (X.Y.Z)"; exit 0; }
payload=$(cat)
# The plugin's own SessionStart hook runs beside this one: when it found a seshi, it has started
# the session, so this starts it only on a VM that had none.
had=$(command -v seshi)
if [ "$(seshi --version 2>/dev/null)" != "seshi $version" ]; then
  if npm install -g "@dosu/seshi@$version" >/dev/null 2>&1; then
    [ "$(seshi --version 2>/dev/null)" = "seshi $version" ] ||
      { say "installed @dosu/seshi@$version, but $(command -v seshi || echo "no seshi") is not that release"; exit 0; }
  else
    command -v seshi >/dev/null 2>&1 || { say "could not install @dosu/seshi@$version"; exit 0; }
    say "could not install @dosu/seshi@$version; using $(seshi --version 2>/dev/null) already on PATH"
  fi
fi
seshi login --server "$server" --proxy-auth >/dev/null || {
  say "could not sign in to $server; is its host an allowed domain with a network secret?"
  exit 0
}
say "signed in to $server with $(seshi --version)"
[ -n "$had" ] || printf '%s' "$payload" | seshi hook claude-code SessionStart
exit 0
