#!/usr/bin/env bash
# Optional per-user integration for the portable Linux distribution.
set -euo pipefail
id=org.arket.wallet
name=Arket
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
apps="${XDG_DATA_HOME:-"$HOME/.local/share"}/applications"
entry="$apps/$id.desktop"
case "${1:-install}" in
  remove) rm -f -- "$entry" ;;
  install)
    [[ -x "$dir/arket-desktop" && -x "$dir/arti" && -f "$dir/arket-icon.png" ]] || { echo "Keep this script next to Arket, Arti and the icon." >&2; exit 1; }
    # Keep the Exec field a single literal path, followed only by the URI.
    case "$dir" in *['"\$`%']*|*$'\n'*|*$'\r'*|*$'\t'*) echo "Move Arket to a folder without special characters first." >&2; exit 1;; esac
    mkdir -p -- "$apps"
    tmp=$(mktemp "$apps/.arket-XXXXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    cat >"$tmp" <<EOF
[Desktop Entry]
Type=Application
Name=$name
Exec="$dir/arket-desktop" %u
Icon=$dir/arket-icon.png
Terminal=false
Categories=Finance;Office;
MimeType=x-scheme-handler/bitcoin;x-scheme-handler/lightning;x-scheme-handler/ark;x-scheme-handler/arket-trade;
EOF
    mv -fT -- "$tmp" "$entry"
    ;;
  *) echo "Usage: $0 [install|remove]" >&2; exit 2 ;;
esac
if command -v update-desktop-database >/dev/null;then update-desktop-database "$apps";fi
