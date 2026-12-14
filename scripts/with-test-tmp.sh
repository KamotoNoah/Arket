#!/usr/bin/env bash
# Give Unix sockets a short path while keeping test output on the artifact volume.
set -euo pipefail
work=$(mktemp -d "$1/run.XXXXXXXX")
shift
short=''
cleanup() {
  if [[ -n "$short" ]]; then rm -rf -- "$short"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
short=$(mktemp -d /tmp/arket.XXXXXXXX)
ln -s "$work" "$short/t"
TMPDIR="$short/t" bash "$@"
