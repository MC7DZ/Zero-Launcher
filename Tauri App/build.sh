#!/usr/bin/env bash
#
# build.sh - Build script for Zero Launcher (Tauri app)
#
# Usage:
#   ./build.sh --deps      Install system dependencies (Rust, Node, WebKitGTK, etc.)
#   ./build.sh --release   Build the app in release mode (produces AppImage + deb)
#   ./build.sh --buildrun  Build in release mode, then run the AppImage
#   ./build.sh --debug     Build the app in debug mode (faster, unoptimized)
#   ./build.sh --all       Run --deps then --release
#
# Supports apt (Debian, Ubuntu, Mint), dnf (Fedora), pacman (Arch, Manjaro)
# and zypper (openSUSE). An AppImage only runs on systems with the same or a
# newer glibc than the build machine, so build releases on an old distro
# (e.g. Ubuntu 22.04).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# NO_STRIP avoids a linuxdeploy bug where its bundled `strip` binary fails
# on newer ELF sections (.relr.dyn) produced by current toolchains.
export NO_STRIP=1

# Build-time configuration (API keys, OAuth creds, crash webhook): load .env if
# present; variables already set in the environment take precedence.
# See .env.example for the full list of ZL_* variables.
if [ -f "$SCRIPT_DIR/.env" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line#export }"
        case "$line" in ''|\#*) continue ;; esac
        key="${line%%=*}"; val="${line#*=}"
        val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
        [ -z "${!key+x}" ] && export "$key=$val"
    done < "$SCRIPT_DIR/.env"
fi

log() {
    printf '\n\033[1;34m==>\033[0m %s\n' "$1"
}

err() {
    printf '\033[1;31mERROR:\033[0m %s\n' "$1" >&2
    exit 1
}

install_apt() {
    log "Updating package lists"
    sudo apt-get update

    log "Installing system dependencies"
    sudo apt-get install -y \
        libgtk-3-dev \
        librsvg2-dev \
        patchelf \
        build-essential \
        curl \
        wget \
        file \
        fuse \
        libfuse2 \
        desktop-file-utils \
        ca-certificates \
        pkg-config

    # libayatana-appindicator3-dev isn't in Ubuntu 20.04's default repos
    # (it landed in 22.04); fall back to the older libappindicator3-dev,
    # which provides the same pkg-config name Tauri looks for.
    if apt-cache show libayatana-appindicator3-dev >/dev/null 2>&1; then
        sudo apt-get install -y libayatana-appindicator3-dev
    else
        log "libayatana-appindicator3-dev not found, falling back to libappindicator3-dev (Ubuntu 20.04)"
        sudo apt-get install -y libappindicator3-dev
    fi

    # Tauri 2 (via wry) links against webkit2gtk-4.1, which only exists on
    # Ubuntu 22.04+. Ubuntu 20.04 ships webkit2gtk-4.0 instead — same
    # underlying WebKitGTK API, just an older soname/pkg-config name — so
    # on 20.04 we install the 4.0 dev package and add pkg-config alias
    # files so the 4.1 lookup resolves to it at build time.
    if apt-cache show libwebkit2gtk-4.1-dev >/dev/null 2>&1; then
        log "Installing libwebkit2gtk-4.1-dev"
        sudo apt-get install -y libwebkit2gtk-4.1-dev
    else
        log "libwebkit2gtk-4.1-dev not found, installing libwebkit2gtk-4.0-dev (Ubuntu 20.04) with a 4.1 pkg-config alias"
        sudo apt-get install -y libwebkit2gtk-4.0-dev

        PC_DIR="/usr/lib/x86_64-linux-gnu/pkgconfig"
        for pair in "webkit2gtk-4.0:webkit2gtk-4.1" "javascriptcoregtk-4.0:javascriptcoregtk-4.1"; do
            src="${pair%%:*}"
            dst="${pair##*:}"
            if [ -f "$PC_DIR/$src.pc" ] && [ ! -f "$PC_DIR/$dst.pc" ]; then
                sudo sed "s/${src}/${dst}/g" "$PC_DIR/$src.pc" | sudo tee "$PC_DIR/$dst.pc" >/dev/null
                log "Created pkg-config alias: $dst.pc -> $src.pc"
            fi
        done
    fi
}

install_dnf() {
    sudo dnf install -y gcc gcc-c++ make pkgconf-pkg-config curl wget file patchelf \
        fuse fuse-libs desktop-file-utils ca-certificates openssl-devel gtk3-devel \
        webkit2gtk4.1-devel libappindicator-gtk3-devel librsvg2-devel libxdo-devel \
        nodejs npm
}

install_pacman() {
    # -Syu: installing on a partially upgraded Arch system can break it.
    sudo pacman -Syu --needed --noconfirm base-devel curl wget file patchelf \
        fuse2 desktop-file-utils ca-certificates openssl gtk3 webkit2gtk-4.1 \
        libappindicator-gtk3 librsvg xdotool nodejs npm
}

install_zypper() {
    sudo zypper --non-interactive install -t pattern devel_basis
    sudo zypper --non-interactive install curl wget file patchelf fuse libfuse2 \
        desktop-file-utils ca-certificates libopenssl-devel gtk3-devel \
        webkit2gtk3-devel libayatana-appindicator3-devel librsvg-devel \
        xdotool-devel nodejs-default npm-default
}

install_deps() {
    if command -v apt-get >/dev/null 2>&1; then
        install_apt
    elif command -v dnf >/dev/null 2>&1; then
        install_dnf
    elif command -v pacman >/dev/null 2>&1; then
        install_pacman
    elif command -v zypper >/dev/null 2>&1; then
        install_zypper
    else
        err "Unsupported distro. Install WebKitGTK 4.1, GTK 3, Node.js 18+ and Rust yourself, then run ./build.sh --release"
    fi

    if ! command -v node >/dev/null 2>&1; then
        log "Installing Node.js 20"
        curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
        sudo apt-get install -y nodejs
    else
        log "Node.js already installed: $(node --version)"
    fi

    if ! command -v cargo >/dev/null 2>&1; then
        log "Installing Rust toolchain"
        curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
        # shellcheck disable=SC1090
        source "$HOME/.cargo/env"
    else
        log "Rust already installed: $(rustc --version)"
    fi

    log "Installing frontend dependencies"
    npm install

    log "Dependencies installed successfully"
}

build_app() {
    local mode="$1"

    # A freshly installed Rust isn't on PATH in new shells until re-login.
    if [ -f "$HOME/.cargo/env" ]; then
        source "$HOME/.cargo/env"
    fi

    if [ ! -d node_modules ]; then
        log "node_modules missing, running npm install first"
        npm install
    fi

    if [ "$mode" = "release" ]; then
        log "Building Zero Launcher (release)"
        npm run tauri build
        if [ -f "src-tauri/scripts/patch-appimage-egl.sh" ]; then
            log "Patching AppImage (EGL_BAD_PARAMETER fix + xz recompression for a smaller download)"
            chmod +x src-tauri/scripts/patch-appimage-egl.sh
            ./src-tauri/scripts/patch-appimage-egl.sh
        fi
    elif [ "$mode" = "debug" ]; then
        log "Building Zero Launcher (debug)"
        npm run tauri build -- --debug
    else
        err "Unknown build mode: $mode"
    fi

    log "Build finished. Output files:"
    find src-tauri/target/*/bundle -type f \( -iname "*.AppImage" -o -iname "*.deb" \) 2>/dev/null || true
}

run_app() {
    local dir="src-tauri/target/release/bundle/appimage"
    local app copy_dir="$HOME/.cache/zerolauncher-test"
    # Newest one, in case builds of older versions are still there.
    app="$(ls -t "$dir"/*.AppImage 2>/dev/null | head -n 1)" || true
    [ -n "$app" ] || err "No AppImage found in $dir"

    # Run a copy: rebuilding, or a self-update, must not touch the build output.
    mkdir -p "$copy_dir"
    cp --remove-destination "$app" "$copy_dir/"
    app="$copy_dir/$(basename "$app")"
    chmod +x "$app"
    log "Running $app"
    "$app"
}

usage() {
    cat <<EOF
Usage: $0 [OPTION]

  --deps       Install system dependencies (Rust, Node, WebKitGTK, etc.)
  --release    Build the app in release mode
  --buildrun   Build in release mode, then run the AppImage
  --debug      Build the app in debug mode
  --all        Run --deps then --release
  -h, --help   Show this help message
EOF
}

if [ $# -eq 0 ]; then
    usage
    exit 1
fi

case "$1" in
    --deps)
        install_deps
        ;;
    --release)
        build_app "release"
        ;;
    --buildrun)
        build_app "release"
        run_app
        ;;
    --debug)
        build_app "debug"
        ;;
    --all)
        install_deps
        build_app "release"
        ;;
    -h|--help)
        usage
        ;;
    *)
        err "Unknown option: $1"
        ;;
esac