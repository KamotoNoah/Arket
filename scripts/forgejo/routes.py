"""Run the native workflow's portable checks, optionally followed by real Android."""


def find_step(job, name):
    matches = [step for step in job["steps"] if step.get("name") == name]
    if len(matches) != 1:
        raise ValueError(f"Expected one step named {name!r}")
    return matches[0]


def use_installed_tools(step, *commands):
    """Drop just the host installation commands from a GitHub build step."""
    lines = step["run"].replace("\\\n", " ").splitlines(keepends=True)
    for command in commands:
        matches = [line for line in lines if line.startswith(command)]
        if len(matches) != 1:
            raise ValueError(f"Review native provisioning for {command!r}")
        lines.remove(matches[0])
    step["run"] = '[[ "$GITHUB_EVENT_NAME" == push ]] || exit 1\n' + "".join(lines)


def route_job(jobs, emulator):
    job = jobs["route"]
    steps = job["steps"]

    verifier = find_step(job, "Test the verifier and worker failure cases")
    if not emulator:
        # These tests drive the TLS/SOCKS server and JS workers on Linux.
        # Do not report a passing Android matrix entry without a device.
        return {
            "name": "Route verifier and workers",
            "runs-on": "ubuntu-24.04",
            "defaults": job["defaults"],
            "timeout-minutes": job["timeout-minutes"],
            "steps": [steps[0], verifier],
        }

    job["strategy"]["matrix"]["platform"] = ["android"]
    # The prepared VM owns its toolchains, KVM permissions and trust store.
    # Keep the workflow's version selection, build and device checks.
    steps[:] = [
        step
        for step in steps
        if step.get("if")
        not in {
            "runner.os == 'macOS'",
            "matrix.platform == 'ios'",
            "matrix.platform == 'windows' || matrix.platform == 'macos'",
            "failure() && matrix.platform == 'ios' && env.SIMULATOR != ''",
            "always() && matrix.platform == 'windows'",
        }
    ]
    rust = find_step(job, "Install Rust for the wallet shell")
    build = find_step(job, "Build Android emulator wallet shell")
    use_installed_tools(rust, "rustup toolchain install ")
    use_installed_tools(
        build, "sudo apt-get update", "sudo apt-get install ", "rustup target add "
    )

    build["run"] = r"""[[ -r /dev/kvm && -w /dev/kvm ]] ||
  { echo "Android routes require access to /dev/kvm" >&2; exit 1; }
[[ -x "$ANDROID_HOME/emulator/emulator" && -d "$ANDROID_HOME/${ROUTE_IMAGE//;/\/}" ]] ||
  { echo "Install the Android emulator and $ROUTE_IMAGE first" >&2; exit 1; }
command -v rsvg-convert
""" + build["run"]

    # The preflight above is mandatory on a provisioned worker. No SDK
    # downloads or release-only exceptions are available here.
    steps[:] = [step for step in steps if step.get("uses") != "./.github/actions/android-sdk"]
    # The local runner must already have access. Never try to grant it here.
    find_step(job, "Check Android KVM access")["run"] = "python3 native/tests/route/android-kvm.py"
    boot = find_step(job, "Boot Android emulator and install test APK")
    boot["if"] = "steps.kvm.outputs.status == 'ready'"
    find_step(job, "Record Android route result")["env"]["DEVICE"] = "ready"

    # Every adb call, including server.py's reverse removal, must target only
    # the disposable AVD. Refuse to reuse a running emulator on the same port.
    job["env"]["ANDROID_SERIAL"] = "emulator-5554"
    boot["run"] = """devices=$(adb devices)
if grep -q "^${ANDROID_SERIAL}[[:space:]]" <<< "$devices"; then
  echo "$ANDROID_SERIAL is already in use" >&2
  exit 1
fi
""" + boot["run"]
    for marker, local in (
        ("-avd route ", '-avd route -port "${ANDROID_SERIAL#emulator-}" '),
        ("emulator=$!", 'emulator=$!\necho "$emulator" > "$RUNNER_TEMP/route-emulator.pid"'),
    ):
        if boot["run"].count(marker) != 1:
            raise ValueError(f"Review the native-routes.yml emulator command containing {marker!r}")
        boot["run"] = boot["run"].replace(marker, local)
    find_step(job, "Exercise Direct, interrupt SOCKS, and observe both transports")
    report = find_step(job, "Report Android startup errors")
    report["run"] = '[[ -f "$RUNNER_TEMP/route-emulator.pid" ]] || exit 0\n' + report["run"]
    steps.append(
        {
            "name": "Stop the route emulator",
            "if": "always()",
            "run": """if [[ -f "$RUNNER_TEMP/route-emulator.pid" ]]; then
  kill "$(cat "$RUNNER_TEMP/route-emulator.pid")" 2>/dev/null || true
fi""",
        }
    )
    return job
