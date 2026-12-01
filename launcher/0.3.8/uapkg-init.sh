#!/bin/sh
# The publisher fills the version and archive hashes from the verified release.
# Keep the final invocation last so a truncated pipe cannot launch the installer.
usage() {
    cat <<'USAGE'
Install uapkg for the current user.

  --platform TARGET   Override the macOS/Linux platform (e.g. linux-x64-musl)
  --yes               Install unattended
  --install-dir DIR   Choose the directory containing the launcher
  --cli-version VER   Select the initial default CLI version
  --no-modify-path    Leave shell configuration unchanged
  --adopt             Adopt a verified manual launcher at the chosen destination
  --adopt-version VER Verify an older manual launcher when using --adopt
USAGE
}

detect_platform() {
    case "$(uname -m)" in
        x86_64|amd64) arch=x64 ;;
        arm64|aarch64) arch=arm64 ;;
        *) return 1 ;;
    esac
    case "$(uname -s)" in
        Darwin)
            if [ "$arch" = x64 ] && [ "$(sysctl -in hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=arm64; fi
            echo "darwin-$arch" ;;
        Linux) echo "linux-$arch" ;;
        *) return 1 ;;
    esac
}

main() (
    set -eu
    version='0.3.8'
    platform=''
    remaining=$#
    while [ "$remaining" -gt 0 ]; do
        option=$1
        shift
        remaining=$((remaining - 1))
        case "$option" in
            --platform)
                if [ "$remaining" -eq 0 ]; then echo '--platform requires a target.' >&2; exit 2; fi
                platform=$1
                shift
                remaining=$((remaining - 1))
                [ -n "$platform" ] || { echo 'Empty platform.' >&2; exit 2; } ;;
            --platform=*) platform=${option#--platform=}; [ -n "$platform" ] || { echo 'Empty platform.' >&2; exit 2; } ;;
            --help|-h) usage; exit 0 ;;
            *) set -- "$@" "$option" ;;
        esac
    done
    if [ -z "$platform" ]; then
        platform=$(detect_platform) || { echo 'Unsupported host. See https://docs.uapkg.dev/install/' >&2; exit 1; }
    fi
    case "$platform" in
        darwin-x64) digest='7e9b78c5e2a26b6d230ec4145672a7b3bd740abaf9f3daf70d90cb51c648c218' ;;
        darwin-arm64) digest='4189fb47b7487aa22a4cb860b8beaebff35e3ee1dc01084c7299c7077d3abcaf' ;;
        linux-x64) digest='98042c7be422f90c1520f1b94a1f4800204d13619bb7a8a68c64905e76c88fcc' ;;
        linux-arm64) digest='7ae1b99132270e08fba9f508585ae388af6929a3484c06f4edc88f20747ecd6d' ;;
        linux-x64-musl) digest='f754c8212abfe9c79109a016386628f600125dc462110848801ff0cf29b41b8d' ;;
        *) echo "Unsupported Unix platform: $platform" >&2; exit 2 ;;
    esac
    umask 077
    temp=$(mktemp -d "${TMPDIR:-/tmp}/uapkg-init.XXXXXXXX") || exit 1
    trap 'rm -rf -- "$temp"' 0
    trap 'exit 1' HUP INT TERM
    file="uapkg-launcher-$version-$platform.tar.gz"
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL \
        "https://releases.uapkg.dev/launcher/$version/$file" -o "$temp/archive"
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum < "$temp/archive")
    else
        actual=$(shasum -a 256 < "$temp/archive")
    fi
    [ "${actual%% *}" = "$digest" ] || { echo 'Launcher archive failed SHA-256 verification.' >&2; exit 1; }
    tar -xOzf "$temp/archive" uapkg > "$temp/uapkg-init"
    chmod 700 "$temp/uapkg-init"
    "$temp/uapkg-init" "$@"
)

main "$@"
