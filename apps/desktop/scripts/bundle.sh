#!/usr/bin/env bash
# Installs a build as "OpenCode (Rune).app" in ~/Applications and relaunches it without the window
# blinking (the repo's scripts/mac-app). Pass app arguments after the binary path:
#   apps/desktop/scripts/bundle.sh target/release/opencode-desktop --live
#   MAC_APP_FLAGS="--wait-idle 20" apps/desktop/scripts/bundle.sh ...   (unattended rebuilds)
set -euo pipefail
cd "$(dirname "$0")/.."
BIN=${1:-../../target/release/opencode-desktop}
shift || true
test -x "$BIN" || { echo "no binary at $BIN (build with: cargo build --release -p opencode-desktop)" >&2; exit 1; }
BUNDLE_ID=${OPENCODE_RUNE_BUNDLE_ID:-anomaly.opencode-rune.dev}
icon=assets/icon.icns
case "${OPENCODE_RUNE_BUILD_CHANNEL:-}" in
  overtune-stable|overtune-nightly) icon="assets/overtune/${OPENCODE_RUNE_BUILD_CHANNEL#overtune-}/icon.icns" ;;
esac
# shellcheck disable=SC2086
exec ../../scripts/mac-app --name "${OPENCODE_RUNE_APP_NAME:-OpenCode (Rune)}" --id "$BUNDLE_ID" --exe opencode-desktop \
  --bin "$BIN" --icon "${OPENCODE_RUNE_ICON:-$icon}" ${MAC_APP_FLAGS:-} -- "$@"
