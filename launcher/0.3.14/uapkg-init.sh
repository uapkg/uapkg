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
  --min-release-age DURATION  Override the CLI cooldown for this setup (e.g. 12h or 0)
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
    version='0.3.14'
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
        darwin-x64) digest='cc191ca26572464761d0674dab445bd53f18fadb424d650206527f239ea7b784' ;;
        darwin-arm64) digest='e66c7054439488990615389a426d3edebc9f263f75ad62daf07cc752669c582e' ;;
        linux-x64) digest='4e1527ad1f7b54e472501b8764b66c05f1fca742abdce958da48b6e09491fbe4' ;;
        linux-arm64) digest='57a38a8f4be62ef17ffc360548d98e62bca0c97b532c377ee8b3b5394ae7fd93' ;;
        linux-x64-musl) digest='be3e1020b5b31cfa34646ff9159da6998d093c4895ed93a9ce3578e281ffba4a' ;;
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
