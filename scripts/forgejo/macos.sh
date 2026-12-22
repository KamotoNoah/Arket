#!/usr/bin/env bash
# Compile the full desktop entry point on Linux, stopping before the Apple linker.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d "$RUNNER_TEMP/macos.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/native"
cp package.json "$work/"
cp -r native/{Cargo.toml,Cargo.lock,build.rs,src,onion,tauri*.json,Info.plist,notice-content.json,icons,generated-icons} "$work/native/"
ln -s "$PWD/.local" "$work/.local"
cd "$work/native"
# The extra cdylib/staticlib outputs are for mobile. Linking a cdylib would
# require the macOS SDK before Cargo reached the desktop binary.
grep -Fxq 'crate-type = ["staticlib", "cdylib", "rlib"]' Cargo.toml
sed -i 's/^crate-type = .*/crate-type = ["rlib"]/' Cargo.toml
export MACOSX_DEPLOYMENT_TARGET=14.0
export CC_aarch64_apple_darwin=clang AR_aarch64_apple_darwin=llvm-ar
# Only the assembled app needs the macOS Arti executable.
export TAURI_CONFIG='{"bundle":{"resources":null}}'
export RUSTC_WORKSPACE_WRAPPER="$work/compile-object"
cat > "$RUSTC_WORKSPACE_WRAPPER" <<'PY'
#!/usr/bin/env python3
import os, sys
cmd = sys.argv[1:]
if "--crate-name" in cmd and cmd[cmd.index("--crate-name") + 1] == "arket_desktop":
    cmd[cmd.index("--emit=dep-info,link")] = "--emit=dep-info,obj=" + os.environ["WALLET_OBJECT"]
    cmd.append("-Ccodegen-units=1")
os.execvp(cmd[0], cmd)
PY
chmod +x "$RUSTC_WORKSPACE_WRAPPER"
export WALLET_OBJECT="$work/wallet.o"
cargo build --locked --release --target aarch64-apple-darwin --bin arket-desktop
file "$WALLET_OBJECT" | grep -F 'Mach-O 64-bit arm64 object'
llvm-objdump --macho --private-headers "$WALLET_OBJECT" | grep -E 'platform +macos$'
llvm-nm --extern-only --defined-only "$WALLET_OBJECT" | grep -E ' T _main$'
echo "Compiled the macOS ARM64 wallet entry point without linking"
