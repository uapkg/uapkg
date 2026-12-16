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
    version='0.3.15'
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
        darwin-x64) digest='318a856b82bb41ac1611574c4e72e88587f8beb0dee3e8d7b20001aae68158b3' ;;
        darwin-arm64) digest='700516861c5aba62ca9be45fb24a5a3dff282c50a53bda97883cd8355dd9258d' ;;
        linux-x64) digest='acb2d39913b9186d48c51e4d32510a957b185c7f4090cf9a0372aafab544cabe' ;;
        linux-arm64) digest='57d4d82c1d8916298b900151a8a0582da68f00967334bd846706ecc00ff37a1c' ;;
        linux-x64-musl) digest='af3b799452c6ed8baacc57cce09df928d9c1b7c01b32119ecda3b0b6de527dcf' ;;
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
