#!/usr/bin/env bash
# A release can proceed without a device only before the app was launched.
set -euo pipefail
case "$KVM/$DEVICE/$BOOT/$EXERCISE" in
  ready/ready/ready/success)
    echo 'android=passed' >> "$GITHUB_OUTPUT"
    echo 'Android routing passed on the emulator.' >> "$GITHUB_STEP_SUMMARY"
    exit 0 ;;
  ready/download-unavailable//skipped) reason='Android emulator download service unavailable' ;;
  kvm-unavailable///skipped|ready/ready/kvm-unavailable/skipped) reason='KVM acceleration unavailable on the runner' ;;
  *) echo "::error::Incomplete Android route check (kvm=$KVM, device=$DEVICE, boot=$BOOT, exercise=$EXERCISE)"; exit 1 ;;
esac

if [[ "$GITHUB_EVENT_NAME" != release ]]; then
  echo "::error::$reason"
  exit 1
fi
echo "::warning::Android route unavailable — $reason. No device test ran."
echo "**Android route unavailable** — $reason. No device test ran. Release signing remains eligible for verified APKs." >> "$GITHUB_STEP_SUMMARY"
echo 'android=unavailable' >> "$GITHUB_OUTPUT"
