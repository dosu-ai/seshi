#!/usr/bin/env bash
# Checks every OpenTofu module and example under deploy/tofu without a cloud account:
#   tofu fmt -check, then for each module init + validate + tofu test (with mock providers, the
#   tests in deploy/tofu/tests/<provider>/<module>/), then for each example init + validate with
#   its git sources pointed at this checkout's modules.
# Needs tofu (1.8 or later). Run from anywhere: deploy/tofu/tests/check.sh
set -euo pipefail

TOFU_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$TOFU_DIR"

echo "== fmt"
tofu fmt -check -recursive -diff .

modules=()
for dir in */*/; do
  case "$dir" in examples/* | tests/*) continue ;; esac
  [ -f "$dir/main.tf" ] && modules+=("${dir%/}")
done

for module in "${modules[@]}"; do
  echo "== $module"
  tofu -chdir="$module" init -backend=false -input=false >/dev/null
  tofu -chdir="$module" validate -no-color
  if [ -d "tests/$module" ]; then
    tofu -chdir="$module" test -no-color -test-directory="../../tests/$module"
  else
    echo "::error::$module has no tests in deploy/tofu/tests/$module"
    exit 1
  fi
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for example in examples/*/; do
  example="${example%/}"
  name="$(basename "$example")"
  echo "== $example"
  mkdir -p "$work/$name"
  cp "$example"/*.tf "$work/$name/"
  # git::https://github.com/dosu-ai/seshi.git//deploy/tofu/<module>?ref=vX.Y.Z -> this checkout
  sed -i.bak -E "s#git::https://github\.com/dosu-ai/seshi\.git//deploy/tofu/([a-z0-9/_-]+)\?ref=v[0-9A-Za-z.-]+#$TOFU_DIR/\1#" "$work/$name"/*.tf
  if grep -q 'git::' "$work/$name"/*.tf; then
    echo "::error::$example has a module source that is not this repository's at a release tag"
    exit 1
  fi
  tofu -chdir="$work/$name" init -backend=false -input=false >/dev/null
  tofu -chdir="$work/$name" validate -no-color
done
