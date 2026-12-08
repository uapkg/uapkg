#!/bin/sh
set -eu
dbus-uuidgen --ensure
cd /work
# Containers share the host kernel; the pinned userspace alone cannot qualify
# Node's documented kernel floor.
kernel="$(uname -r | cut -d- -f1)"
test "$(printf '6.12\n%s\n' "$kernel" | sort -V | head -n 1)" = 6.12
# Only the qualification scripts use the authenticated driver by its absolute path.
test -z "$(command -v node || true)"
test -z "$(command -v npm || true)"
for forbidden in gcompat libc6-compat glibc; do
  if apk info -e "$forbidden" >/dev/null 2>&1; then
    echo "Unexpected compatibility package: $forbidden" >&2
    exit 1
  fi
done
engine=/work/dist/native/sea/cli
driver=/work/dist/verified-runtime/bin/node
export UAPKG_RELEASE_SMOKE_NODE_CACHE=/work/dist/managed-node
export UAPKG_TERMINAL_SMOKE_BINARY=/work/dist/terminal-smoke/packaged
export UAPKG_SMOKE_LAUNCHER=/work/dist/smoke-launcher/uapkg
test -x "$UAPKG_TERMINAL_SMOKE_BINARY"
test -x "$UAPKG_SMOKE_LAUNCHER"
test "$("$UAPKG_SMOKE_LAUNCHER" launcher --platform)" = linux-x64-musl
"$driver" tools/release/BinaryAudit.ts "$engine" linux-x64-musl dist/evidence/abi-sea-linux-x64-musl.json
# Audit the staged native binaries and exercise their embedded copies in the SEA probe.
modules=/work/dist/native/sea/runtime-package/node_modules
for addon in "$modules"/@napi-rs/keyring-linux-x64-musl/*.node "$modules"/@mongodb-js/native-machine-id/build/Release/native_machine_id.node; do
  "$driver" tools/release/BinaryAudit.ts "$addon" linux-x64-musl "dist/evidence/abi-sea-$(basename "$addon").json"
done
"$driver" tools/release/BinaryAudit.ts "$UAPKG_SMOKE_LAUNCHER" linux-x64-musl dist/evidence/abi-launcher-linux-x64-musl.json
export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/uapkg-no-secret-service
export UAPKG_RELEASE_SMOKE_HEADLESS=1
export UAPKG_RELEASE_SMOKE_REQUIRE_UNAVAILABLE=1
"$driver" tools/release/runRelease.ts smoke-native --engine "$engine"
unset UAPKG_RELEASE_SMOKE_HEADLESS UAPKG_RELEASE_SMOKE_REQUIRE_UNAVAILABLE DBUS_SESSION_BUS_ADDRESS
dbus-run-session -- sh -eus -- "$driver" "$engine" <<'SH'
  printf "%s" "uapkg-ci-keyring" | gnome-keyring-daemon --unlock --components=secrets
  "$1" tools/release/runRelease.ts smoke-native --engine "$2" --keyring
SH
