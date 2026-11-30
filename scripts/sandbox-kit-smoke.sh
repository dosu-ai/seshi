#!/bin/sh
# Builds the Docker Sandboxes kit (deploy/sandbox/seshi-sandbox-kit) through its real build
# frontend, lays it over a stand-in agent image the way a sandbox composes a mixin, and checks
# it the way a sandbox would run it, against the Docker kit's server (deploy/docker/):
#
# - the install hook adds seshi's hooks beside the ones the stock claude and codex kits write,
#   twice without duplicates, with the shared skills folders mounted read-only, and prints one
#   verdict line per agent;
# - `seshi-sandbox status` exits non-zero before sign-in or when hooks are missing, and 0 once
#   hooks are installed and sign-in succeeds;
# - the startup hook signs in with a device token, refuses org-key sign-in without failing
#   sandbox creation, and warns when --server and --host do not match;
# - a Claude Code session with a planted secret reaches the server already redacted, so the
#   server finds nothing left to redact;
# - `seshi-sandbox flush` refuses to run as root, fails while the server is down, fails when a
#   session is permanently refused, and leaves nothing queued when everything succeeds;
# - neither hook fails when the server cannot be reached, and login retries log only the first
#   and last failure;
# - a published kit (KIT_IMAGE) carries its descriptor in each platform's manifest matching the
#   checked-out descriptor for both amd64 and arm64.
#
# It needs no `sbx`, so it cannot check what only a sandbox does: the network rule, the
# credential proxy, or the hooks' environment. deploy/sandbox/README.md lists those checks.
#
#   sh scripts/sandbox-kit-smoke.sh
#
# Env: KIT_IMAGE_REPOSITORY and KIT_IMAGE_TAG pick the server image (default: the one
# deploy/docker/compose.yaml pins). SESHI_IMAGE, when set, is an image whose
# /usr/local/bin/seshi replaces the kit's (CI tests this checkout's seshi with it). KIT_IMAGE,
# when set, is a kit image to test instead of building one (verify-sandbox-kit pulls the
# published kit). EXPECT_VERSION, when set, is the version `seshi --version` must report
# (default: packages/ts/model/package.json's version).
# Needs docker with buildx, docker compose, jq and openssl. Everything it starts has a random
# name and is removed afterwards.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
RUN="$$-$(openssl rand -hex 4)"
PROJECT="seshi-sandbox-smoke-$RUN"
BOX="seshi-sandbox-smoke-$RUN"
TEST_IMAGE="seshi-sandbox-smoke:$RUN"
BUILT_KIT=""
SERVER="http://seshi:7200"
OWNER=sandbox-smoke@example.com
EXPECTED_VERSION=${EXPECT_VERSION:-$(jq -r .version "$ROOT/packages/ts/model/package.json")}
DESCRIPTOR_FILE="$ROOT/deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml"

cp "$ROOT"/deploy/docker/compose.yaml "$ROOT/deploy/docker/.env.example" "$WORK/"
cd "$WORK"
cp .env.example .env
{
  echo "SESHI_SEARCH__INTERVAL=1s"
} >>.env
# Export KIT_HOST_PORT=0 so any KIT_HOST_PORT in the caller's shell cannot collide with a real
# server; KIT_IMAGE_REPOSITORY and KIT_IMAGE_TAG pass through from the caller as given.
export KIT_HOST_PORT=0

compose() { docker compose --progress quiet -p "$PROJECT" "$@"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose logs --no-color seshi 2>/dev/null | tail -40 || true
  fi
  docker rm -f "$BOX" >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm -f "$TEST_IMAGE" >/dev/null 2>&1 || true
  if [ -n "$BUILT_KIT" ]; then docker image rm -f "$BUILT_KIT" >/dev/null 2>&1 || true; fi
  cd / && rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# As the agent, with only what a lifecycle hook gets: PATH, HOME and what the kit declares.
as_agent() {
  docker exec -i -u agent -w /home/agent "$BOX" \
    env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/agent "$@"
}

# Convert the checked-out descriptor YAML to JSON when python3+PyYAML or bun is present, so the
# published manifest annotation can be compared against the checked-out descriptor in full.
checked_out_descriptor_json() {
  if command -v bun >/dev/null 2>&1; then
    bun -e 'const d = Bun.YAML.parse(await Bun.file(process.argv[1]).text()); console.log(JSON.stringify(d));' \
      "$DESCRIPTOR_FILE"
  elif command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' 2>/dev/null; then
    python3 -c 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))' \
      "$DESCRIPTOR_FILE"
  else
    return 1
  fi
}

echo "== build the kit"
KIT=${KIT_IMAGE:-}
if [ -z "$KIT" ]; then
  KIT="seshi-sandbox-kit:smoke-$RUN"
  BUILT_KIT=$KIT
  docker buildx build --load --progress quiet -t "$KIT" \
    -f "$DESCRIPTOR_FILE" \
    "$ROOT/deploy/sandbox/seshi-sandbox-kit" >/dev/null
fi
if [ -n "${KIT_IMAGE:-}" ]; then
  # sbx reads a published kit's descriptor from its manifest annotations, per platform.
  INDEX=$(docker buildx imagetools inspect --raw "$KIT")
  ARCHES=$(echo "$INDEX" | jq -r '[.manifests[] | select(.platform.os == "linux") | .platform.architecture] | sort | join(",")')
  case ",$ARCHES," in
    *,amd64,* ) ;;
    *) fail "$KIT has no linux/amd64 manifest (got: $ARCHES)" ;;
  esac
  case ",$ARCHES," in
    *,arm64,* ) ;;
    *) fail "$KIT has no linux/arm64 manifest (got: $ARCHES)" ;;
  esac
  EXPECTED_DESC=""
  if EXPECTED_DESC=$(checked_out_descriptor_json); then
    # Resolve the build-time ${{ kit.args.version }} expression in `provides` as the frontend does.
    EXPECTED_DESC=$(printf '%s' "$EXPECTED_DESC" | jq --arg v "$EXPECTED_VERSION" '
      .args.version.default = $v
      | .provides = (.provides | map(gsub("\\$\\{\\{ kit\\.args\\.version \\}\\}"; $v)))
    ')
  fi
  for digest in $(echo "$INDEX" | jq -r '.manifests[] | select(.platform.os == "linux") | .digest'); do
    ANN=$(docker buildx imagetools inspect --raw "${KIT%%:*}@$digest" |
      jq -er '.annotations["vnd.docker.sandbox.kit.descriptor"] | fromjson') ||
      fail "$KIT@$digest has no kit descriptor annotation"
    if [ -n "$EXPECTED_DESC" ]; then
      # Compare every descriptor field declared in the checked-out YAML.
      printf '%s' "$ANN" | jq -e --argjson exp "$EXPECTED_DESC" '
        ($exp | keys_unsorted) as $keys
        | all($keys[]; . as $k | ($exp[$k] == .[$k]))
      ' >/dev/null || {
        echo "expected descriptor: $EXPECTED_DESC" >&2
        echo "published annotation: $ANN" >&2
        fail "$KIT@$digest descriptor annotation differs from $DESCRIPTOR_FILE"
      }
    else
      printf '%s' "$ANN" | jq -e --arg v "$EXPECTED_VERSION" '
        .schemaVersion == "3"
        and .kind == "mixin"
        and .integrates == ["claude", "codex"]
        and .args.version.default == $v
        and .provides == ["seshi@" + $v]
        and ((.args | keys | sort) == ["host", "server", "version"])
      ' >/dev/null || fail "$KIT@$digest descriptor annotation failed structural check"
    fi
  done
fi
docker image inspect "$KIT" >/dev/null 2>&1 || docker pull -q "$KIT" >/dev/null
docker create --name "$BOX-kit" "$KIT" true >/dev/null
docker cp "$BOX-kit:/usr/share/sandbox/kit/seshi-sandbox-kit" kit-meta >/dev/null 2>&1 ||
  { docker rm -f "$BOX-kit" >/dev/null; fail "the kit image carries no descriptor under /usr/share/sandbox/kit"; }
docker rm -f "$BOX-kit" >/dev/null

# A stand-in for the claude and codex workloads: Debian with the `agent` user, the kit's
# content laid over it, and the settings the workloads' own install hooks write (their
# desktop-app hooks, status line and Codex notify program).
OVERLAY=""
if [ -n "${SESHI_IMAGE:-}" ]; then
  OVERLAY="COPY --from=seshi /usr/local/bin/seshi /usr/local/bin/seshi"
fi
cat >Dockerfile <<EOF
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN useradd --uid 1000 --create-home --shell /bin/bash agent \\
 && printf '#!/bin/sh\\necho "\$*" >>/tmp/sbx-hook.log\\n' >/usr/local/bin/sbx-claude-hook \\
 && cp /usr/local/bin/sbx-claude-hook /usr/local/bin/sbx-codex-hook \\
 && chmod 755 /usr/local/bin/sbx-claude-hook /usr/local/bin/sbx-codex-hook
COPY --from=kit / /
$OVERLAY
USER agent
RUN mkdir -p /home/agent/.claude /home/agent/.codex /home/agent/.agents /home/agent/work \\
 && printf '%s\\n' '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/usr/local/bin/sbx-claude-hook claude","timeout":10,"async":true}]}]},"statusLine":{"type":"command","command":"/usr/local/bin/sbx-claude-hook claude-status"},"permissions":{"defaultMode":"bypassPermissions"}}' >/home/agent/.claude/settings.json \\
 && printf '%s\\n' 'sandbox_mode = "danger-full-access"' 'notify = ["/usr/local/bin/sbx-codex-hook", "codex"]' >/home/agent/.codex/config.toml
EOF
set -- --build-context "kit=docker-image://$KIT"
if [ -n "${SESHI_IMAGE:-}" ]; then set -- "$@" --build-context "seshi=docker-image://$SESHI_IMAGE"; fi
docker buildx build --load --progress quiet -t "$TEST_IMAGE" "$@" . >/dev/null

echo "== start the server"
compose up -d --wait --wait-timeout 180
INIT=$(compose exec -T seshi seshi admin init --json)
ADMIN_TOKEN=$(echo "$INIT" | jq -r .admin.token)
ORG_KEY=$(echo "$INIT" | jq -r .org_key.token)

# The shared skills store, as sbx mounts it by default: read-only.
docker run -d --name "$BOX" --network "${PROJECT}_default" \
  --tmpfs /home/agent/.claude/skills:ro --tmpfs /home/agent/.agents/skills:ro \
  "$TEST_IMAGE" sleep infinity >/dev/null
GOT_VERSION=$(docker exec "$BOX" seshi --version) || fail "seshi does not run in the sandbox image"
[ "$GOT_VERSION" = "seshi $EXPECTED_VERSION" ] ||
  fail "seshi --version reported '$GOT_VERSION', expected 'seshi $EXPECTED_VERSION'"

# An admin, in a HOME of its own, mints the device token a person would put in `sbx secret`.
admin() {
  docker exec -i -u agent "$BOX" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp/admin \
    SESHI_KEYCHAIN=false seshi "$@"
}
printf '%s' "$ADMIN_TOKEN" | admin login --server "$SERVER" --token - >/dev/null
DEVICE_TOKEN=$(admin tokens create device --owner "$OWNER" --expires 1d --json |
  jq -r .token)
[ -n "$DEVICE_TOKEN" ] && [ "$DEVICE_TOKEN" != null ] || fail "no device token"

echo "== install hook"
SETUP_OUT=$(as_agent seshi-sandbox setup 2>&1)
printf '%s\n' "$SETUP_OUT"
printf '%s\n' "$SETUP_OUT" | grep -q 'hooks ok: claude-code' ||
  fail "setup did not print hooks ok verdict for claude-code"
printf '%s\n' "$SETUP_OUT" | grep -q 'hooks ok: codex' ||
  fail "setup did not print hooks ok verdict for codex"
as_agent cat .claude/settings.json >settings.first
as_agent cat .codex/config.toml >config.first
as_agent seshi-sandbox setup >/dev/null
as_agent cat .claude/settings.json | cmp -s - settings.first ||
  fail "a second setup changed settings.json"
as_agent cat .codex/config.toml | cmp -s - config.first || fail "a second setup changed config.toml"
grep -q 'keychain = false' <<EOF || fail "setup did not turn the keychain off"
$(as_agent cat .config/seshi/config.toml)
EOF
STOP=$(jq -r '[.hooks.Stop[].hooks[].command | select(test("seshi"))] | .[0] // empty' settings.first)
[ -n "$STOP" ] || fail "settings.json has no seshi Stop hook: $(cat settings.first)"
jq -e '[.hooks.Stop[].hooks[].command] | index("/usr/local/bin/sbx-claude-hook claude")' \
  settings.first >/dev/null || fail "seshi dropped the claude kit's Stop hook"
[ "$(jq '[.hooks[][].hooks[].command | select(test("seshi"))] | length' settings.first)" -ge 1 ] ||
  fail "no seshi hooks"
grep -q '/usr/local/bin/seshi' config.first || fail "Codex's notify does not run seshi"
grep -q 'sbx-codex-hook' config.first || fail "seshi dropped the codex kit's notify program"
as_agent seshi capture status | grep -Eq 'claude-code +installed' ||
  fail "claude-code is not installed: $(as_agent seshi capture status)"
as_agent seshi capture status | grep -Eq 'codex +installed' || fail "codex is not installed"

echo "== status before sign-in fails"
if as_agent seshi-sandbox status >/dev/null 2>&1; then
  fail "status reported ok before sign-in"
fi

echo "== startup hook, device token"
as_agent SESHI_TOKEN="$DEVICE_TOKEN" seshi-sandbox start --server="$SERVER" --host=seshi:7200
as_agent seshi whoami | grep -qF "$OWNER" ||
  fail "not signed in as the token's owner: $(as_agent seshi whoami 2>&1)"
as_agent seshi-sandbox status || fail "status failed after setup and sign-in"

echo "== flush refuses to run as root"
if docker exec -u 0 "$BOX" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root \
  seshi-sandbox flush >/dev/null 2>&1; then
  fail "flush succeeded as root with HOME=/root"
fi
if docker exec -u 0 "$BOX" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/agent \
  seshi-sandbox flush >/dev/null 2>&1; then
  fail "flush succeeded as root with HOME=/home/agent"
fi

echo "== a session with a secret"
SESSION=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
SECRET="ghp_$(openssl rand -hex 18)"
STEPS=$(printf 'The steps, in order. %.0s' $(seq 1 120))
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
jq -nc --arg s "$SESSION" --arg secret "$SECRET" --arg text "Deploying now. $STEPS" --arg ts "$NOW" '
  {type: "user", uuid: "u1", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: ("Use the token " + $secret + " to deploy.")}},
  {type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: $ts,
   sessionId: $s,
   message: {role: "assistant", model: "claude-x", content: [{type: "text", text: $text}]}}
' >transcript.jsonl
TRANSCRIPT="/home/agent/.claude/projects/-home-agent-work/$SESSION.jsonl"
as_agent sh -c "mkdir -p '${TRANSCRIPT%/*}' && cat >'$TRANSCRIPT'" <transcript.jsonl
# Claude Code runs the Stop hook through sh with the event on stdin.
jq -nc --arg s "$SESSION" --arg t "$TRANSCRIPT" \
  '{session_id: $s, transcript_path: $t, cwd: "/home/agent/work", hook_event_name: "Stop"}' |
  as_agent sh -c "cd /home/agent/work && $STOP"

echo "== flush"
as_agent seshi-sandbox flush || fail "flush left uploads queued"

# The server stores an upload a moment after it accepts it.
i=0
until EXPORT=$(admin sessions export claude-code "$SESSION" --owner "$OWNER" 2>&1); do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then
    admin sessions ls --owner "$OWNER" >&2 || true
    as_agent seshi doctor --session "$SESSION" --agent claude-code >&2 || true
    fail "the session is not on the server after 30 s: $EXPORT"
  fi
  sleep 1
done
echo "$EXPORT" | grep -q 'Deploying now' || fail "the export is not the session: $EXPORT"
echo "$EXPORT" | grep -q "$SECRET" && fail "the planted secret reached the server"
echo "$EXPORT" | grep -q '\[redacted:' || fail "nothing in the stored session is redacted"
# The server counts what it replaced itself. Zero means the token arrived already redacted: the
# sandbox's seshi redacted it before upload.
SERVER_COUNT=$(admin sessions show claude-code "$SESSION" --owner "$OWNER" --json |
  jq '.redaction.counts["github-token"] // 0')
[ "$SERVER_COUNT" = 0 ] || fail "the token reached the server unredacted ($SERVER_COUNT found there)"
echo "stored with $(echo "$EXPORT" | grep -o 'redacted:[a-z-]*' | sort -u | tr '\n' ' ')"

echo "== flush with the server down"
SESSION2=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
TRANSCRIPT2="/home/agent/.claude/projects/-home-agent-work/$SESSION2.jsonl"
sed "s/$SESSION/$SESSION2/g" transcript.jsonl | as_agent sh -c "cat >'$TRANSCRIPT2'"
compose stop seshi >/dev/null
jq -nc --arg s "$SESSION2" --arg t "$TRANSCRIPT2" \
  '{session_id: $s, transcript_path: $t, cwd: "/home/agent/work", hook_event_name: "Stop"}' |
  as_agent sh -c "cd /home/agent/work && $STOP"
if as_agent FLUSH_TRIES=15 seshi-sandbox flush >flush.out 2>&1; then
  cat flush.out
  fail "flush reported success while the server was down"
fi
compose up -d --wait --wait-timeout 180
as_agent seshi-sandbox flush || fail "flush did not send the queued session once the server was back"
i=0
until admin sessions show claude-code "$SESSION2" --owner "$OWNER" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -ge 30 ] && fail "the session queued while the server was down never arrived"
  sleep 1
done

echo "== org key is refused without failing sandbox creation"
as_agent HOME=/tmp/orgkey SESHI_TOKEN="$ORG_KEY" seshi-sandbox start --server="$SERVER" \
  --host=seshi:7200 >orgkey.out 2>&1 || fail "start failed on org key"
if as_agent HOME=/tmp/orgkey seshi whoami >/dev/null 2>&1; then
  fail "org key unexpectedly signed in"
fi
if as_agent HOME=/tmp/orgkey seshi-sandbox status >/dev/null 2>&1; then
  fail "status reported ok after refused org-key login"
fi
as_agent HOME=/tmp/orgkey-arg SESHI_TOKEN="$ORG_KEY" seshi-sandbox start --server="$SERVER" \
  --user=orgkey-smoke >orgkey-arg.out 2>&1 || fail "start failed on --user"
grep -q 'not supported' orgkey-arg.out || fail "start did not explain --user is unsupported"

echo "== mismatched --server and --host warns at once"
MISMATCH_OUT=$(as_agent HOME=/tmp/mismatch LOGIN_TRIES=1 LOGIN_WAIT=1 LOGIN_TIMEOUT=2 \
  SESHI_TOKEN="$DEVICE_TOKEN" seshi-sandbox start \
  --server=http://host.docker.internal:17200 --host=localhost:7200 2>&1) ||
  fail "start failed on mismatched server/host"
printf '%s\n' "$MISMATCH_OUT" | grep -q 'expects --host=localhost:17200' ||
  fail "start did not warn on mismatched server/host: $MISMATCH_OUT"

echo "== an unreachable server fails nothing and logs first and last try only"
OFFLINE_OUT=$(as_agent HOME=/tmp/offline LOGIN_TRIES=3 LOGIN_WAIT=1 LOGIN_TIMEOUT=2 \
  SESHI_TOKEN="$DEVICE_TOKEN" seshi-sandbox start \
  --server=http://unreachable.invalid:7200 --host=unreachable.invalid:7200 2>&1) ||
  fail "start failed with the server unreachable"
printf '%s\n' "$OFFLINE_OUT" | grep -q 'attempt 1' || fail "missing first failure log: $OFFLINE_OUT"
printf '%s\n' "$OFFLINE_OUT" | grep -q 'attempt 3' || fail "missing last failure log: $OFFLINE_OUT"
if printf '%s\n' "$OFFLINE_OUT" | grep -q 'attempt 2'; then
  fail "logged intermediate failure (attempt 2): $OFFLINE_OUT"
fi
as_agent HOME=/tmp/offline seshi-sandbox setup || fail "setup failed with the server unreachable"

echo "== flush fails when a session is permanently refused"
# A read-only service token passes whoami, but POST /v1/sessions returns 403 forbidden
# (permanent refusal). After daemon --once records the permanent refusal, a second daemon --once
# reports queued 0, failed 0 — flush must still catch the refused session and exit non-zero.
RO_TOKEN=$(admin tokens create service --service smoke-ro --scope sessions:read --expires 1d --json |
  jq -r .token)
[ -n "$RO_TOKEN" ] && [ "$RO_TOKEN" != null ] || fail "no read-only service token"
SESSION3=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
as_agent sh -c 'mkdir -p /tmp/refused/.claude/projects/-home-agent-work'
as_agent HOME=/tmp/refused SESHI_TOKEN="$RO_TOKEN" seshi-sandbox start \
  --server="$SERVER" --host=seshi:7200 >/dev/null 2>&1
jq -nc --arg s "$SESSION3" --arg text "Refused session. $STEPS" --arg ts "$NOW" '
  {type: "user", uuid: "u-refused", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: "This upload will be permanently refused."}},
  {type: "assistant", uuid: "a-refused", parentUuid: "u-refused", timestamp: $ts,
   sessionId: $s,
   message: {role: "assistant", model: "claude-x", content: [{type: "text", text: $text}]}}
' | as_agent sh -c "cat >'/tmp/refused/.claude/projects/-home-agent-work/$SESSION3.jsonl'"
# Run daemon --once twice to confirm daemon alone stops reporting the permanently refused session.
as_agent HOME=/tmp/refused seshi daemon --once --json >/dev/null 2>&1 || true
DAEMON_OUT=$(as_agent HOME=/tmp/refused seshi daemon --once --json)
printf '%s' "$DAEMON_OUT" | jq -e '.queued == 0 and .failed == 0' >/dev/null ||
  fail "expected daemon --once to report queued=0, failed=0 for permanently refused session: $DAEMON_OUT"
if as_agent HOME=/tmp/refused seshi-sandbox flush >refused.out 2>&1; then
  cat refused.out
  fail "flush reported success even though the server permanently refused a session"
fi
grep -q 'refused (forbidden)' refused.out ||
  fail "flush did not report the refused session outcome: $(cat refused.out)"

echo "ok"
