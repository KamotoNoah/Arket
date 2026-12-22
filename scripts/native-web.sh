#!/usr/bin/env bash
copy_build_source() {
  local source stage cache pattern
  local -a filters=()
  source=$(realpath -e "$1")
  stage=$(realpath -e "$2")
  cache=$(dirname "$stage")
  if [[ "$source/" == "$stage/"* || $cache == "$source" ]]; then
    echo 'Choose a separate directory for ARKET_ARTIFACTS.' >&2
    return 1
  fi
  # A custom cache under the checkout contains the stage itself. Hide it on
  # the sender so --delete also clears copies left by an earlier build.
  if [[ $cache == "$source/"* ]]; then
    pattern=$(printf '%s' "${cache#"$source"/}" | sed 's/[][?*\\]/\\&/g')
    filters+=("--filter=H /$pattern/")
  fi
  # Hidden directories and ignored build inputs stay outside the staging tree.
  # Reused stages may have same-size edits or files generated for a different network.
  rsync -ac --delete "${filters[@]}" --filter='R /web/public/***' --filter='R /native/gen/***' \
    --exclude='.*' --include='/web/src/**.mts' --exclude-from="$source/.gitignore" "$source/" "$stage/"
}

# Both a local build and a verified CI wallet need a clean native project.
stage_native_source() {
  local bootstrap=$1 source_dir=$2
  mkdir -p "$source_dir/.local/native-web" "$artifacts/native-cargo" "$artifacts/native-target" "$artifacts/tmp"
  export TMPDIR="$artifacts/tmp" GOTMPDIR="$artifacts/tmp" GOCACHE="$artifacts/go-build-cache" GOMODCACHE="$artifacts/go-mod-cache"
  export npm_config_cache="$artifacts/npm-cache" CARGO_HOME="$artifacts/native-cargo" CARGO_TARGET_DIR="$artifacts/native-target"
  copy_build_source "$repo" "$source_dir"
  cd "$source_dir"
  node scripts/native-bootstrap.mjs "$bootstrap" .local/native-service.json
}

prepare_native_web() {
  local source_dir=$2
  stage_native_source "$1" "$source_dir"
  local modules="$artifacts/node_modules"
  if [[ ! -d "$modules" ]]; then modules="$repo/node_modules"; fi
  ln -sfn "${ARKET_NATIVE_NODE_MODULES:-$modules}" "$source_dir/node_modules"
  npm run check:trade-consent
  bash scripts/build-exit.sh
  local backup_auth_relays
  backup_auth_relays=$(node -p 'JSON.stringify(require("./.local/native-service.json").backupAuthRelays ?? {})')
  local identity
  identity=$(node -p 'const {network,coordinator,service,treasuryDescriptor,relays}=require("./.local/native-service.json"); JSON.stringify({network,coordinator,service,treasuryDescriptor,relays})')
  ARKET_NATIVE_IDENTITY="$identity" ARKET_NATIVE_BACKUP_AUTH_RELAYS="$backup_auth_relays" ./node_modules/.bin/vite build --mode native --config web/vite.config.ts --outDir "$source_dir/.local/native-web"
  install -m 644 .local/native-service.json .local/native-web/service.json
  install -m 644 LICENSE .local/native-web/licenses/AGPL-3.0-only.txt
  node scripts/package-js-notices.mjs .local/native-web/licenses/JS-NOTICES.txt
  test -s .local/native-web/exit-verify.wasm
  test -s .local/native-web/wasm_exec.js
  test ! -e .local/native-web/trade-lab.html
  node scripts/native-icons.mjs desktop native/icons
}

verify_coordinated_descriptor() {
  if [[ -n "${ARKET_NATIVE_OUTPUT_DIR:-}" ]]; then
    cmp -- "$1" "$2/.local/native-web/service.json"
  fi
}

# Drop private Rust symbols only for packaged Linux and Android builds.
build_native_release() {
  CARGO_PROFILE_RELEASE_STRIP=symbols "$@"
}

# Rust embeds paths from file!() in release binaries, including Cargo's registry.
native_path_flags() {
  node -e '
    const paths = [process.cwd(), process.argv[1], process.argv[2]];
    console.log(JSON.stringify(paths.map((path, i) =>
      "--remap-path-prefix=" + path + "=" + [".", "cargo", "target"][i])));
  ' "${CARGO_HOME:-$HOME/.cargo}" "${CARGO_TARGET_DIR:-$PWD/native/target}"
}

# A separately compiled Arti can come from another build root.
verify_native_paths() {
  local file=$1 source=$2
  [[ -f "$file" && -r "$file" ]] || { echo "Cannot read ${file##*/}." >&2; return 1; }
  if LC_ALL=C grep -aFq -e "${CARGO_HOME:-$HOME/.cargo}/" -e "${CARGO_TARGET_DIR:-$source/native/target}/" \
      -e "$source/" -e '/native-cargo/registry/src/' -e '/.cargo/registry/src/' -e '/android-arti-source/' "$file"; then
    echo "Local Rust build paths remain in ${file##*/}." >&2
    return 1
  fi
}

install_native_arti() {
  cargo install arti --version '=2.7.0' --locked --no-default-features \
    --features tokio,rustls-ring,static-sqlite,compression,onion-service-client,hsc \
    --root tools --target-dir "$HOME/.cache/arket-ci/arti-target" "$@"
}

build_linux_desktop() {
  local flags arti_flags arti_target="$HOME/.cache/arket-ci/arti-target"
  flags=$(native_path_flags) || return
  arti_flags=$(CARGO_TARGET_DIR="$arti_target" native_path_flags) || return
  local cargo=(cargo --config "target.'cfg(target_os = \"linux\")'.rustflags=$flags")
  local profile=(--locked --release --manifest-path native/Cargo.toml)
  (cd native && CARGO_ENCODED_RUSTFLAGS=$(node -p 'JSON.parse(process.argv[1]).join("\x1f")' "$arti_flags") \
    CARGO_PROFILE_RELEASE_STRIP=symbols install_native_arti) || return
  build_native_release "${cargo[@]}" build "${profile[@]}" || return
  build_native_release "${cargo[@]}" test "${profile[@]}" --bins || return
  "${cargo[@]}" test "${profile[@]}" -p arket-onion || return
  local dest="${CARGO_TARGET_DIR:-native/target}/release"
  install -m 755 native/tools/bin/arti "$dest/arti"
  CARGO_TARGET_DIR="$arti_target" verify_native_paths "$dest/arti" "$PWD" || return
  "$dest/arti" --version | grep -F '2.7.0' || return
  verify_native_paths "$dest/arket-desktop" "$PWD" || return
  install -m 755 native/install-links.sh "$dest/install-links.sh"
  install -m 644 native/icons/icon.png "$dest/arket-icon.png"
}
