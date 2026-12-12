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
    version='0.3.13'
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
        darwin-x64) digest='190c10489e78b81fb22d7f21fe48ab7ecabd8804357377dacc4c135521926ddb' ;;
        darwin-arm64) digest='93a1088ca864116319f04d0a95170cbe5e4337275f1e984b21a6c7a2e67b7604' ;;
        linux-x64) digest='59f47097b109557819247cd5597698289f88e4b8ff329ca65496750b6354d50b' ;;
        linux-arm64) digest='46f2faa8a27f6928a9b5244902ff74e885145f986fa71ddfdc175e1f8bad279c' ;;
        linux-x64-musl) digest='bf1e90ffae7a71eb3c0970f9365ca18d051b521e52da42a6a6258a09cc433033' ;;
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
