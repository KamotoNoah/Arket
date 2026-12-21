#!/usr/bin/env bash
# Install in a worker's private tool directory without root or a registration token.
set -euo pipefail
[[ $# == 1 && $(uname -sm) == 'Linux x86_64' ]] || {
  echo 'Usage on Linux x86_64: scripts/forgejo/install-runner.sh BIN_DIRECTORY' >&2
  exit 2
}
version=12.13.3
primary=EB114F5E6C0DC2BCDD183550A4B61A2DC5923710
url="https://code.forgejo.org/forgejo/runner/releases/download/v$version/forgejo-runner-$version-linux-amd64"
mkdir -p "$1"
dest=$(realpath "$1")
work=$(mktemp -d "$dest/.install-runner.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
fetch() {
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 --retry 2 "$1" -o "$2"
}
fetch "$url.xz" runner.xz
fetch "$url.xz.asc" runner.xz.asc
echo '27c0e3316610529056bf77527286182ac4224cd07e413222d99e975e6f86c4cc  runner.xz' | sha256sum --check -
fetch "https://keys.openpgp.org/vks/v1/by-fingerprint/$primary" signer.asc
gpg --homedir "$work" --batch --dearmor -o signer.gpg signer.asc
gpgv --homedir "$work" --keyring ./signer.gpg --status-fd 1 runner.xz.asc runner.xz > status
awk -v expected="$primary" '$2=="VALIDSIG" && $NF==expected {valid=1} END {exit !valid}' status
xz -dc runner.xz > forgejo-runner
chmod 755 forgejo-runner
./forgejo-runner --version
mv -T forgejo-runner "$dest/forgejo-runner"
