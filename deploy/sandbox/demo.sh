#!/bin/sh
# The Docker Sandboxes demo (DEMO.md) in one terminal, the same way every time, from any directory.
#
#   demo.sh           the whole demo: starts from scratch, then runs each scene and waits for Enter
#   demo.sh reset     remove the demo's sandbox, server and sessions, and the stored token
#   demo.sh watch     a live list of the sessions on the server, for a second terminal (optional)
#
# DEMO_AUTO=1 runs it without waiting for Enter, to rehearse. The demo runs its own Compose
# project ($DEMO_PROJECT, default seshi-demo) on its own port ($DEMO_PORT, default 17200) with
# its own config in $DEMO_STATE (default ~/.seshi-demo) and a unique per-run sandbox name
# (`seshi-claude-demo-<run_id>`), so it never touches your real seshi server, its volumes,
# deploy/docker/.env, your `seshi-claude` sandbox, or your seshi login. Before deleting any
# sandbox or the `seshi` secret in `sbx`, demo.sh verifies a recorded ownership proof (a per-run
# nonce inside the sandbox, and a creation/identity marker for the secret); anything it cannot
# prove this demo created requires confirmation (or DEMO_FORCE=1 in automation).
set -eu

KIT_DIR=$(cd "$(dirname "$0")" && pwd)
DOCKER_DIR=$(cd "$KIT_DIR/../docker" && pwd)
ENV_FILE="$KIT_DIR/examples/claude.sbxenv.yaml"
BOX_PREFIX=seshi-claude-demo
BOX=""
OWNER=demo+sbx@example.com
DEMO_PROJECT=${DEMO_PROJECT:-seshi-demo}
DEMO_PORT=${DEMO_PORT:-17200}
SERVER="http://127.0.0.1:$DEMO_PORT"
SANDBOX_SERVER="http://host.docker.internal:$DEMO_PORT"
SANDBOX_HOST="localhost:$DEMO_PORT"
NEXT_PORT=$((DEMO_PORT + 1))
STATE=${DEMO_STATE:-$HOME/.seshi-demo}
DEMO_DOCKER_DIR="$STATE/docker"

for tool in docker sbx seshi jq openssl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "demo.sh: $tool is not on PATH" >&2
    exit 1
  }
done

# The host's seshi, with the demo's own config and no keychain (an SSH session cannot open it).
s() {
  XDG_CONFIG_HOME="$STATE/config" XDG_STATE_HOME="$STATE/state" SESHI_KEYCHAIN=false seshi "$@"
}
compose() {
  if [ -f "$DEMO_DOCKER_DIR/compose.yaml" ]; then
    KIT_HOST_PORT="$DEMO_PORT" docker compose -p "$DEMO_PROJECT" \
      -f "$DEMO_DOCKER_DIR/compose.yaml" --project-directory "$DEMO_DOCKER_DIR" "$@"
  else
    KIT_HOST_PORT="$DEMO_PORT" docker compose -p "$DEMO_PROJECT" \
      -f "$DOCKER_DIR/compose.yaml" --project-directory "$DOCKER_DIR" "$@"
  fi
}
# Anything the sandbox prints is the agent's to control: keep tab, newline and printable ASCII
# only, so nothing in it can drive the presenter's terminal.
clean() { LC_ALL=C tr -cd '\11\12\40-\176'; }
in_box() { sbx exec "$BOX" -- "$@" 2>/dev/null; }
scene() { printf '\n\033[1;36m━━ %s\033[0m\n' "$*"; }
caption() { printf '\033[2m%s\033[0m\n\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
fail() {
  printf '  \033[31m✗\033[0m %s\n' "$*" >&2
  exit 1
}
pause() {
  [ "${DEMO_AUTO:-}" = 1 ] && return 0
  printf '\n\033[2m[Enter] %s\033[0m' "$1"
  read -r _ </dev/tty || true
}
confirm_destroy() {
  what=$1
  [ "${DEMO_FORCE:-}" = 1 ] && return 0
  if [ "${DEMO_AUTO:-}" = 1 ] || [ ! -r /dev/tty ]; then
    fail "$what already exists and could not be verified as created by demo.sh; remove it yourself or re-run with DEMO_FORCE=1"
  fi
  printf '  %s already exists and could not be verified as created by demo.sh. Overwrite/remove it? [y/N] ' "$what" >&2
  read -r ans </dev/tty || ans=""
  case "$ans" in
    y | Y | yes | YES) return 0 ;;
    *) fail "aborted to keep existing $what" ;;
  esac
}
fake_token() { cat "$STATE/fake-token" 2>/dev/null || true; }
# What reaches the screen never shows the fake token: not whole, and not the 8 characters
# deploy.sh prints. [redacted:...] markers are shown in yellow. Line by line, so a stream stays live.
show() {
  awk -v full="$(fake_token)" -v esc="$(printf '\033')" '{
    if (full != "") { gsub(full, "ghp_********"); gsub(substr(full, 1, 8), "ghp_****") }
    gsub(/\[redacted:[a-z-]+\]/, esc "[33m&" esc "[0m")
    print
    fflush()
  }'
}
# The newest session's ID. A sandbox chose it, so anything but a plain ID is dropped.
latest() {
  s sessions ls --owner "$OWNER" --json 2>/dev/null |
    jq -r '.sessions[0].session_id // empty | select(test("\\A[A-Za-z0-9._-]+\\z"))'
}
box_exists() {
  target=${1:-}
  [ -n "$target" ] || return 1
  sbx ls 2>/dev/null | awk 'NR > 1 {print $1}' | grep -qx "$target"
}
# Prove that `target` is the exact sandbox this demo created by matching the per-run nonce stored
# inside it against `$STATE/box-nonce`. A replacement sandbox under the same name lacks this nonce.
box_owned_by_demo() {
  target=$1
  case "$target" in
    "${BOX_PREFIX}-"*) ;;
    *) return 1 ;;
  esac
  [ -r "$STATE/box-nonce" ] || return 1
  expected=$(cat "$STATE/box-nonce" 2>/dev/null || true)
  [ -n "$expected" ] || return 1
  actual=$(sbx exec "$target" -- cat /home/agent/.seshi-demo-id 2>/dev/null || true)
  [ "$actual" = "$expected" ]
}
secret_exists() { sbx secret ls 2>/dev/null | grep -Eq '(^|[[:space:]])seshi([[:space:]]|$)'; }
# Extract a verifiable creation/identity marker for the `seshi` secret when `sbx secret ls`
# exposes one (JSON id/timestamp/hash, or a table row carrying digits/timestamp after the name).
# Returns non-zero if `sbx` reports only a bare name, which cannot distinguish a replacement.
secret_marker() {
  if json_out=$(sbx secret ls --json 2>/dev/null) && [ -n "$json_out" ]; then
    marker=$(printf '%s' "$json_out" | jq -cer '
      (if type == "array" then . else (.secrets // .items // []) end)
      | map(select((.service // .name // "") == "seshi"))
      | .[0] // empty
      | {
          id: (.id // .uuid // .fingerprint // .digest // .hash // null),
          created: (.createdAt // .created_at // .created // null),
          updated: (.updatedAt // .updated_at // .updated // null)
        }
      | select(.id != null or .created != null or .updated != null)
    ' 2>/dev/null || true)
    if [ -n "$marker" ]; then
      printf 'json:%s' "$marker"
      return 0
    fi
  fi
  line=$(sbx secret ls 2>/dev/null | awk '$1 == "seshi" { print; exit }')
  rest=$(printf '%s' "$line" | awk '{ $1 = ""; sub(/^[[:space:]]+/, ""); print }')
  case "$rest" in
    *[0-9]*)
      printf 'line:%s' "$line"
      return 0
      ;;
  esac
  return 1
}
secret_owned_by_demo() {
  [ -r "$STATE/secret-marker" ] || return 1
  expected=$(cat "$STATE/secret-marker" 2>/dev/null || true)
  [ -n "$expected" ] || return 1
  actual=$(secret_marker 2>/dev/null || true)
  [ -n "$actual" ] && [ "$actual" = "$expected" ]
}
# Waits up to $2 seconds for the command after it to succeed, printing a dot every 2 seconds.
wait_for() {
  what=$1 limit=$2
  shift 2
  printf '  waiting for %s ' "$what"
  waited=0
  until "$@" >/dev/null 2>&1; do
    waited=$((waited + 2))
    [ "$waited" -le "$limit" ] || { echo; return 1; }
    printf '.'
    sleep 2
  done
  echo
}

reset() {
  if [ -r "$STATE/box-name" ]; then
    old_box=$(cat "$STATE/box-name" 2>/dev/null || true)
    if [ -n "$old_box" ] && box_exists "$old_box"; then
      if ! box_owned_by_demo "$old_box"; then
        confirm_destroy "sandbox '$old_box'"
      fi
      sbx rm --force "$old_box" >/dev/null 2>&1 && ok "removed sandbox $old_box"
    fi
  fi
  running=$(compose ps -aq 2>/dev/null || true)
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  [ -z "$running" ] || ok "removed the demo seshi server ($DEMO_PROJECT) and its sessions"
  if secret_exists; then
    if ! secret_owned_by_demo; then
      confirm_destroy "sbx secret 'seshi'"
    fi
    sbx secret rm seshi --force >/dev/null 2>&1 || sbx secret rm seshi >/dev/null
    ok "removed the seshi token stored in sbx"
  fi
  rm -rf "$STATE"
}

# One line per session on the server: when, which, how big, the model, what was redacted, and
# how often the fake token appears in the server's copy.
render() {
  list=$(s sessions ls --owner "$OWNER" --json 2>/dev/null) || {
    echo "the server is not answering: run $0"
    return
  }
  if [ "$(echo "$list" | jq '.sessions | length')" = 0 ]; then
    echo "No sessions yet. They arrive a second or two after Claude finishes a turn."
    return
  fi
  fake=$(fake_token)
  # Fields come from what a sandbox uploaded: strip control characters before they reach the
  # terminal, so an agent cannot plant escape sequences in the presenter's screen.
  echo "$list" | jq -r '.sessions[:5][] | [.session_id, (.normalized.records|tostring), ((.models // [])[0] // "-"), .active_at] | map(gsub("[[:cntrl:]]"; "")) | @tsv' |
    while IFS="$(printf '\t')" read -r id records model at; do
      export_text=$(s sessions export claude-code "$id" --owner "$OWNER" 2>/dev/null || true)
      redacted=$(printf '%s' "$export_text" | grep -o '\[redacted:[a-z-]*\]' | wc -l | tr -d ' ')
      line="$(echo "$at" | cut -c12-19)  claude-code/$(echo "$id" | cut -c1-8)  $records records  $model  · $redacted redacted"
      if [ -n "$fake" ]; then
        line="$line · fake token on the server: $(printf '%s' "$export_text" | grep -c "$fake" || true)"
      fi
      echo "$line"
    done
}

watch_sessions() {
  while :; do
    frame=$(render 2>&1)
    clear
    printf 'seshi server %s · sessions uploaded by %s · %s\n\n%s\n' "$SERVER" "$OWNER" "$(date +%T)" "$frame"
    sleep 2
  done
}

# Claude's stream-json events as a transcript: what it says, each tool it runs, and the first
# lines of what each tool returned.
RENDER_CLAUDE='
def clean: split("\n") | map(gsub("[[:cntrl:]]"; "")) | join("\n");
def indent: split("\n") | .[:6] | map("      " + .) | join("\n");
if .type == "assistant" then
  .message.content[]? |
  if .type == "text" then "\n" + (.text | clean)
  elif .type == "tool_use" then
    "  > \(.name | tostring | clean) \((.input.file_path // .input.command // "") | tostring | split("\n")[0] | clean)"
  else empty end
elif .type == "user" then
  .message.content[]? | select(.type? == "tool_result") |
  (.content | if type == "array" then map(.text? // "") | join("\n") else tostring end) | clean | indent
elif .type == "result" and .is_error then "Claude failed: \(.result | tostring | clean)"
else empty end'

# A session as the server stores it (seshi/trace/1), as a transcript: who spoke, each tool call
# and its result, the first lines of each. $n is a jq variable.
# shellcheck disable=SC2016
RENDER_SESSION='
def lines($n): tostring | split("\n") | map(gsub("[[:cntrl:]]"; "")) | map(select(length > 0)) |
  (.[:$n] + (if length > $n then ["…"] else [] end)) | map("    │ " + .) | .[];
def call: if type == "string" then (try fromjson catch .) else . end |
  if type == "object" then (.command // .file_path // .content // tojson) else . end;
.records[] |
if .role == "meta" then "  model \(.model // "-" | tostring | gsub("[[:cntrl:]]"; "")), working in \(.cwd // "-" | tostring | gsub("[[:cntrl:]]"; ""))\n"
elif .role == "user" then "  you asked", (.content | lines(8)), ""
elif .role == "assistant" then
  (if .content then "  Claude said", (.content | lines(8)), "" else empty end),
  (.tool_calls[]? | "  Claude ran \(.name | tostring | gsub("[[:cntrl:]]"; ""))", (.args | call | lines(10)), "")
elif .role == "tool" then
  "  the tool returned" + (if .withheld then " (withheld whole: \(.withheld | tostring | gsub("[[:cntrl:]]"; "")))" else "" end),
  (.content | lines(4)), ""
else empty end'

run() {
  scene "0. Starting from scratch"
  caption "Last demo run's sandbox, server ($DEMO_PROJECT on port $DEMO_PORT), sessions and token go; a fresh server and token take their place."
  reset
  mkdir -p "$DEMO_DOCKER_DIR" && chmod 700 "$STATE"
  RUN_ID=$(openssl rand -hex 4)
  BOX="${BOX_PREFIX}-${RUN_ID}"
  BOX_NONCE=$(openssl rand -hex 16)
  DEMO_ENV_FILE="$STATE/claude.sbxenv.yaml"
  awk -v box="$BOX" -v kit="$KIT_DIR/seshi-sandbox-kit" '
    /^name:[[:space:]]/ { print "name: " box; next }
    /source:[[:space:]]*\.\.\/seshi-sandbox-kit/ {
      sub(/\.\.\/seshi-sandbox-kit/, kit)
    }
    { print }
  ' "$ENV_FILE" >"$DEMO_ENV_FILE"
  cp "$DOCKER_DIR/compose.yaml" "$DEMO_DOCKER_DIR/compose.yaml"
  cp "$DOCKER_DIR/.env.example" "$DEMO_DOCKER_DIR/.env" && chmod 600 "$DEMO_DOCKER_DIR/.env"
  compose up -d --wait >"$STATE/compose.log" 2>&1 || { cat "$STATE/compose.log"; fail "the seshi server did not start"; }
  compose exec -T seshi seshi admin init --json | jq -r .admin.token |
    s login --server "$SERVER" --token - >/dev/null
  ok "demo seshi server ($DEMO_PROJECT) running on $SERVER"
  s tokens create device --owner "$OWNER" --expires 1d --json | jq -r .token |
    sbx secret set seshi >/dev/null 2>&1
  if marker=$(secret_marker 2>/dev/null) && [ -n "$marker" ]; then
    printf '%s\n' "$marker" >"$STATE/secret-marker"
  else
    rm -f "$STATE/secret-marker"
  fi
  ok "short-lived device token for $OWNER stored in sbx as the secret 'seshi'"
  pause "show the environment file"

  scene "1. The definition"
  caption "One file: an agent, the seshi kit, and where the server is."
  grep -v '^ *#' "$ENV_FILE" | sed '/^$/d; s/^/  /'
  pause "ask Docker what this sandbox will get"
  echo
  sbx env plan "$DEMO_ENV_FILE" \
    --env-arg "server=$SANDBOX_SERVER" --env-arg "host=$SANDBOX_HOST" 2>&1 |
    sed "s#$KIT_DIR/##g" | sed '/^$/d'
  echo
  caption "Before the sandbox exists: the kit, a credential the proxy adds only for the seshi server, and a flush before removal."
  pause "create the sandbox"

  scene "2. Create the sandbox"
  caption "Creating it installs seshi's capture hooks in Claude Code. Booting it signs seshi in, in the background."
  sbx env run --detach "$DEMO_ENV_FILE" \
    --env-arg "server=$SANDBOX_SERVER" --env-arg "host=$SANDBOX_HOST" >"$STATE/create.log" 2>&1 ||
    { clean <"$STATE/create.log"; fail "sbx could not create the sandbox"; }
  printf '%s\n' "$BOX" >"$STATE/box-name"
  printf '%s\n' "$BOX_NONCE" >"$STATE/box-nonce"
  # shellcheck disable=SC2016 # expanded inside the sandbox
  in_box sh -c 'umask 077 && printf "%s\n" "$1" >"$HOME/.seshi-demo-id"' sh "$BOX_NONCE" ||
    fail "could not record demo ownership marker inside sandbox $BOX"
  ok "created sandbox $BOX from docker.io/sbx/claude and the seshi kit"
  ok "seshi's capture hooks added to Claude Code"
  wait_for "seshi to sign in inside the sandbox" 120 in_box seshi-sandbox status ||
    fail "seshi did not sign in: sbx exec $BOX -- seshi-sandbox status"
  in_box seshi-sandbox status | clean | sed 's/^/  /'
  in_box seshi capture status | clean | sed -n '1,4p' | sed 's/^/  /'
  pause "give Claude a secret"

  scene "3. Claude handles a secret"
  fake="ghp_$(openssl rand -hex 18)"
  printf '%s' "$fake" >"$STATE/fake-token"
  prompt="Create a file named .env in the current folder containing exactly one line:
GITHUB_TOKEN=$fake
Then write deploy.sh that loads .env, stops if the token is empty, and prints \"deploying as\"
followed by the first 8 characters of the token, and a README.md with setup steps for a new
teammate. Run deploy.sh. Finish with a short review, about 200 words, of how safely this setup
handles the token."
  caption "Claude Code runs in the sandbox with this prompt and a GitHub token made up for this run (hidden on screen):"
  printf '%s\n' "$prompt" | sed 's/^/  │ /' | show
  echo
  # POSIX sh has no pipefail: record the `sbx exec` exit status explicitly so a failure stops
  # here instead of turning into a 60 s wait in Scene 4.
  rm -f "$STATE/claude.rc" "$STATE/claude.err"
  {
    rc=0
    sbx exec "$BOX" -- claude -p "$prompt" --dangerously-skip-permissions \
      --output-format stream-json --verbose 2>"$STATE/claude.err" || rc=$?
    printf '%s\n' "$rc" >"$STATE/claude.rc"
  } | jq --unbuffered -r "$RENDER_CLAUDE" | show
  claude_rc=$(cat "$STATE/claude.rc" 2>/dev/null || echo 1)
  if [ "$claude_rc" != 0 ]; then
    [ ! -s "$STATE/claude.err" ] || clean <"$STATE/claude.err" | show >&2
    fail "claude exited $claude_rc inside sandbox $BOX"
  fi
  echo
  caption "The token is in a file in the sandbox and in Claude's session transcript."
  pause "look at the seshi server"

  scene "4. The session arrives on the server"
  caption "The turn's Stop hook queued the session. seshi redacted it inside the sandbox, then uploaded it."
  # seshi keeps back a session under 2,000 characters once redacted; the prompt's review keeps
  # this one over that however Claude splits its tool calls.
  wait_for "the session to reach the server" 60 latest_present ||
    fail "no session on the server: sbx exec $BOX -- seshi capture status"
  render | sed 's/^/  /'
  pause "open the session seshi captured"

  id=$(latest)
  export_text=$(s sessions export claude-code "$id" --owner "$OWNER")
  scene "5. The session seshi captured"
  caption "claude-code/$id, read back from the seshi server, as the team sees it:"
  printf '%s' "$export_text" | jq -r "$RENDER_SESSION" | show
  caption "Every [redacted:...] was replaced inside the sandbox, before the upload."
  pause "compare it with the sandbox"

  scene "6. The secret stayed in the sandbox"
  caption "In the sandbox, the file Claude wrote (the token is hidden on screen; the file holds all of it):"
  # shellcheck disable=SC2016 # expanded in the sandbox, not here
  in_box sh -c 'grep -rIl --exclude-dir=.claude --exclude-dir=.local "$1" /home/agent | while read -r f; do echo "$f:"; grep -h "$1" "$f"; done' sh "$fake" |
    clean | sed 's/^/  /' | show || true
  echo
  caption "On the seshi server, the same session:"
  found=$(printf '%s' "$export_text" | grep -o '\[redacted:[a-z-]*\]' | sort | uniq -c | sort -rn || true)
  printf '%s\n' "${found:-(nothing redacted in this session)}" | clean | sed 's/^ */  /' | show
  echo "  the token appears on the server $(printf '%s' "$export_text" | grep -c "$fake" || true) times"
  echo
  caption "credential is the token itself. sensitive-file is each tool call that read or wrote .env, withheld whole."
  pause "show the token the sandbox holds"

  scene "7. The sandbox never sees the upload token"
  # shellcheck disable=SC2016 # expanded in the sandbox, not here
  in_box sh -c 'echo "SESHI_TOKEN=$(printenv SESHI_TOKEN | cut -c1-20)..."' | clean | sed 's/^/  /'
  echo
  caption "A placeholder. The proxy on the host adds the real token, and only to requests to $SANDBOX_HOST."
  pause "try to reach other hosts from the sandbox"

  scene "8. The sandbox's network is closed by default"
  for url in https://example.com "http://host.docker.internal:$NEXT_PORT" "$SANDBOX_SERVER/healthz"; do
    code=$(in_box curl -s -m 5 -o /dev/null -w '%{http_code}' "$url" | clean || true)
    echo "  ${code:-???}  $url"
  done
  echo
  caption "A site and the next port on the same host are refused. The seshi server answers because the kit's network rule names it."
  pause "remove the sandbox"

  scene "9. Remove the sandbox, keep the sessions"
  caption "Removing a sandbox deletes its disk, so seshi first sends anything still queued, and fails if it can't."
  if sbx exec "$BOX" -- seshi-sandbox flush >"$STATE/flush.out" 2>&1; then
    clean <"$STATE/flush.out" | sed 's/^/  /'
  else
    clean <"$STATE/flush.out" | sed 's/^/  /'
    fail "flush failed; kept sandbox $BOX so no sessions are lost"
  fi
  sbx rm --force "$BOX" >/dev/null 2>&1
  rm -f "$STATE/box-name" "$STATE/box-nonce"
  ok "removed sandbox $BOX"
  echo
  caption "On the server:"
  s sessions ls --owner "$OWNER" | clean | sed 's/^/  /'

  printf '\n\033[1mDone.\033[0m Run it again: %s    Clear everything: %s reset\n' "$0" "$0"
}
latest_present() { [ -n "$(latest)" ]; }

case "${1:-run}" in
  run) run ;;
  reset) reset ;;
  watch) watch_sessions ;;
  *)
    sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
