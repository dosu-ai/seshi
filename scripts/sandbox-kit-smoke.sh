#!/bin/sh
# Builds the Docker Sandboxes kit (deploy/sandbox/seshi-sandbox-kit) through its real build
# frontend, lays it over a stand-in agent image the way a sandbox composes a mixin, and checks
# it the way a sandbox would run it, against the Docker kit's server (deploy/compose/):
#
# - the kit builds for linux/amd64 and linux/arm64 (either as a published KIT_IMAGE or as a
#   local multi-platform OCI layout) and every Linux platform manifest carries a kit descriptor
#   annotation matching deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml in full;
# - the install hook adds seshi's hooks beside the ones the stock claude and codex kits write,
#   twice without duplicates, with the shared skills folders mounted read-only, and prints one
#   verdict line per agent;
# - `seshi-sandbox status` exits non-zero before sign-in, when hooks are missing, or while
#   capture is off or paused, and 0 once hooks are installed, capture is on and sign-in succeeds;
# - the startup hook signs in with a device token, refuses org-key sign-in without failing
#   sandbox creation, and warns when --server and --host do not match;
# - `seshi-sandbox login` signs in with a token on stdin, and the next boot keeps that sign-in;
#   neither takes a listener that is not a seshi server (no owner in `seshi whoami`) for one,
#   and `status` fails for one signed in by hand;
# - an admin token, on stdin, in SESHI_TOKEN or signed in by hand, is not kept: login and start
#   sign it out and remove it, and status fails on it; signed in by hand to the same server
#   under its IP address, it moves seshi's default server, so status and flush fail until the
#   next boot signs it out and makes the kit's server the default again;
# - a refusal is explained by where the token came from (typed in, or the proxy's SESHI_TOKEN);
# - a Claude Code session with a planted secret reaches the server already redacted, so the
#   server finds nothing left to redact;
# - `seshi-sandbox flush` refuses to run as root, refuses a different signed-in profile for the
#   same uid, refuses a sign-in the kit never made, fails while the server is down, fails when a
#   short session is held (`too small yet`), fails when a session is permanently refused, and
#   leaves nothing queued when everything succeeds;
# - after a `seshi login` by hand at another URL moved the default, `seshi-sandbox login` signs
#   that out before signing in, stops the hook's uploader, and flush names that URL until
#   `--moved-ok`; a sign-in stored with SESHI_SERVER alone fails status and flush, and `start`
#   signs it out;
# - neither hook fails when the server cannot be reached, login retries log only the first and
#   last failure, and a missing `timeout` binary is noted once.
#
# It needs no `sbx`, so it cannot check what only a sandbox does: the network rule, the
# credential proxy, or the hooks' environment. deploy/sandbox/README.md lists those checks.
#
#   sh scripts/sandbox-kit-smoke.sh
#
# Env: KIT_IMAGE_REPOSITORY and KIT_IMAGE_TAG pick the server image (default: the one
# deploy/compose/compose.yaml pins). SESHI_IMAGE, when set, is an image whose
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
OCI_BUILDER=""
SERVER="http://seshi:7200"
OWNER=sandbox-smoke@example.com
EXPECTED_VERSION=${EXPECT_VERSION:-$(jq -r .version "$ROOT/packages/ts/model/package.json")}
DESCRIPTOR_FILE="$ROOT/deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml"

cp "$ROOT"/deploy/compose/compose.yaml "$ROOT/deploy/compose/.env.example" "$WORK/"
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
  docker rm -f "$BOX" "$BOX-fake" "$BOX-kit" >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm -f "$TEST_IMAGE" >/dev/null 2>&1 || true
  if [ -n "$BUILT_KIT" ]; then docker image rm -f "$BUILT_KIT" >/dev/null 2>&1 || true; fi
  if [ -n "$OCI_BUILDER" ]; then docker buildx rm -f "$OCI_BUILDER" >/dev/null 2>&1 || true; fi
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

# Convert the checked-out descriptor YAML to JSON so manifest annotations are compared against
# the checked-out descriptor in full (never silently downgraded to a partial check).
checked_out_descriptor_json() {
  if command -v bun >/dev/null 2>&1; then
    bun -e 'const d = Bun.YAML.parse(await Bun.file(process.argv[1]).text()); console.log(JSON.stringify(d));' \
      "$DESCRIPTOR_FILE"
  elif command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' 2>/dev/null; then
    python3 -c 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))' \
      "$DESCRIPTOR_FILE"
  elif command -v ruby >/dev/null 2>&1 && ruby -ryaml -rjson -e 'exit 0' 2>/dev/null; then
    ruby -ryaml -rjson -e 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))' \
      "$DESCRIPTOR_FILE"
  elif command -v yq >/dev/null 2>&1; then
    yq -o=json "$DESCRIPTOR_FILE"
  else
    fail "need bun, python3+PyYAML, ruby, or yq to parse $DESCRIPTOR_FILE for full descriptor verification"
  fi
}

# Verify a multi-platform kit index (from a published registry image or a local OCI layout):
# The repository of an image reference: without its digest, then without a tag, which only the
# last path component can carry (a registry's port is not one).
repository_of() {
  ref=${1%@*}
  case "${ref##*/}" in
    *:*) ref=${ref%:*} ;;
  esac
  printf '%s' "$ref"
}
for pair in \
  "ghcr.io/dosu-ai/seshi-sandbox-kit:0.36.1 ghcr.io/dosu-ai/seshi-sandbox-kit" \
  "registry.example.com:5000/team/kit:0.36.1 registry.example.com:5000/team/kit" \
  "registry.example.com:5000/team/kit registry.example.com:5000/team/kit" \
  "localhost:5000/kit@sha256:0123 localhost:5000/kit"; do
  got=$(repository_of "${pair% *}")
  [ "$got" = "${pair#* }" ] || fail "repository_of ${pair% *} gave $got, not ${pair#* }"
done

# must carry linux/amd64 and linux/arm64 manifests, each with a `vnd.docker.sandbox.kit.descriptor`
# annotation matching every field of the checked-out descriptor YAML.
verify_kit_manifests() {
  mode=$1
  label=$2
  index_json=$3
  oci_dir=${4:-}

  ARCHES=$(printf '%s' "$index_json" |
    jq -r '[.manifests[] | select(.platform.os == "linux") | .platform.architecture] | sort | join(",")')
  case ",$ARCHES," in
    *,amd64,*) ;;
    *) fail "$label has no linux/amd64 manifest (got: $ARCHES)" ;;
  esac
  case ",$ARCHES," in
    *,arm64,*) ;;
    *) fail "$label has no linux/arm64 manifest (got: $ARCHES)" ;;
  esac

  EXPECTED_DESC=$(checked_out_descriptor_json)
  # Resolve the build-time ${{ kit.args.version }} expression in `provides` as the frontend does.
  EXPECTED_DESC=$(printf '%s' "$EXPECTED_DESC" | jq --arg v "$EXPECTED_VERSION" '
    .args.version.default = $v
    | .provides = (.provides | map(gsub("\\$\\{\\{ kit\\.args\\.version \\}\\}"; $v)))
  ')

  checked=0
  for digest in $(printf '%s' "$index_json" | jq -r '.manifests[] | select(.platform.os == "linux") | .digest'); do
    if [ "$mode" = registry ]; then
      MANIFEST=$(docker buildx imagetools inspect --raw "$(repository_of "$label")@$digest")
    else
      MANIFEST=$(cat "$oci_dir/blobs/sha256/${digest#sha256:}")
    fi
    ANN=$(printf '%s' "$MANIFEST" |
      jq -er '.annotations["vnd.docker.sandbox.kit.descriptor"] | fromjson') ||
      fail "$label@$digest has no kit descriptor annotation"
    # Bind the annotation object before iterating over `$keys` so `$ann[$k]` indexes the object.
    printf '%s' "$ANN" | jq -e --argjson exp "$EXPECTED_DESC" '
      . as $ann
      | ($exp | keys_unsorted) as $keys
      | all($keys[]; . as $k | ($exp[$k] == $ann[$k]))
    ' >/dev/null || {
      echo "expected descriptor: $EXPECTED_DESC" >&2
      echo "built annotation: $ANN" >&2
      fail "$label@$digest descriptor annotation differs from $DESCRIPTOR_FILE"
    }
    checked=$((checked + 1))
  done
  [ "$checked" -ge 2 ] || fail "$label verified only $checked Linux platform manifest(s), expected at least 2"
}

echo "== build the kit"
KIT=${KIT_IMAGE:-}
if [ -z "$KIT" ]; then
  KIT="seshi-sandbox-kit:smoke-$RUN"
  BUILT_KIT=$KIT
  docker buildx build --load --progress quiet -t "$KIT" \
    -f "$DESCRIPTOR_FILE" \
    "$ROOT/deploy/sandbox/seshi-sandbox-kit" >/dev/null

  echo "== verify multi-platform OCI descriptor annotations (amd64 + arm64)"
  if docker buildx inspect 2>/dev/null | grep -Eq '^Driver:[[:space:]]*docker-container$'; then
    OCI_BUILD_ARGS=""
  else
    OCI_BUILDER="seshi-sandbox-smoke-$RUN"
    docker buildx create --name "$OCI_BUILDER" --driver docker-container >/dev/null
    OCI_BUILD_ARGS="--builder $OCI_BUILDER"
  fi
  # shellcheck disable=SC2086 # optional --builder flag split on purpose
  docker buildx build $OCI_BUILD_ARGS --progress quiet \
    --platform linux/amd64,linux/arm64 \
    --provenance=mode=min \
    --output "type=oci,dest=$WORK/kit-oci.tar" \
    -f "$DESCRIPTOR_FILE" \
    "$ROOT/deploy/sandbox/seshi-sandbox-kit" >/dev/null
  mkdir -p "$WORK/kit-oci"
  tar -xf "$WORK/kit-oci.tar" -C "$WORK/kit-oci"
  TOP_DIGEST=$(jq -er '.manifests[0].digest' "$WORK/kit-oci/index.json")
  OCI_INDEX=$(cat "$WORK/kit-oci/blobs/sha256/${TOP_DIGEST#sha256:}")
  verify_kit_manifests oci "local-oci-kit" "$OCI_INDEX" "$WORK/kit-oci"
else
  echo "== verify published kit descriptor annotations (amd64 + arm64)"
  # sbx reads a published kit's descriptor from its manifest annotations, per platform.
  INDEX=$(docker buildx imagetools inspect --raw "$KIT")
  verify_kit_manifests registry "$KIT" "$INDEX"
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
OTHER_TOKEN=$(admin tokens create device --owner "other-smoke@example.com" --expires 1d --json |
  jq -r .token)
[ -n "$OTHER_TOKEN" ] && [ "$OTHER_TOKEN" != null ] || fail "no secondary device token"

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

echo "== status fails while capture is off or paused"
as_agent seshi capture off >/dev/null
if as_agent seshi-sandbox status >capture-off.out 2>&1; then
  cat capture-off.out
  fail "status reported ok with capture off"
fi
grep -q 'capture OFF' capture-off.out || fail "status did not say capture is off: $(cat capture-off.out)"
as_agent seshi capture on >/dev/null
as_agent seshi capture pause 10m >/dev/null
if as_agent seshi-sandbox status >capture-paused.out 2>&1; then
  cat capture-paused.out
  fail "status reported ok with capture paused"
fi
grep -q 'capture PAUSED until' capture-paused.out ||
  fail "status did not say capture is paused: $(cat capture-paused.out)"
as_agent seshi capture resume >/dev/null
as_agent seshi-sandbox status >/dev/null || fail "status failed once capture resumed"

echo "== login with a token on stdin, kept by the next boot"
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/typed seshi-sandbox login --server="$SERVER" ||
  fail "login with a token on stdin failed"
TYPED_OUT=$(as_agent HOME=/tmp/typed seshi-sandbox start --server="$SERVER" --host=seshi:7200 2>&1)
printf '%s\n' "$TYPED_OUT" | grep -q "signed in to $SERVER as $OWNER" ||
  fail "the boot did not keep the typed-in sign-in: $TYPED_OUT"
as_agent HOME=/tmp/typed seshi-sandbox status >/dev/null ||
  fail "status failed after a typed-in sign-in"
as_agent HOME=/tmp/typed cat /tmp/typed/.local/state/seshi/sandbox-profile | grep -qx "owner=$OWNER" ||
  fail "login did not record the owner"
if printf 'not-a-token' | as_agent HOME=/tmp/typed-bad seshi-sandbox login --server="$SERVER" \
  >typed-bad.out 2>&1; then
  fail "login accepted a token the server refuses"
fi
grep -q 'refused the device token on stdin' typed-bad.out ||
  fail "login did not explain the refusal of a typed token: $(cat typed-bad.out)"
if grep -q 'placeholder' typed-bad.out; then
  fail "login blamed the proxy's placeholder for a token typed in: $(cat typed-bad.out)"
fi
if as_agent HOME=/tmp/typed-bad seshi-sandbox login --server="$SERVER" </dev/null >/dev/null 2>&1; then
  fail "login succeeded with nothing on stdin"
fi
# The same refusal for a token from SESHI_TOKEN (the proxy's) points at the proxy instead.
ENV_BAD=$(as_agent HOME=/tmp/env-bad LOGIN_TRIES=1 SESHI_TOKEN=proxy-managed seshi-sandbox start \
  --server="$SERVER" --host=seshi:7200 2>&1) || fail "start failed on a refused SESHI_TOKEN"
printf '%s\n' "$ENV_BAD" | grep -q 'refused the token in SESHI_TOKEN' ||
  fail "start did not say the SESHI_TOKEN token was refused: $ENV_BAD"
printf '%s\n' "$ENV_BAD" | grep -q 'placeholder' ||
  fail "start did not explain the proxy's placeholder over http: $ENV_BAD"

echo "== an admin token is refused, signed out and removed"
if printf '%s' "$ADMIN_TOKEN" | as_agent HOME=/tmp/admin-typed seshi-sandbox login --server="$SERVER" \
  >admin-typed.out 2>&1; then
  cat admin-typed.out
  fail "login kept an admin token"
fi
grep -q 'not a device token' admin-typed.out || fail "login did not say why: $(cat admin-typed.out)"
# Asked by name, whatever default the helper put back.
if as_agent HOME=/tmp/admin-typed seshi whoami --server "$SERVER" >/dev/null 2>&1; then
  fail "still signed in with the admin token"
fi
# shellcheck disable=SC2016 # expanded inside the container, with the profile's own HOME
if as_agent HOME=/tmp/admin-typed sh -c 'cat "$HOME/.config/seshi/credentials.json" 2>/dev/null' |
  grep -qF "$ADMIN_TOKEN"; then
  fail "the admin token is still in credentials.json"
fi
ADMIN_START=$(as_agent HOME=/tmp/admin-env LOGIN_TRIES=1 SESHI_TOKEN="$ADMIN_TOKEN" seshi-sandbox start \
  --server="$SERVER" --host=seshi:7200 2>&1) || fail "start failed on an admin SESHI_TOKEN"
printf '%s\n' "$ADMIN_START" | grep -q 'not a device token' ||
  fail "start kept an admin token from SESHI_TOKEN: $ADMIN_START"
if as_agent HOME=/tmp/admin-env seshi whoami >/dev/null 2>&1; then
  fail "start left the admin token signed in"
fi
# Signed in by hand, past the kit, over the device token the kit signed in with: status (which
# asks about the server the kit recorded) fails, and the next boot signs it out.
as_agent HOME=/tmp/admin-hand seshi-sandbox setup >/dev/null
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/admin-hand seshi-sandbox login --server="$SERVER" >/dev/null ||
  fail "login refused the device token"
printf '%s' "$ADMIN_TOKEN" | as_agent HOME=/tmp/admin-hand seshi login --server "$SERVER" --token - >/dev/null
if as_agent HOME=/tmp/admin-hand seshi-sandbox status >admin-status.out 2>&1; then
  cat admin-status.out
  fail "status reported ok for an admin token"
fi
grep -q 'sign-in REFUSED' admin-status.out || fail "status did not refuse the admin token: $(cat admin-status.out)"
as_agent HOME=/tmp/admin-hand seshi-sandbox start --server="$SERVER" --host=seshi:7200 >/dev/null 2>&1
if as_agent HOME=/tmp/admin-hand seshi whoami >/dev/null 2>&1; then
  fail "a boot kept an admin token signed in by hand"
fi
# The same server under another URL (its IP address) is another sign-in to seshi, and `seshi
# login` makes it the default the capture hooks upload to: status and flush fail, flush sends
# nothing, and the next boot signs it out and makes the kit's server the default again.
SERVER_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"${PROJECT}_default\").IPAddress}}" \
  "$(compose ps -q seshi)")
[ -n "$SERVER_IP" ] || fail "no IP address for the server"
BY_IP="http://$SERVER_IP:7200"
as_agent HOME=/tmp/admin-ip seshi-sandbox setup >/dev/null
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/admin-ip seshi-sandbox login --server="$SERVER" >/dev/null ||
  fail "login refused the device token"
printf '%s' "$ADMIN_TOKEN" | as_agent HOME=/tmp/admin-ip seshi login --server "$BY_IP" --token - >/dev/null
if as_agent HOME=/tmp/admin-ip seshi-sandbox status >admin-ip-status.out 2>&1; then
  cat admin-ip-status.out
  fail "status reported ok while the default sign-in is an admin token at $BY_IP"
fi
grep -q "on $BY_IP, not $SERVER" admin-ip-status.out ||
  fail "status did not name the default server: $(cat admin-ip-status.out)"
if as_agent HOME=/tmp/admin-ip seshi-sandbox flush >admin-ip-flush.out 2>&1; then
  cat admin-ip-flush.out
  fail "flush succeeded while the default sign-in is an admin token at $BY_IP"
fi
grep -q 'refusing to flush' admin-ip-flush.out || fail "flush did not refuse: $(cat admin-ip-flush.out)"
as_agent HOME=/tmp/admin-ip seshi-sandbox start --server="$SERVER" --host=seshi:7200 >admin-ip-start.out 2>&1
grep -q "refused to keep the sign-in to $BY_IP as" admin-ip-start.out ||
  fail "start did not drop the admin token at $BY_IP: $(cat admin-ip-start.out)"
if as_agent HOME=/tmp/admin-ip seshi whoami --server "$BY_IP" >/dev/null 2>&1; then
  fail "a boot kept an admin token signed in by hand at $BY_IP"
fi
as_agent HOME=/tmp/admin-ip seshi whoami --json | jq -er --arg s "$SERVER" '.where == $s' >/dev/null ||
  fail "the boot did not make $SERVER the default again: $(as_agent HOME=/tmp/admin-ip seshi whoami 2>&1)"
as_agent HOME=/tmp/admin-ip seshi-sandbox status >/dev/null ||
  fail "status failed once the boot made $SERVER the default again"

echo "== a sign-in that moved the default is repaired: its uploader stopped, its server named"
# `seshi login` by hand at the server's IP address with an admin token moves the default there,
# and a hook session starts an uploader that keeps sending there with it. seshi-sandbox login
# must sign that out before `seshi login` moves the default back, stop the uploader, and flush
# must name the server the earlier sessions went to until told it is known.
moved_uploader() {
  # shellcheck disable=SC2016 # expanded inside the container
  as_agent sh -c 'for d in /proc/[0-9]*; do
    [ "$(tr "\0" " " <"$d/cmdline" 2>/dev/null)" = "/usr/local/bin/seshi daemon " ] || continue
    tr "\0" "\n" <"$d/environ" 2>/dev/null | grep -qx HOME=/tmp/moved && exit 0
  done
  exit 1'
}
as_agent mkdir -p /tmp/moved/.claude/projects/-home-agent-work
as_agent HOME=/tmp/moved seshi-sandbox setup >/dev/null
printf '%s' "$ADMIN_TOKEN" | as_agent HOME=/tmp/moved seshi login --server "$BY_IP" --token - >/dev/null
MOVED_SESSION=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
MOVED_TRANSCRIPT="/tmp/moved/.claude/projects/-home-agent-work/$MOVED_SESSION.jsonl"
MOVED_TEXT=$(printf 'Before the repair. %.0s' $(seq 1 120))
MOVED_NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
jq -nc --arg s "$MOVED_SESSION" --arg text "$MOVED_TEXT" --arg ts "$MOVED_NOW" '
  {type: "user", uuid: "mu1", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: "Where does this go?"}},
  {type: "assistant", uuid: "ma1", parentUuid: "mu1", timestamp: $ts,
   sessionId: $s, message: {role: "assistant", model: "claude-x", content: [{type: "text", text: $text}]}}
' | as_agent sh -c "cat >'$MOVED_TRANSCRIPT'"
jq -nc --arg s "$MOVED_SESSION" --arg t "$MOVED_TRANSCRIPT" \
  '{session_id: $s, transcript_path: $t, cwd: "/home/agent/work", hook_event_name: "Stop"}' |
  as_agent HOME=/tmp/moved sh -c "cd /home/agent/work && $STOP"
i=0
until moved_uploader; do
  i=$((i + 1))
  [ "$i" -ge 20 ] && fail "the Stop hook started no uploader for HOME=/tmp/moved"
  sleep 1
done
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/moved seshi-sandbox login --server="$SERVER" \
  >moved-login.out 2>&1 || { cat moved-login.out; fail "login refused the device token"; }
grep -q "refused to keep the sign-in to $BY_IP as" moved-login.out ||
  fail "login did not drop the admin sign-in at the old default: $(cat moved-login.out)"
grep -q 'stopped the uploader started before this sign-in' moved-login.out ||
  fail "login did not stop the uploader sending to $BY_IP: $(cat moved-login.out)"
if moved_uploader; then fail "the uploader sending to $BY_IP is still running"; fi
if as_agent HOME=/tmp/moved seshi whoami --server "$BY_IP" >/dev/null 2>&1; then
  fail "login kept the admin sign-in at $BY_IP"
fi
if as_agent HOME=/tmp/moved seshi-sandbox flush >moved-flush.out 2>&1; then
  cat moved-flush.out
  fail "flush succeeded while sessions may have gone to $BY_IP before the repair"
fi
grep -qx "  $BY_IP" moved-flush.out || fail "flush did not name $BY_IP: $(cat moved-flush.out)"
as_agent HOME=/tmp/moved seshi-sandbox flush --moved-ok >/dev/null ||
  fail "flush --moved-ok failed"
as_agent HOME=/tmp/moved seshi-sandbox flush >/dev/null || fail "flush failed once the move was known"

echo "== a sign-in stored with SESHI_SERVER alone fails status and flush; the next boot drops it"
printf '%s' "$DEVICE_TOKEN" |
  as_agent HOME=/tmp/moved SESHI_SERVER="$BY_IP" seshi login --token - >/dev/null
if as_agent HOME=/tmp/moved seshi-sandbox status >env-login-status.out 2>&1; then
  cat env-login-status.out
  fail "status reported ok while seshi is also signed in to $BY_IP"
fi
grep -q "also signed in to $BY_IP" env-login-status.out ||
  fail "status did not name $BY_IP: $(cat env-login-status.out)"
if as_agent HOME=/tmp/moved seshi-sandbox flush >env-login-flush.out 2>&1; then
  cat env-login-flush.out
  fail "flush succeeded while seshi is also signed in to $BY_IP"
fi
as_agent HOME=/tmp/moved seshi-sandbox start --server="$SERVER" --host=seshi:7200 >env-login-start.out 2>&1
grep -q "signed out of $BY_IP" env-login-start.out ||
  fail "start did not sign out of $BY_IP: $(cat env-login-start.out)"
if as_agent HOME=/tmp/moved seshi whoami --server "$BY_IP" >/dev/null 2>&1; then
  fail "start kept the sign-in to $BY_IP"
fi
as_agent HOME=/tmp/moved seshi-sandbox status >/dev/null || fail "status failed after start signed out of $BY_IP"

echo "== a listener that is not a seshi server is not taken for one"
CADDY_IMAGE=$(sed -n 's/^[[:space:]]*image:[[:space:]]*\(caddy:[^[:space:]]*\)$/\1/p' \
  "$ROOT/deploy/compose/compose.tls.yaml")
[ -n "$CADDY_IMAGE" ] || fail "no Caddy image in deploy/compose/compose.tls.yaml"
docker run -d --name "$BOX-fake" --network "${PROJECT}_default" --network-alias fake \
  "$CADDY_IMAGE" caddy respond --listen :7300 --body '{}' >/dev/null
i=0
until docker exec "$BOX-fake" wget -q -O /dev/null http://127.0.0.1:7300/ 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 30 ] && fail "the stand-in listener did not start"
  sleep 1
done
if printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/fake seshi-sandbox login \
  --server=http://fake:7300 >fake.out 2>&1; then
  cat fake.out
  fail "login succeeded against a listener that is not a seshi server"
fi
grep -q 'names no owner' fake.out || fail "login did not explain the missing owner: $(cat fake.out)"
if as_agent HOME=/tmp/fake seshi whoami >/dev/null 2>&1; then
  fail "still signed in to a listener that is not a seshi server"
fi
FAKE_START=$(as_agent HOME=/tmp/fake-start LOGIN_TRIES=1 SESHI_TOKEN="$DEVICE_TOKEN" \
  seshi-sandbox start --server=http://fake:7300 --host=fake:7300 2>&1)
printf '%s\n' "$FAKE_START" | grep -q 'names no owner' ||
  fail "start did not refuse a listener that is not a seshi server: $FAKE_START"
if as_agent HOME=/tmp/fake-start grep -q '^owner=.' /tmp/fake-start/.local/state/seshi/sandbox-profile 2>/dev/null; then
  fail "start recorded a sign-in against a listener that is not a seshi server"
fi
# Signed in to it by hand, past the kit: seshi takes the 200, status must not (the kit never
# recorded a sign-in there, so status names none).
as_agent HOME=/tmp/fake-direct seshi-sandbox setup >/dev/null
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/fake-direct seshi login --server http://fake:7300 \
  --token - >/dev/null 2>&1 || true
if as_agent HOME=/tmp/fake-direct seshi-sandbox status >fake-status.out 2>&1; then
  cat fake-status.out
  fail "status reported ok for a listener that is not a seshi server"
fi
grep -q 'has not signed in to a server here' fake-status.out || fail "status did not say why: $(cat fake-status.out)"
if grep -q 'sign-in ok' fake-status.out; then
  fail "status said sign-in ok for a listener that is not a seshi server: $(cat fake-status.out)"
fi
docker rm -f "$BOX-fake" >/dev/null

echo "== flush refuses to run as root or under a mismatched same-uid profile"
if docker exec -u 0 "$BOX" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root \
  seshi-sandbox flush >/dev/null 2>&1; then
  fail "flush succeeded as root with HOME=/root"
fi
if docker exec -u 0 "$BOX" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/agent \
  seshi-sandbox flush >/dev/null 2>&1; then
  fail "flush succeeded as root with HOME=/home/agent"
fi
# Another signed-in profile owned by the same uid (agent): flush must refuse both a separate
# HOME that was not initialized by seshi-sandbox and a swapped XDG_CONFIG_HOME pointing at a
# different owner/profile, as well as a re-login to a different owner in the same HOME.
# shellcheck disable=SC2016 # expanded inside the container
as_agent HOME=/tmp/other-profile SESHI_KEYCHAIN=false sh -c '
  mkdir -p /tmp/other-profile/.local/state/seshi
  printf "%s" "$1" | seshi login --server "$2" --token - >/dev/null
' sh "$OTHER_TOKEN" "$SERVER"
if as_agent HOME=/tmp/other-profile seshi-sandbox flush >other-home.out 2>&1; then
  cat other-home.out
  fail "flush succeeded under unrelated same-uid HOME=/tmp/other-profile"
fi
if as_agent XDG_CONFIG_HOME=/tmp/other-profile/.config seshi-sandbox flush >other-cfg.out 2>&1; then
  cat other-cfg.out
  fail "flush succeeded with mismatched same-uid XDG_CONFIG_HOME"
fi
# Same HOME and state dir, but re-signed in as a different owner: must refuse until restored.
printf '%s' "$OTHER_TOKEN" | as_agent seshi login --server "$SERVER" --token - >/dev/null
if as_agent seshi-sandbox flush >other-owner.out 2>&1; then
  cat other-owner.out
  fail "flush succeeded after signing in as a different owner in the same HOME"
fi
grep -q "for owner $OWNER" other-owner.out ||
  fail "flush did not report the owner mismatch: $(cat other-owner.out)"
# Restore the original sandbox owner via login.
printf '%s' "$DEVICE_TOKEN" | as_agent seshi login --server "$SERVER" --token - >/dev/null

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

echo "== flush fails when a short session is held (too small yet)"
SHORT_SESSION=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
SHORT_TRANSCRIPT="/home/agent/.claude/projects/-home-agent-work/$SHORT_SESSION.jsonl"
jq -nc --arg s "$SHORT_SESSION" --arg ts "$NOW" '
  {type: "user", uuid: "su1", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: "hi"}},
  {type: "assistant", uuid: "sa1", parentUuid: "su1", timestamp: $ts,
   sessionId: $s, message: {role: "assistant", model: "claude-x", content: [{type: "text", text: "hello"}]}}
' | as_agent sh -c "cat >'$SHORT_TRANSCRIPT'"
if as_agent seshi-sandbox flush >short.out 2>&1; then
  cat short.out
  fail "flush reported success even though a short session is held (too small yet)"
fi
grep -q "$SHORT_SESSION" short.out || fail "flush did not list the held session: $(cat short.out)"
grep -q 'too small yet' short.out || fail "flush did not explain the session is too small yet: $(cat short.out)"
if admin sessions show claude-code "$SHORT_SESSION" --owner "$OWNER" >/dev/null 2>&1; then
  fail "short session unexpectedly reached the server"
fi
# Once the short session grows past the server's filter threshold, flush uploads it and exits 0.
jq -nc --arg s "$SHORT_SESSION" --arg text "Expanded turn. $STEPS" --arg ts "$NOW" '
  {type: "user", uuid: "su2", parentUuid: "sa1", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: "Please explain in detail."}},
  {type: "assistant", uuid: "sa2", parentUuid: "su2", timestamp: $ts,
   sessionId: $s, message: {role: "assistant", model: "claude-x", content: [{type: "text", text: $text}]}}
' | as_agent sh -c "cat >>'$SHORT_TRANSCRIPT'"
as_agent seshi-sandbox flush || fail "flush failed after the held session grew past the filter"
i=0
until admin sessions show claude-code "$SHORT_SESSION" --owner "$OWNER" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -ge 30 ] && fail "the grown session never arrived on the server"
  sleep 1
done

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

echo "== missing timeout logs once and still runs retries"
# shellcheck disable=SC2016 # expanded inside the container
as_agent sh -c '
  mkdir -p /tmp/no-timeout-bin
  for cmd in sh date sleep dirname mkdir grep tr sed cat id stat getent awk mv rm seshi seshi-sandbox; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [ -n "$p" ] && ln -sf "$p" "/tmp/no-timeout-bin/$cmd"
  done
'
NO_TO_OUT=$(docker exec -i -u agent -w /home/agent "$BOX" \
  env -i PATH=/tmp/no-timeout-bin HOME=/tmp/no-timeout \
  LOGIN_TRIES=2 LOGIN_WAIT=1 LOGIN_TIMEOUT=2 LOGIN_DEADLINE=30 \
  SESHI_TOKEN="$DEVICE_TOKEN" seshi-sandbox start \
  --server=http://unreachable.invalid:7200 --host=unreachable.invalid:7200 2>&1) ||
  fail "start failed without timeout on PATH"
NO_TO_COUNT=$(printf '%s\n' "$NO_TO_OUT" | grep -c "'timeout' is not on PATH" || true)
[ "$NO_TO_COUNT" = 1 ] || fail "expected 1 missing-timeout note, got $NO_TO_COUNT: $NO_TO_OUT"
printf '%s\n' "$NO_TO_OUT" | grep -q 'attempt 1' ||
  fail "missing-timeout scenario did not log attempt 1: $NO_TO_OUT"
printf '%s\n' "$NO_TO_OUT" | grep -q 'attempt 2' ||
  fail "missing-timeout scenario did not retry to attempt 2: $NO_TO_OUT"

echo "== flush fails when a session is permanently refused"
# The kit uploads only with a device token, and a device token may upload, so the refusal here
# is seshi's own: a Stop event that names one session but points at another's transcript is
# refused for good (not_a_transcript). After daemon --once records the permanent refusal, a
# second daemon --once reports queued 0, failed 0; flush must still catch the refused session and
# exit non-zero. A sign-in that is not a device token (a read-only service token signed in by
# hand) does not get that far: flush refuses before it uploads anything.
as_agent sh -c 'mkdir -p /tmp/refused/.claude/projects/-home-agent-work'
as_agent HOME=/tmp/refused seshi-sandbox setup >/dev/null
RO_TOKEN=$(admin tokens create service --service smoke-ro --scope sessions:read --expires 1d --json |
  jq -r .token)
[ -n "$RO_TOKEN" ] && [ "$RO_TOKEN" != null ] || fail "no read-only service token"
printf '%s' "$RO_TOKEN" | as_agent HOME=/tmp/refused seshi login --server "$SERVER" --token - >/dev/null
if as_agent HOME=/tmp/refused seshi-sandbox flush >refused-ro.out 2>&1; then
  cat refused-ro.out
  fail "flush ran with a read-only service token signed in by hand"
fi
grep -q 'has not signed in to a server here' refused-ro.out ||
  fail "flush did not refuse a sign-in the kit never made: $(cat refused-ro.out)"
as_agent HOME=/tmp/refused seshi logout --server "$SERVER" >/dev/null
printf '%s' "$DEVICE_TOKEN" | as_agent HOME=/tmp/refused seshi-sandbox login --server="$SERVER" >/dev/null ||
  fail "login refused the device token"
SESSION3=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
SESSION3B=5e551e00-0000-4000-8000-$(openssl rand -hex 6)
REFUSED_TRANSCRIPT="/tmp/refused/.claude/projects/-home-agent-work/$SESSION3.jsonl"
jq -nc --arg s "$SESSION3" --arg text "Refused session. $STEPS" --arg ts "$NOW" '
  {type: "user", uuid: "u-refused", timestamp: $ts, cwd: "/home/agent/work",
   sessionId: $s, message: {role: "user", content: "This upload will be permanently refused."}},
  {type: "assistant", uuid: "a-refused", parentUuid: "u-refused", timestamp: $ts,
   sessionId: $s,
   message: {role: "assistant", model: "claude-x", content: [{type: "text", text: $text}]}}
' | as_agent sh -c "cat >'$REFUSED_TRANSCRIPT'"
jq -nc --arg s "$SESSION3B" --arg t "$REFUSED_TRANSCRIPT" \
  '{session_id: $s, transcript_path: $t, cwd: "/home/agent/work", hook_event_name: "Stop"}' |
  as_agent HOME=/tmp/refused SESHI_NO_UPLOADER=1 sh -c "cd /home/agent/work && $STOP"
# Run daemon --once twice to confirm daemon alone stops reporting the permanently refused session.
as_agent HOME=/tmp/refused seshi daemon --once --json >/dev/null 2>&1 || true
DAEMON_OUT=$(as_agent HOME=/tmp/refused seshi daemon --once --json)
printf '%s' "$DAEMON_OUT" | jq -e '.queued == 0 and .failed == 0' >/dev/null ||
  fail "expected daemon --once to report queued=0, failed=0 for permanently refused session: $DAEMON_OUT"
if as_agent HOME=/tmp/refused seshi-sandbox flush >refused.out 2>&1; then
  cat refused.out
  fail "flush reported success even though a session was permanently refused"
fi
grep -q "claude-code:$SESSION3B  (refused (not_a_transcript))" refused.out ||
  fail "flush did not report the refused session outcome: $(cat refused.out)"

echo "ok"
