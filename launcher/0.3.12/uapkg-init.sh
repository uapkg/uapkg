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
    version='0.3.12'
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
        darwin-x64) digest='c2c9dea0e247ee81dacf144e0558b1b09c10c08bc5e58a430ab1f790416daa5e' ;;
        darwin-arm64) digest='6e20238947e652e8f79ba1803a04bbdacec9c0a65b187ec3e48022b392fe5bc5' ;;
        linux-x64) digest='cbec195f725fc485be338cfb0cd950e729c4ef53a12dbe23fc4f3068b406954f' ;;
        linux-arm64) digest='3b28bf00a29f572954ba36e7e7a56e89be2fb9cb264ce6ff04166ca14b8b97a8' ;;
        linux-x64-musl) digest='8da2fb1adc759b19f5a0ee1211836405eeba605d760046425c88db701190f2e2' ;;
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
