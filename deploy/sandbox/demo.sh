#!/bin/sh
# The Docker Sandboxes demo (DEMO.md) in one terminal, the same way every time, from any directory.
#
#   demo.sh           the whole demo: clears the last run, then runs each scene and waits for Enter
#   demo.sh reset     remove what the last run made, as its run record lists it
#   demo.sh watch     a live list of the sessions on the server, for a second terminal (optional)
#
# DEMO_AUTO=1 runs it without waiting for Enter, to rehearse. DEMO_PORT (default 17200) is the
# port its server listens on, DEMO_PROJECT (default seshi-demo) the prefix of its Compose
# project, and DEMO_STATE (default ~/.seshi-demo) the folder it keeps its run record in.
#
# What the demo owns, it names after the run (a random run id) and writes down in
# $DEMO_STATE/run.env as it makes it: the Compose project `<DEMO_PROJECT>-<run id>`, whose
# containers, volumes and network carry the label `dev.seshi.demo.run=<run id>`, the sandbox
# `seshi-claude-demo-<run id>` and the id sbx gave it, the `seshi` binding domain
# `localhost:<DEMO_PORT>` (only when no binding listed it before), the template tags sbx adds
# while it builds the sandbox from the kit (`sandbox-kit-assembled:*` and `sbx-kit-src:*`, each
# with its image id: the ones `sbx template ls` lists after `sbx env run` and not before), and
# a folder of its own, `$DEMO_STATE/run-<run id>`, for its server's config, its seshi login and
# its logs. `reset` removes exactly those, each only after checking it is still the one the run
# made (the same sandbox id, the run's label, the one binding line, a tag that still names the
# image it recorded), takes each off the record as it goes, and deletes the record only once
# nothing on it is left. Without a run record it does nothing at all. A template tag some other
# build added to sbx while this run's `sbx env run` ran is taken for the run's, and a run that
# stops inside `sbx env run` records none of its tags: `sbx template ls` lists what is left.
# The tags are named after the kit folder and its args, not the sandbox, so another sandbox
# built from the same folder and args shares them, and reset removes them under it; a recorded
# tag must be one the run saw added (run-<run id>/templates.added). `run` and `reset` hold
# $DEMO_STATE/.lock while they run, so two never write one record. After a failed flush in
# scene 9, a new run or a reset removes the kept sandbox, and the sessions it holds, without
# flushing again: flush it by hand first (DEMO.md). It stores no secret in `sbx`: the sandbox
# signs in with a short-lived device token for a demo-only owner.
set -eu

KIT_DIR=$(cd "$(dirname "$0")" && pwd)
DOCKER_DIR=$(cd "$KIT_DIR/../compose" && pwd)
ENV_FILE="$KIT_DIR/examples/claude.sbxenv.yaml"
BOX_PREFIX=seshi-claude-demo
# The label on everything the run's Compose project makes; its value is the run id.
LABEL=dev.seshi.demo.run
OWNER=demo+sbx@example.com
DEMO_PROJECT=${DEMO_PROJECT:-seshi-demo}
DEMO_PORT=${DEMO_PORT:-17200}
STATE=${DEMO_STATE:-$HOME/.seshi-demo}
case "$STATE" in
  /*) ;;
  *) STATE="$(pwd)/$STATE" ;;
esac
RUN_FILE="$STATE/run.env"
# Where sbx keeps its bindings: under XDG_CONFIG_HOME when that is set, as sbx itself reads it.
SBX_CREDENTIALS="${XDG_CONFIG_HOME:-$HOME/.config}/sbx/credentials.yaml"
# The state folder without symlinks (macOS's /tmp is one): Compose records the folder a project
# ran from that way, and reset compares the two.
physical_state() {
  [ -d "$STATE" ] || return 0
  STATE=$(cd "$STATE" && pwd -P)
  RUN_FILE="$STATE/run.env"
}
physical_state

case "$DEMO_PORT" in
  '' | *[!0-9]*) echo "demo.sh: DEMO_PORT must be a port number" >&2 && exit 2 ;;
esac
case "$DEMO_PROJECT" in
  '' | *[!a-z0-9_-]*) echo "demo.sh: DEMO_PROJECT may hold only a-z, 0-9, _ and -" >&2 && exit 2 ;;
esac

for tool in docker sbx seshi jq openssl curl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "demo.sh: $tool is not on PATH" >&2
    exit 1
  }
done

# One demo command at a time changes a DEMO_STATE: `run` and `reset` hold $STATE/.lock (mkdir is
# atomic) from start to finish, so two of them cannot write one run record; `watch` only reads.
# A lock whose process is gone is taken over. The state folder is made first, without symlinks,
# so every demo.sh using it agrees on where the lock is; one left empty goes when the lock does.
LOCK=""
take_lock() {
  (umask 077 && mkdir -p "$STATE") || fail "cannot make $STATE"
  physical_state
  set_names
  tries=0
  while ! mkdir "$STATE/.lock" 2>/dev/null; do
    holder=$(cat "$STATE/.lock/pid" 2>/dev/null || true)
    if [ -z "$holder" ]; then
      # Just taken, and its pid not written yet, or left by a demo.sh that died at that moment.
      tries=$((tries + 1))
      [ "$tries" -lt 5 ] || fail "$STATE/.lock is there with no process named in it; remove it if no demo.sh is running"
      sleep 1
      continue
    fi
    if kill -0 "$holder" 2>/dev/null; then
      fail "another demo.sh (pid $holder) is changing $STATE; wait for it to finish, or set DEMO_STATE to another folder"
    fi
    # Its process is gone: move its lock aside (only if it is still that one) and try again.
    [ "$(cat "$STATE/.lock/pid" 2>/dev/null || true)" = "$holder" ] &&
      mv "$STATE/.lock" "$STATE/.lock.stale.$$" 2>/dev/null &&
      rm -rf "$STATE/.lock.stale.$$"
  done
  LOCK="$STATE/.lock"
  echo "$$" >"$LOCK/pid"
  trap 'rm -rf "$LOCK"; rmdir "$STATE" 2>/dev/null || true' EXIT
  trap 'exit 130' INT TERM HUP
}

# This run's names. run() makes them; load_run() reads them back from run.env.
RUN_ID=""
RUN_DIR=""
PROJECT=""
PORT=$DEMO_PORT
BOX=""
BOX_ID=""
BINDING=""
TEMPLATES=""

set_names() {
  RUN_DIR="$STATE/run-$RUN_ID"
  SERVER="http://127.0.0.1:$PORT"
  SANDBOX_SERVER="http://host.docker.internal:$PORT"
  SANDBOX_HOST="localhost:$PORT"
  NEXT_PORT=$((PORT + 1))
  DEMO_DOCKER_DIR="$RUN_DIR/docker"
  DEMO_ENV_FILE="$RUN_DIR/claude.sbxenv.yaml"
}
set_names

# run.env: one `key=value` per line, read without sourcing it.
run_get() { awk -v p="$1=" 'index($0, p) == 1 { print substr($0, length(p) + 1); exit }' "$RUN_FILE"; }
run_set() {
  {
    grep -v "^$1=" "$RUN_FILE" 2>/dev/null || true
    printf '%s=%s\n' "$1" "$2"
  } >"$RUN_FILE.tmp" && mv "$RUN_FILE.tmp" "$RUN_FILE"
}
# Takes each key named off the record, in one write.
run_unset() {
  {
    awk -v keys=" $* " '{ k = $0; sub(/=.*/, "", k); if (index(keys, " " k " ") == 0) print }' "$RUN_FILE"
  } >"$RUN_FILE.tmp" && mv "$RUN_FILE.tmp" "$RUN_FILE"
}
# The things a run makes, as their keys in run.env. Each goes from the record on its own once it
# is gone, so a record may hold any of them, or none.
ITEMS="project sandbox sandbox_id binding templates"
items_left() {
  for key in $ITEMS; do
    [ -z "$(run_get "$key")" ] || printf '%s ' "$key"
  done
}

# Read the last run's record. run_id and port are always there; project, sandbox (with
# sandbox_id) and binding only until reset removes them. Every value must have the shape run()
# gives it, so a record that was edited, or written by something else, makes reset stop rather
# than act on it.
load_run() {
  [ -r "$RUN_FILE" ] || return 1
  RUN_ID=$(run_get run_id)
  PROJECT=$(run_get project)
  PORT=$(run_get port)
  BOX=$(run_get sandbox)
  BOX_ID=$(run_get sandbox_id)
  BINDING=$(run_get binding)
  TEMPLATES=$(run_get templates)
  printf '%s' "$RUN_ID" | grep -Eqx '[0-9a-f]{8}' || bad_record "run_id=$RUN_ID"
  printf '%s' "$PORT" | grep -Eqx '[0-9]{1,5}' || bad_record "port=$PORT"
  case "$PROJECT" in
    "") ;;
    *[!a-z0-9_-]*) bad_record "project=$PROJECT" ;;
    *"-$RUN_ID") ;;
    *) bad_record "project=$PROJECT" ;;
  esac
  [ -z "$BOX" ] || [ "$BOX" = "$BOX_PREFIX-$RUN_ID" ] || bad_record "sandbox=$BOX"
  # demo.sh writes the sandbox's name before its id, and takes both off together.
  [ -z "$BOX_ID" ] || [ -n "$BOX" ] || bad_record "sandbox_id=$BOX_ID without sandbox="
  [ -z "$BINDING" ] || [ "$BINDING" = "localhost:$PORT" ] || bad_record "binding=$BINDING"
  for t in $TEMPLATES; do
    printf '%s' "$t" |
      grep -Eqx 'docker\.io/library/(sandbox-kit-assembled|sbx-kit-src):[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' ||
      bad_record "templates=$TEMPLATES"
  done
  set_names
}
bad_record() {
  fail "$RUN_FILE has $1, which demo.sh did not write; it removes nothing. Look at what is there, and remove it and the file yourself"
}

# The host's seshi, pinned to this run's server, with its own config and no keychain (an SSH
# session cannot open it).
s() {
  (
    unset SESHI_CONFIG SESHI_MANAGED_CONFIG
    XDG_CONFIG_HOME="$RUN_DIR/config" XDG_STATE_HOME="$RUN_DIR/state" \
      SESHI_KEYCHAIN=false SESHI_SERVER="$SERVER" seshi "$@"
  )
}
# This run's server, and nothing else: its own project name, its own copy of the compose file,
# and the override that labels what it makes with the run id.
compose() {
  KIT_HOST_PORT="$PORT" docker compose -p "$PROJECT" \
    -f "$DEMO_DOCKER_DIR/compose.yaml" -f "$DEMO_DOCKER_DIR/compose.demo.yaml" \
    --project-directory "$DEMO_DOCKER_DIR" "$@"
}
# compose.demo.yaml: the label $LABEL=<run id> on each service, each volume and the default
# network of the compose file, so reset can tell the run's own from anything else in a project
# of the same name.
write_labels() {
  base() {
    KIT_HOST_PORT="$PORT" docker compose -p "$PROJECT" -f "$DEMO_DOCKER_DIR/compose.yaml" \
      --project-directory "$DEMO_DOCKER_DIR" config "$@"
  }
  services=$(base --services) && volumes=$(base --volumes) || return 1
  [ -n "$services" ] || return 1
  {
    echo "services:"
    for name in $services; do
      printf '  %s:\n    labels:\n      %s: "%s"\n' "$name" "$LABEL" "$RUN_ID"
    done
    if [ -n "$volumes" ]; then
      echo "volumes:"
      for name in $volumes; do
        printf '  %s:\n    labels:\n      %s: "%s"\n' "$name" "$LABEL" "$RUN_ID"
      done
    fi
    printf 'networks:\n  default:\n    labels:\n      %s: "%s"\n' "$LABEL" "$RUN_ID"
  } >"$DEMO_DOCKER_DIR/compose.demo.yaml"
}
# Anything the sandbox prints is the agent's to control: keep tab, newline and printable ASCII
# only, so nothing in it can drive the presenter's terminal.
clean() { LC_ALL=C tr -cd '\11\12\40-\176'; }
in_box() { sbx exec "$BOX" -- "$@" 2>/dev/null; }
scene() { printf '\n\033[1;36m━━ %s\033[0m\n' "$*"; }
caption() { printf '\033[2m%s\033[0m\n\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
note() { printf '  ! %s\n' "$*" >&2; }
fail() {
  printf '  \033[31m✗\033[0m %s\n' "$*" >&2
  exit 1
}
pause() {
  [ "${DEMO_AUTO:-}" = 1 ] && return 0
  printf '\n\033[2m[Enter] %s\033[0m' "$1"
  read -r _ </dev/tty || true
}
fake_token() { cat "$RUN_DIR/fake-token" 2>/dev/null || true; }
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
# The id sbx gave the sandbox named $1, from `sbx ls --json`, which lists stopped sandboxes too
# and starts none; nothing when there is no such sandbox. Fails when sbx cannot list its
# sandboxes or prints something other than a JSON list, so a failed look is never taken for
# "no such sandbox".
box_id_of() {
  list=$(sbx ls --json 2>/dev/null) || return 1
  printf '%s' "$list" | jq -er --arg n "$1" \
    'if type == "array" then ([.[] | select(.name == $n) | .id // empty] | first // "") else error("not a list") end'
}
# The template tags sbx keeps for the kits it builds, one `<repository>:<tag>@<image id>` per
# line, from `sbx template ls --json`. Fails when sbx cannot list its templates or prints
# something other than a JSON list.
kit_templates() {
  list=$(sbx template ls --json 2>/dev/null) || return 1
  printf '%s' "$list" | jq -r '
    if type == "array" then
      .[] | select((.repository // "") | test("^docker\\.io/library/(sandbox-kit-assembled|sbx-kit-src)$"))
        | select((.tag // "") | test("^[A-Za-z0-9._-]+$")) | select((.id // "") | test("^sha256:[0-9a-f]{64}$"))
        | "\(.repository):\(.tag)@\(.id)"
    else error("not a list") end'
}
# Runs the command after $1 for at most $1 seconds: past that it is stopped (TERM), and fails.
# Its output goes nowhere.
# A command run as a function stops, but what it started may finish on its own; give it a
# program to stop (sbx exec) where that matters. The shell's own note about the stopped job goes
# nowhere either.
within() {
  (
    secs=$1
    shift
    "$@" >/dev/null 2>&1 &
    job=$!
    (
      nap=""
      trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; exit 0' TERM
      sleep "$secs" &
      nap=$!
      wait "$nap"
      kill -TERM "$job" 2>/dev/null
    ) &
    dog=$!
    rc=0
    wait "$job" || rc=$?
    kill -TERM "$dog" 2>/dev/null || true
    wait "$dog" 2>/dev/null || true
    exit "$rc"
  ) 2>/dev/null
}
# Waits up to $2 seconds, by the clock, for the command after it to succeed, printing a dot every
# 2 seconds. Each try gets only the time that is left, so a slow probe cannot stretch the wait.
wait_for() {
  what=$1
  deadline=$(($(date +%s) + $2))
  shift 2
  printf '  waiting for %s ' "$what"
  while :; do
    left=$((deadline - $(date +%s)))
    [ "$left" -gt 0 ] || { echo; return 1; }
    if within "$left" "$@"; then break; fi
    [ $((deadline - $(date +%s))) -gt 2 ] || { echo; return 1; }
    printf '.'
    sleep 2
  done
  echo
}

# Whether sbx's credentials.yaml lists $1 under bindings.seshi.apiKey.domains (block style, as
# sbx writes it), the one binding a run adds a domain to: another service's binding listing the
# same domain does not count. 0 when it does, 1 when it does not (or there is no such file), 2
# when the file cannot be read.
binding_listed() {
  [ -e "$SBX_CREDENTIALS" ] || return 1
  [ -r "$SBX_CREDENTIALS" ] || return 2
  found=$(seshi_binding list "$1") || return 2
  [ -n "$found" ]
}
# credentials.yaml without the list item $1 under bindings.seshi.apiKey.domains, and without the
# seshi binding when that item was all it held. Every other line is printed as it was.
# `sbx env rm --prune-bindings` would remove the whole seshi binding, whoever added its domains.
without_binding() { seshi_binding remove "$1"; }
# One reading of credentials.yaml's seshi binding for both: `list` prints the line of the item $2
# under bindings.seshi.apiKey.domains, if there is one; `remove` prints the file without it.
seshi_binding() {
  awk -v mode="$1" -v want="$2" '
    function ind(s) { match(s, /^ */); return RLENGTH }
    function item(s) {
      if (s !~ /^[[:space:]]*-[[:space:]]/) return ""
      sub(/^[[:space:]]*-[[:space:]]*/, "", s); sub(/[[:space:]]+$/, "", s)
      gsub(/^["\047]|["\047]$/, "", s)
      return s
    }
    { line[NR] = $0 }
    END {
      b = 0; for (i = 1; i <= NR; i++) if (line[i] ~ /^bindings:[[:space:]]*$/) { b = i; break }
      s = 0; e = 0
      if (b) for (i = b + 1; i <= NR; i++) {
        if (line[i] ~ /^[^[:space:]]/) break
        if (line[i] ~ /^[[:space:]]+seshi:[[:space:]]*$/) { s = i; break }
      }
      if (s) { e = s; for (i = s + 1; i <= NR && (line[i] ~ /^[[:space:]]*$/ || ind(line[i]) > ind(line[s])); i++) e = i }
      hit = 0; dom = 0; others = 0
      for (i = s + 1; s && i <= e; i++) {
        if (line[i] ~ /^[[:space:]]*$/) continue
        if (line[i] ~ /^[[:space:]]+domains:[[:space:]]*$/) { dom = ind(line[i]); continue }
        if (dom && !hit && ind(line[i]) >= dom && item(line[i]) == want) { hit = i; continue }
        if (line[i] ~ /^[[:space:]]+apiKey:[[:space:]]*$/) continue
        others++
      }
      if (mode == "list") { if (hit) print line[hit]; exit }
      n = 0
      for (i = 1; i <= NR; i++) {
        if (hit && others == 0 && i >= s && i <= e) continue
        if (i == hit) continue
        kept[++n] = i
      }
      # A bindings: map left with nothing in it is written the way sbx writes one.
      empty = 1
      for (k = 1; k <= n; k++) {
        i = kept[k]
        if (i <= b) continue
        if (line[i] ~ /^[^[:space:]]/) break
        if (line[i] !~ /^[[:space:]]*$/) { empty = 0; break }
      }
      for (k = 1; k <= n; k++) {
        i = kept[k]
        if (i == b && hit && empty) print "bindings: {}"; else print line[i]
      }
    }
  ' "$SBX_CREDENTIALS"
}
# Remove the run's binding domain, and only it.
remove_binding() {
  [ -n "$BINDING" ] || return 0
  listed=0
  binding_listed "$BINDING" || listed=$?
  if [ "$listed" = 1 ]; then
    ok "the seshi binding for $BINDING is already gone"
  elif [ "$listed" != 0 ]; then
    note "could not read $SBX_CREDENTIALS; left the binding for $BINDING on the record"
    return 1
  else
    if ! { without_binding "$BINDING" >"$SBX_CREDENTIALS.demo.$$" &&
      chmod 600 "$SBX_CREDENTIALS.demo.$$" &&
      mv "$SBX_CREDENTIALS.demo.$$" "$SBX_CREDENTIALS"; }; then
      rm -f "$SBX_CREDENTIALS.demo.$$"
      note "could not update $SBX_CREDENTIALS to remove $BINDING; left the binding on the record"
      return 1
    fi
    listed_after=0
    binding_listed "$BINDING" || listed_after=$?
    if [ "$listed_after" != 1 ]; then
      if [ "$listed_after" = 0 ]; then
        note "could not take $BINDING out of the seshi binding in $SBX_CREDENTIALS; remove that one line by hand"
      else
        note "could not verify $SBX_CREDENTIALS after removing $BINDING; left the binding on the record"
      fi
      return 1
    fi
    ok "removed the seshi binding for $BINDING this run added (the rest of $SBX_CREDENTIALS is as it was)"
  fi
  run_unset binding
  BINDING=""
}
# Remove the run's sandbox, and only if sbx still has it under the id it gave it at creation.
remove_box() {
  [ -n "$BOX" ] || return 0
  current=$(box_id_of "$BOX") || {
    note "sbx could not list its sandboxes; left sandbox $BOX on the record"
    return 1
  }
  if [ -z "$current" ]; then
    ok "sandbox $BOX is already gone"
  elif [ -z "$BOX_ID" ] || [ "$current" != "$BOX_ID" ]; then
    note "sandbox $BOX (id $current) is not the one this run made (id ${BOX_ID:-never recorded}); left it alone"
    return 1
  else
    sbx rm --force "$BOX" >/dev/null 2>&1 || {
      note "sbx rm $BOX failed"
      return 1
    }
    ok "removed sandbox $BOX"
  fi
  run_unset sandbox sandbox_id
  BOX=""
  BOX_ID=""
}
# Remove the template tags this run's `sbx env run` added, once its sandbox is gone, each only
# while it still names the image it named then. `sbx template rm` takes the tag off; another tag
# on the same image keeps it. A tag that names another image now was rebuilt by something else,
# and is left alone and taken off the record. Each tag on the record must be one the run saw
# `sbx env run` add ($RUN_DIR/templates.added), or reset stops.
remove_templates() {
  [ -n "$TEMPLATES" ] || return 0
  for t in $TEMPLATES; do
    grep -Fqx -- "$t" "$RUN_DIR/templates.added" 2>/dev/null ||
      bad_record "templates=$TEMPLATES, and $t is not a tag this run saw sbx env run add ($RUN_DIR/templates.added)"
  done
  if [ -n "$BOX" ]; then
    note "sandbox $BOX is still on the record; left the sbx template tags it was built from"
    return 1
  fi
  now=$(kit_templates) || {
    note "sbx could not list its templates; left this run's template tags on the record"
    return 1
  }
  keep=""
  removed=0
  for t in $TEMPLATES; do
    tag=${t%@*}
    current=$(printf '%s\n' "$now" | awk -v tag="$tag" '{ at = index($0, "@") } at && substr($0, 1, at - 1) == tag { print substr($0, at + 1); exit }')
    if [ -z "$current" ]; then
      continue
    elif [ "$current" != "${t#*@}" ]; then
      note "sbx template $tag names another image now ($current), not the one this run's build made; left it alone"
    elif sbx template rm --force "$tag" >/dev/null 2>&1; then
      removed=$((removed + 1))
    else
      note "sbx template rm $tag failed"
      keep="$keep $t"
    fi
  done
  if [ -n "$keep" ]; then
    TEMPLATES=${keep# }
    run_set templates "$TEMPLATES"
    return 1
  fi
  ok "removed the $removed sbx template tag(s) this run's sandbox was built from"
  run_unset templates
  TEMPLATES=""
}
# What of the Compose project $1 docker lists, as `<kind> <id or name>` lines; $2 narrows it
# to this run's label. Fails when docker cannot say.
compose_things() {
  set -- "label=com.docker.compose.project=$1" ${2:+"label=$LABEL=$RUN_ID"}
  if [ "$#" = 2 ]; then
    c=$(docker ps -aq --filter "$1" --filter "$2") &&
      v=$(docker volume ls -q --filter "$1" --filter "$2") &&
      n=$(docker network ls -q --filter "$1" --filter "$2") || return 1
  else
    c=$(docker ps -aq --filter "$1") &&
      v=$(docker volume ls -q --filter "$1") &&
      n=$(docker network ls -q --filter "$1") || return 1
  fi
  for x in $c; do echo "container $x"; done
  for x in $v; do echo "volume $x"; done
  for x in $n; do echo "network $x"; done
}
# compose_things lines as one: `kind a, kind b`.
one_line() { printf '%s\n' "$1" | paste -s -d , - | sed 's/,/, /g'; }
# Remove the run's server: the containers, volumes and network of its Compose project that carry
# its label ($LABEL=<run id>), by name, with docker itself. Never `compose down`, which takes
# the whole project, whoever made what is in it; anything in the project without the label is
# left as it is, and named.
remove_server() {
  [ -n "$PROJECT" ] || return 0
  mine=$(compose_things "$PROJECT" mine) || {
    note "docker could not list Compose project $PROJECT; left it alone"
    return 1
  }
  if [ -z "$mine" ]; then
    ok "nothing with this run's label ($LABEL=$RUN_ID) is left of the demo server ($PROJECT); removed nothing"
  else
    for kind in container volume network; do
      names=$(printf '%s\n' "$mine" | awk -v k="$kind" '$1 == k { print $2 }')
      [ -n "$names" ] || continue
      # Its words are split on purpose: one id or name each, as docker printed them.
      # shellcheck disable=SC2086
      case "$kind" in
        container) docker rm -f $names >/dev/null 2>&1 ;;
        volume) docker volume rm $names >/dev/null 2>&1 ;;
        network) docker network rm $names >/dev/null 2>&1 ;;
      esac || true
    done
    left=$(compose_things "$PROJECT" mine) || left="(docker could not say)"
    if [ -n "$left" ]; then
      note "could not remove all of the demo server ($PROJECT): $(one_line "$left")"
      return 1
    fi
    ok "removed the demo seshi server ($PROJECT) and its sessions: $(printf '%s\n' "$mine" | awk '{ n[$1]++ } END { printf "%d container(s), %d volume(s), %d network(s)", n["container"], n["volume"], n["network"] }')"
  fi
  if ! others=$(compose_things "$PROJECT"); then
    note "docker could not list the rest of Compose project $PROJECT; demo.sh removed only what carries this run's label"
  elif [ -n "$others" ]; then
    note "Compose project $PROJECT also has $(one_line "$others"), without this run's label; demo.sh did not make them, so it left them alone"
  fi
  run_unset project
  PROJECT=""
}

# Remove what the last run's record lists, and nothing else. Each item leaves the record once it
# is gone; the record and the run's folder go last, once nothing on it is left, so a reset that
# stops part way can be run again, and picks up whatever is still listed.
reset() {
  if [ ! -e "$RUN_FILE" ]; then
    ok "no demo run recorded in $RUN_FILE; nothing to remove (demo.sh removes only what a run records there)"
    return 0
  fi
  load_run || fail "cannot read $RUN_FILE"
  remove_box || true
  remove_templates || true
  remove_binding || true
  remove_server || true
  left=$(items_left)
  if [ -n "$left" ]; then
    fail "kept $RUN_FILE for what is left (${left% }); run demo.sh reset again once it is sorted out"
  fi
  rm -rf "$RUN_DIR"
  rm -f "$RUN_FILE"
  rmdir "$STATE" 2>/dev/null || true
  ok "the demo run $RUN_ID is cleared"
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
  load_run || fail "no demo run recorded in $RUN_FILE: run $0 first"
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

# Make this run's names and record them before anything bears them, so a run that stops part
# way can still be reset.
new_run() {
  RUN_ID=$(openssl rand -hex 4)
  PROJECT="$DEMO_PROJECT-$RUN_ID"
  PORT=$DEMO_PORT
  BOX="$BOX_PREFIX-$RUN_ID"
  set_names
  existing=$(box_id_of "$BOX") || fail "sbx could not list its sandboxes"
  [ -z "$existing" ] || fail "a sandbox named $BOX already exists; run $0 again for another run id"
  # curl exits 7 when nothing listens on the port.
  listening=0
  curl -s -o /dev/null -m 2 "$SERVER/" || listening=$?
  [ "$listening" = 7 ] || fail "something already listens on $SERVER; pick another port with DEMO_PORT"
  (umask 077 && mkdir -p "$STATE")
  physical_state
  set_names
  (umask 077 && mkdir -p "$DEMO_DOCKER_DIR")
  (
    umask 077
    printf 'run_id=%s\nport=%s\nproject=%s\n' "$RUN_ID" "$PORT" "$PROJECT" >"$RUN_FILE"
  )
}

run() {
  scene "0. Starting from scratch"
  caption "The last demo run's sandbox, server and sessions go (only what its run record lists); a fresh server on port $DEMO_PORT takes their place."
  reset
  new_run
  # The example, with this run's sandbox name and the kit's literal full path as a YAML string
  # (via ENVIRON, so `&` or `\` in the checkout path is never expanded by awk).
  BOX_NAME="$BOX" KIT_PATH="$KIT_DIR/seshi-sandbox-kit" awk '
    function yaml_quote(s,   i, c, out) {
      out = "\""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\\" || c == "\"") out = out "\\" c
        else out = out c
      }
      return out "\""
    }
    /^name:[[:space:]]/ { print "name: " ENVIRON["BOX_NAME"]; next }
    {
      idx = index($0, "../seshi-sandbox-kit")
      if (idx > 0 && $0 ~ /^[[:space:]]*-[[:space:]]*source:[[:space:]]*\.\.\/seshi-sandbox-kit[[:space:]]*$/) {
        print substr($0, 1, idx - 1) yaml_quote(ENVIRON["KIT_PATH"]) substr($0, idx + length("../seshi-sandbox-kit"))
        next
      }
      print
    }
  ' "$ENV_FILE" >"$DEMO_ENV_FILE"
  cp "$DOCKER_DIR/compose.yaml" "$DEMO_DOCKER_DIR/compose.yaml"
  cp "$DOCKER_DIR/.env.example" "$DEMO_DOCKER_DIR/.env" && chmod 600 "$DEMO_DOCKER_DIR/.env"
  write_labels || fail "could not read the services and volumes of $DEMO_DOCKER_DIR/compose.yaml"
  compose up -d --wait >"$RUN_DIR/compose.log" 2>&1 || { cat "$RUN_DIR/compose.log"; fail "the seshi server did not start"; }
  compose exec -T seshi seshi admin init --json | jq -r .admin.token |
    s login --server "$SERVER" --token - >/dev/null
  ok "demo seshi server ($PROJECT) running on $SERVER"
  pause "show the environment file"

  scene "1. The definition"
  caption "One file: an agent, the seshi kit, and where the server is."
  grep -v '^ *#' "$DEMO_ENV_FILE" | sed "s#$KIT_DIR/#../#g" | sed '/^$/d; s/^/  /'
  pause "ask Docker what this sandbox will get"
  echo
  sbx env plan "$DEMO_ENV_FILE" \
    --env-arg "server=$SANDBOX_SERVER" --env-arg "host=$SANDBOX_HOST" 2>&1 |
    sed "s#$KIT_DIR/##g" | sed '/^$/d'
  echo
  caption "Before the sandbox exists: the kit, the one network rule it adds for the seshi server, the binding that lets seshi's own sign-in through, and a flush before removal."
  pause "create the sandbox"

  scene "2. Create the sandbox"
  caption "Creating it installs seshi's capture hooks in Claude Code. Then seshi in the sandbox signs in with a device token, once: every later boot keeps it."
  # The environment's binding lets the sandbox's own sign-in reach the server. The run owns
  # that domain only after confirming it was absent (status 1); an unreadable file stops here
  # so reset can never later delete a pre-existing binding.
  listed=0
  binding_listed "$SANDBOX_HOST" || listed=$?
  if [ "$listed" = 1 ]; then
    BINDING=$SANDBOX_HOST
    run_set binding "$BINDING"
  elif [ "$listed" != 0 ]; then
    fail "cannot read $SBX_CREDENTIALS to check whether $SANDBOX_HOST is already bound; fix its permissions before running demo.sh"
  fi
  run_set sandbox "$BOX"
  # Scene 1 showed the plan, so apply it without asking again (sbx asks for --force without a
  # TTY, and with one its prompt would land in create.log).
  created=0
  # The kit template tags sbx has before it builds this sandbox; those it has after and not
  # before are this run's.
  kit_templates >"$RUN_DIR/templates.before" 2>/dev/null || rm -f "$RUN_DIR/templates.before"
  sbx env run --detach --force "$DEMO_ENV_FILE" \
    --env-arg "server=$SANDBOX_SERVER" --env-arg "host=$SANDBOX_HOST" >"$RUN_DIR/create.log" 2>&1 ||
    created=$?
  if [ -e "$RUN_DIR/templates.before" ] && after=$(kit_templates); then
    made=$(printf '%s\n' "$after" | awk -v before="$RUN_DIR/templates.before" '
      BEGIN { while ((getline line <before) > 0) seen[substr(line, 1, index(line, "@") - 1)] = 1 }
      $0 != "" && !(substr($0, 1, index($0, "@") - 1) in seen)')
    if [ -n "$made" ]; then
      printf '%s\n' "$made" >"$RUN_DIR/templates.added"
      run_set templates "$(printf '%s\n' "$made" | paste -s -d ' ' -)"
    fi
  else
    note "sbx could not list its templates, so demo.sh cannot tell which tags this run adds; reset leaves them (sbx template ls)"
  fi
  # The name was free before, so whatever has it now is this run's.
  BOX_ID=$(box_id_of "$BOX") || BOX_ID=""
  [ -z "$BOX_ID" ] || run_set sandbox_id "$BOX_ID"
  [ "$created" = 0 ] || { clean <"$RUN_DIR/create.log"; fail "sbx could not create the sandbox"; }
  [ -n "$BOX_ID" ] || fail "sbx created no sandbox named $BOX"
  ok "created sandbox $BOX from docker.io/sbx/claude and the seshi kit"
  ok "seshi's capture hooks added to Claude Code"
  # The token goes from the host's seshi into the sandbox's, never onto the screen.
  s tokens create device --owner "$OWNER" --expires 1d --json | jq -r .token |
    sbx exec -i "$BOX" -- seshi-sandbox login --server="$SANDBOX_SERVER" 2>&1 | clean | sed 's/^/  /' ||
    true
  wait_for "seshi to sign in inside the sandbox" 120 sbx exec "$BOX" -- seshi-sandbox status ||
    fail "seshi did not sign in: sbx exec $BOX -- seshi-sandbox status"
  in_box seshi-sandbox status | clean | sed 's/^/  /'
  in_box seshi capture status | clean | sed -n '1,4p' | sed 's/^/  /'
  if [ "${DEMO_STOP_AFTER:-}" = 2 ]; then
    printf '\n\033[1mStopped after scene 2.\033[0m Clear it: %s reset\n' "$0"
    return 0
  fi
  pause "give Claude a secret"

  scene "3. Claude handles a secret"
  fake="ghp_$(openssl rand -hex 18)"
  printf '%s' "$fake" >"$RUN_DIR/fake-token"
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
  rm -f "$RUN_DIR/claude.rc" "$RUN_DIR/claude.err"
  {
    rc=0
    sbx exec "$BOX" -- claude -p "$prompt" --dangerously-skip-permissions \
      --output-format stream-json --verbose 2>"$RUN_DIR/claude.err" || rc=$?
    printf '%s\n' "$rc" >"$RUN_DIR/claude.rc"
  } | jq --unbuffered -r "$RENDER_CLAUDE" | show
  claude_rc=$(cat "$RUN_DIR/claude.rc" 2>/dev/null || echo 1)
  if [ "$claude_rc" != 0 ]; then
    [ ! -s "$RUN_DIR/claude.err" ] || clean <"$RUN_DIR/claude.err" | show >&2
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

  scene "7. What the sandbox's upload token can do"
  in_box seshi whoami | clean | sed -n '1p;/^ *role /p;/^ *scopes /p' | sed 's/^ */  /'
  echo
  caption "A device token for a demo-only owner, valid for a day: it uploads, and reads back only that owner's sessions. With an HTTPS server it could stay on the host, where the proxy adds it to each request; sbx 0.55 adds it to HTTPS requests only, and this demo's server is plain HTTP on this machine."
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
  if sbx exec "$BOX" -- seshi-sandbox flush >"$RUN_DIR/flush.out" 2>&1; then
    clean <"$RUN_DIR/flush.out" | sed 's/^/  /'
  else
    clean <"$RUN_DIR/flush.out" | sed 's/^/  /'
    fail "flush failed; kept sandbox $BOX so no sessions are lost. Fix the server, then run sbx exec $BOX -- seshi-sandbox flush until it succeeds, before $0 or $0 reset, which remove the sandbox without flushing"
  fi
  remove_box || fail "kept the run record; demo.sh reset tries again"
  remove_templates || true
  remove_binding || true
  echo
  caption "On the server:"
  s sessions ls --owner "$OWNER" | clean | sed 's/^/  /'

  printf '\n\033[1mDone.\033[0m Run it again: %s    Clear everything: %s reset\n' "$0" "$0"
}
latest_present() { [ -n "$(latest)" ]; }

case "${1:-run}" in
  run) take_lock; run ;;
  reset) take_lock; reset ;;
  watch) watch_sessions ;;
  *)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
