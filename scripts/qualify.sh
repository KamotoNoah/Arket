#!/usr/bin/env bash
# Produce an acceptance-tested bundle from exactly the requested commit.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
[[ $# -le 1 ]] || { echo 'Usage: npm run qualify -- [commit]' >&2; exit 2; }
commit=$(git rev-parse --verify --end-of-options "${1:-HEAD}^{commit}")
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node scripts/artifact-root.mjs)
root="$ARKET_ARTIFACTS/qualification"
mkdir -p "$root"
# The browser fixtures bind a fixed loopback port.
exec 9>"$root/run.lock"
flock 9
rm -f -- "$root/$commit"
stage=$(mktemp -d "$root/$commit.XXXXXX")
echo "Qualifying $commit. Run log: $stage/check.log"
cleanup() { git -C "$repo" worktree remove --force "$stage/source"; }
git worktree add --quiet --detach "$stage/source" "$commit"
trap cleanup EXIT
(
  cd "$stage/source"
  # Test the selected checkout with its own fixtures and built assets.
  unset ARKET_TRADE_PROFILE ARKET_WEB_RELEASE ARKET_WEB_PROXY_PREVIEW ARKET_CI_PREVIEW \
    ARKET_TEST_WEB_ROOT ARKET_TEST_CLOCK_OFFSET ARKET_FIXTURE_CLOCK_OFFSET \
    ARKET_UI_REVIEW ARKET_UI_LIGHTNING ARKET_UI_REVIEW_NATIVE_ONLY ARKET_UI_PHONE
  npm audit --omit=dev
  export ARKET_BITCOIND
  ARKET_BITCOIND=$(bash scripts/prepare-regtest.sh)
  npm ci
  ./scripts/check.sh
  git diff --exit-code HEAD --
  cp .local/arket-*.tar.gz{,.sha256} "$stage/"
  cd "$stage"
  sha256sum --check ./*.tar.gz.sha256
) 2>&1 | tee "$stage/check.log"
printf '%s\n' "$commit" > "$stage/COMMIT"
(cd "$stage" && sha256sum COMMIT check.log *.tar.gz > SHA256SUMS)
# Publish only complete runs. A failed run retains its log for diagnosis.
ln -sT "$stage" "$stage.link"
mv -fT "$stage.link" "$root/$commit"
echo "Qualified artifacts: $root/$commit/"
