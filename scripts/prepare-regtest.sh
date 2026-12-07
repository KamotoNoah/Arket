#!/usr/bin/env bash
# Print the path of a verified Bitcoin Core installation for isolated release tests.
set -euo pipefail
root=$(node scripts/artifact-root.mjs)
case "$(uname -sm)" in
  'Linux x86_64') arch=x86_64; digest=1fd58d0ae94b8a9e21bbaeab7d53395a44976e82bd5492b0a894826c135f9009 ;;
  'Linux aarch64') arch=aarch64; digest=f88f72a3c5bf526581aae573be8c1f62133eaecfe3d34646c9ffca7b79dfdc7a ;;
  *) echo 'Qualification requires Linux x86_64 or aarch64.' >&2; exit 1 ;;
esac
tools="$root/toolchains"
mkdir -p "$tools"
archive="bitcoin-29.2-$arch-linux-gnu.tar.gz"
exec 9>"$tools/$archive.lock"
flock 9
stage=$(mktemp -d "$tools/.bitcoin.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ ! -f "$tools/$archive" ]]; then
  curl -fsSL --retry 2 "https://bitcoincore.org/bin/bitcoin-core-29.2/$archive" -o "$stage/$archive"
  (cd "$stage" && echo "$digest  $archive" | sha256sum --check --status)
  mv "$stage/$archive" "$tools/$archive"
fi
(cd "$tools" && echo "$digest  $archive" | sha256sum --check --status)
tar -xzf "$tools/$archive" -C "$stage" bitcoin-29.2/bin/{bitcoin-cli,bitcoind}
destination="$tools/bitcoin-29.2-$arch/bin"
mkdir -p "$destination"
for binary in bitcoin-cli bitcoind; do mv -fT "$stage/bitcoin-29.2/bin/$binary" "$destination/$binary"; done
echo "$destination/bitcoind"
