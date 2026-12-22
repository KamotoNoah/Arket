"""Exercise the standalone plans against the checked-in workflows."""

import errno
import io
import json
import os
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import run
import workflows


def job(phase, offline=False):
    return workflows.workflow(phase, offline)["jobs"][phase]


def shell(phase, offline=False):
    return "\n".join(step.get("run", "") for step in job(phase, offline)["steps"])


class WorkflowTests(unittest.TestCase):
    def test_github_automatic_jobs_and_release_matrices(self):
        definitions = {p.stem: workflows.read(p) for p in workflows.WORKFLOWS.glob("*.y*ml")}
        # PyYAML reads an unquoted 'on' as True.
        events = {name: doc.get("on", doc.get(True)) for name, doc in definitions.items()}
        for event in ("push", "pull_request"):
            self.assertEqual([name for name, triggers in events.items() if event in triggers], ["quick"])
        quick = definitions["quick"]
        self.assertEqual(list(quick["jobs"]), ["quick"])
        self.assertNotIn("strategy", quick["jobs"]["quick"])
        self.assertTrue(quick["concurrency"]["cancel-in-progress"])
        self.assertIn("github.ref", quick["concurrency"]["group"])

        self.assertEqual(events["native"]["release"]["types"], ["published"])
        for name in ("checks", "native-routes"):
            self.assertEqual(set(events[name]), {"workflow_call", "workflow_dispatch"})
        native = definitions["native"]["jobs"]
        self.assertEqual(native["qualify"]["uses"], "./.github/workflows/checks.yml")
        self.assertEqual(native["routes"]["uses"], "./.github/workflows/native-routes.yml")
        self.assertIn("qualify", native["assets"]["needs"])
        packages = native["packages"]
        self.assertEqual(set(packages["needs"]), {"validate-platform", "assets"})
        self.assertNotIn("if", packages)
        self.assertNotIn("routes", json.dumps(packages))
        self.assertEqual(packages["strategy"]["matrix"], "${{ fromJSON(needs.validate-platform.outputs.packages) }}")
        self.assertEqual(packages["with"]["platform"], "${{ matrix.platform }}")
        self.assertEqual(packages["uses"], "./.github/workflows/native-package.yml")
        self.assertFalse(packages["strategy"]["fail-fast"])
        self.assertEqual(packages["with"]["network"], "${{ matrix.network }}")
        for secret in ("GPG_PRIVATE_KEY", "GPG_PASSPHRASE"):
            self.assertEqual(packages["secrets"][secret], "${{ secrets." + secret + " }}")
        routes = definitions["native-routes"]["jobs"]["route"]
        self.assertIn("vars.ENABLE_APPLE_BUILDS == 'true'", routes["strategy"]["matrix"]["platform"])

    def test_android_release_gates_each_signer_on_its_own_build_and_the_emulator(self):
        native = workflows.jobs("native")
        self.assertEqual(set(native["assets"]["needs"]), {"validate-platform", "qualify"})
        for network in ("mainnet", "mutinynet"):
            build = native[f"android-{network}"]
            self.assertEqual(build["needs"], "assets")
            self.assertEqual(build["if"], "github.event_name == 'release'")
            self.assertEqual(build["uses"], "./.github/workflows/native-build.yml")
            self.assertEqual(build["with"], {"platform": "android", "network": network})
            self.assertNotIn("secrets", build)
            self.assertNotIn("permissions", build)
            signer = native[f"sign-{network}"]
            self.assertEqual(set(signer["needs"]), {f"android-{network}", "routes"})
            self.assertEqual(signer["if"], "github.event_name == 'release' && needs.routes.result == 'success' && "
                             "(needs.routes.outputs.android == 'passed' || needs.routes.outputs.android == 'unavailable') "
                             f"&& needs.android-{network}.result == 'success'")
            self.assertEqual(signer["uses"], "./.github/workflows/native-sign.yml")
            self.assertEqual(signer["with"], build["with"])
            self.assertEqual(signer["permissions"], {"contents": "write"})
            for secret in ("GPG_PRIVATE_KEY", "GPG_PASSPHRASE", "ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD"):
                self.assertEqual(signer["secrets"][secret], "${{ secrets." + secret + " }}")

    def test_android_kvm_requires_vm_creation_and_propagates_unexpected_errors(self):
        probe = runpy.run_path("native/tests/route/android-kvm.py")["probe"]
        with patch("builtins.open"), patch("fcntl.ioctl", side_effect=[12, 42]), patch("os.close") as close:
            self.assertIsNone(probe())
            close.assert_called_once_with(42)
        with patch("builtins.open", side_effect=FileNotFoundError(errno.ENOENT, "missing")):
            self.assertEqual(probe(), "missing")
        with patch("builtins.open"), patch("fcntl.ioctl", side_effect=[12, PermissionError(errno.EPERM, "denied")]):
            self.assertEqual(probe(), "denied")
        with patch("builtins.open"), patch("fcntl.ioctl", side_effect=OSError(errno.EIO, "I/O error")):
            with self.assertRaises(OSError):
                probe()

    def test_android_acceleration_probe_does_not_excuse_unknown_emulator_errors(self):
        steps = workflows.jobs("native-routes")["route"]["steps"]
        boot, = [s for s in steps if s.get("id") == "boot"]
        with tempfile.TemporaryDirectory() as tmp:
            emulator = Path(tmp) / "emulator/emulator"
            emulator.parent.mkdir()
            emulator.write_text("""#!/bin/bash
case "$1" in
    -accel-check) echo "$DIAGNOSTIC"; exit "$RC" ;;
    -list-avds) echo route ;;
    -avd) echo "$START_ERROR"; exit 1 ;;
    *) exit 2 ;;
esac
""")
            emulator.chmod(0o755)
            tools = """
avdmanager() {
    mkdir -p "$ANDROID_AVD_HOME/route.avd"
    echo test > "$ANDROID_AVD_HOME/route.avd/config.ini"
    echo test > "$ANDROID_AVD_HOME/route.ini"
}
adb() { return 1; }
sleep() { command sleep 0.01; }
"""
            output = Path(tmp) / "outputs"
            for diagnostic, rc, start, unavailable in (
                ("KVM is not supported", 1, "", True),
                ("This user doesn't have permissions to use KVM (/dev/kvm)", 0, "", True),
                ("Invalid option", 1, "", False),
                ("KVM is installed and usable", 0, "x86_64 emulation currently requires hardware acceleration!", True),
                ("KVM is installed and usable", 0, "GPU crash", False),
            ):
                with self.subTest(diagnostic=diagnostic, start=start):
                    env = dict(ANDROID_HOME=tmp, RUNNER_TEMP=tmp, GITHUB_OUTPUT=str(output), ROUTE_IMAGE="image",
                               DIAGNOSTIC=diagnostic, RC=str(rc), START_ERROR=start)
                    output.write_text("")
                    run = subprocess.run(["bash", "-eo", "pipefail", "-c", tools + boot["run"]],
                                         env=env, capture_output=True, timeout=5)
                    self.assertEqual(run.returncode == 0, unavailable, run.stderr)
                    self.assertEqual(output.read_text().strip(), "status=kvm-unavailable" if unavailable else "")

    def test_android_route_verdict_is_explicit_and_release_only_for_device_outages(self):
        route = workflows.jobs("native-routes")["route"]
        self.assertEqual(route["outputs"]["android"], "${{ steps.verdict.outputs.android }}")
        verdict, = [s for s in route["steps"] if s.get("id") == "verdict"]
        for kvm, device, boot, exercise, expected in (
            ("ready", "ready", "ready", "success", "passed"),
            ("kvm-unavailable", "", "", "skipped", "unavailable"),
            ("ready", "ready", "kvm-unavailable", "skipped", "unavailable"),
            ("ready", "download-unavailable", "", "skipped", "unavailable"),
            ("", "", "", "skipped", None),
            ("kvm-unavailable", "ready", "ready", "success", None),
            ("ready", "ready", "", "skipped", None),
            ("ready", "ready", "kvm-unavailable", "failure", None),
            ("ready", "download-unavailable", "ready", "failure", None),
            ("ready", "ready", "ready", "skipped", None),
            ("ready", "ready", "ready", "failure", None),
            ("ready", "ready", "ready", "cancelled", None),
        ):
            for event in ("release", "workflow_dispatch", "push"):
                with self.subTest(event=event, kvm=kvm, device=device, boot=boot, exercise=exercise), \
                        tempfile.TemporaryDirectory() as tmp:
                    output, summary = Path(tmp) / "output", Path(tmp) / "summary"
                    env = dict(GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(summary), GITHUB_EVENT_NAME=event,
                               KVM=kvm, DEVICE=device, BOOT=boot, EXERCISE=exercise)
                    result = subprocess.run(["bash", "-ec", verdict["run"]], env=env, capture_output=True, text=True)
                    if not expected or (expected == "unavailable" and event != "release"):
                        self.assertNotEqual(result.returncode, 0)
                        self.assertFalse(output.exists())
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(output.read_text().strip(), "android=" + expected)
                        self.assertEqual("::warning::" in result.stdout, expected == "unavailable")
                        self.assertEqual("No device test ran" in summary.read_text(), expected == "unavailable")

    def test_release_summary_distinguishes_blocked_builds_from_withheld_signing(self):
        report = workflows.jobs("native")["not-attempted"]
        self.assertIn("always()", report["if"])
        self.assertEqual(report["permissions"], {})
        with tempfile.TemporaryDirectory() as tmp:
            summary = Path(tmp) / "summary"
            env = dict(GITHUB_STEP_SUMMARY=str(summary), GITHUB_EVENT_NAME="release", PLAN="success",
                       QUALIFICATION="success", ASSETS="success", PACKAGES="success", ROUTES="failure",
                       MAINNET_BUILD="success", MUTINYNET_BUILD="failure", MAINNET_SIGN="skipped",
                       MUTINYNET_SIGN="skipped")
            subprocess.run(["bash", "-ec", report["steps"][0]["run"]], check=True, env=env)
            text = summary.read_text()
            self.assertIn("Android mainnet — Unsigned APK built and checked. Signing and publication withheld.", text)
            self.assertIn("Android route check failure", text)
            self.assertIn("Android mutinynet — Build, verification or transfer ended in failure.", text)
            for invalid in ("", "unexpected"):
                summary.unlink()
                env.update(ROUTES="success", VERDICT=invalid)
                result = subprocess.run(["bash", "-ec", report["steps"][0]["run"]], env=env, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Invalid Android route result", summary.read_text())
            summary.unlink()
            env.update(ROUTES="success", VERDICT="passed", QUALIFICATION="failure", ASSETS="skipped", PACKAGES="skipped",
                       MAINNET_BUILD="skipped", MUTINYNET_BUILD="skipped")
            subprocess.run(["bash", "-ec", report["steps"][0]["run"]], check=True, env=env)
            self.assertIn("Package builds not attempted", summary.read_text())
            self.assertNotIn("Unsigned APK built", summary.read_text())

    def test_qualification_fans_out_into_independent_release_jobs(self):
        for workflow in ("native-build", "native-package", "native-sign"):
            doc = workflows.read(workflows.WORKFLOWS / f"{workflow}.yml")
            events = doc.get("on", doc.get(True))
            self.assertEqual(set(events), {"workflow_call"})
            self.assertEqual(doc["permissions"], {"contents": "read"})
            if workflow == "native-build":
                self.assertNotIn("secrets", events["workflow_call"])
                self.assertNotIn("secrets.", json.dumps(doc))
            else:
                for secret in ("GPG_PRIVATE_KEY", "GPG_PASSPHRASE"):
                    self.assertTrue(events["workflow_call"]["secrets"][secret]["required"])
        wrapper = workflows.jobs("native-package")
        self.assertEqual(wrapper["package"]["uses"], "./.github/workflows/native-build.yml")
        self.assertNotIn("secrets", wrapper["package"])
        self.assertEqual(wrapper["sign"]["needs"], "package")
        self.assertEqual(wrapper["sign"]["uses"], "./.github/workflows/native-sign.yml")
        self.assertEqual(wrapper["sign"]["with"], wrapper["package"]["with"])
        self.assertEqual(wrapper["sign"]["secrets"], workflows.jobs("native")["sign-mainnet"]["secrets"])
        build = workflows.jobs("native-build")
        self.assertNotIn("if", build["package"])
        jobs = workflows.jobs("native-sign")
        for name, stage in {**build, **jobs}.items():
            self.assertGreater(stage["timeout-minutes"], 0)
            self.assertNotIn("strategy", stage)
            if name != "publish":
                self.assertFalse(stage.get("permissions"))
        self.assertEqual(jobs["sign-android"]["if"], "inputs.platform == 'android'")
        signing = jobs["sign-package"]
        self.assertEqual(signing["needs"], "sign-android")
        self.assertEqual(signing["environment"], "release-signing")
        self.assertIn("inputs.platform == 'android' && needs.sign-android.result == 'success'", signing["if"])
        self.assertIn("inputs.platform != 'android' && needs.sign-android.result == 'skipped'", signing["if"])
        publish = jobs["publish"]
        self.assertEqual(publish["needs"], "sign-package")
        self.assertIn("needs.sign-package.result == 'success'", publish["if"])
        self.assertIn("github.event_name == 'release'", publish["if"])
        self.assertEqual(publish["permissions"], {"contents": "write"})
        self.assertNotIn("secrets.", json.dumps(publish))
        self.assertIn("needs.sign-package.outputs.fingerprint", json.dumps(publish))
        self.assertEqual(signing["steps"][-2]["with"]["name"], publish["steps"][1]["with"]["name"])
        report = jobs["report"]
        self.assertEqual(set(report["needs"]), {"sign-android", "sign-package", "publish"})
        self.assertIn("always()", report["if"])
        self.assertNotIn("secrets.", json.dumps(report))

    def test_android_plugin_cache_is_seeded_only_on_default_branch_pushes(self):
        warm, = [s for s in workflows.jobs("quick")["quick"]["steps"]
                 if s.get("uses") == "./.github/actions/android-cache"]
        self.assertEqual(warm["with"], {"variant": "plugins"})
        self.assertIn("github.event_name == 'push'", warm["if"])
        self.assertIn("github.event.repository.default_branch", warm["if"])
        self.assertTrue(warm["continue-on-error"])
        action = workflows.read(workflows.ACTIONS / "android-cache/action.yml")
        restore, seed, save = action["runs"]["steps"]
        self.assertEqual(restore["with"]["lookup-only"], "${{ inputs.variant == 'plugins' }}")
        self.assertIn("steps.restore.outputs.cache-hit != 'true'", seed["if"])
        self.assertIn("--no-daemon -p buildSrc help", seed["run"])
        self.assertEqual(restore["with"]["path"], save["with"]["path"])
        self.assertIn("inputs.variant", restore["with"]["key"])
        self.assertIn("native/cli/package-lock.json", restore["with"]["restore-keys"])

    def test_gradle_downloads_are_saved_after_verification_before_emulator_or_upload(self):
        for workflow, job_id, variant, command in (
            ("native-routes", "route", "route", "bash tests/route/android-build.sh"),
            ("native-build", "package", "package", "bash scripts/native-ci.sh android"),
        ):
            steps = workflows.jobs(workflow)[job_id]["steps"]
            restore, save = [s for s in steps if s.get("uses") == "./.github/actions/android-cache"]
            build, = [s for s in steps if command in s.get("run", "")]
            self.assertEqual(restore["if"], build["if"])
            self.assertEqual(restore["with"], {"variant": variant})
            self.assertLess(steps.index(restore), steps.index(build))
            self.assertLess(steps.index(build), steps.index(save))
            self.assertEqual(save["if"], "steps.gradle.outputs.save-key != ''")
            self.assertEqual(save["with"], {"save-key": "${{ steps.gradle.outputs.save-key }}"})
            if variant == "route":
                kvm, device, boot = [s for s in steps if s.get("id") in ("kvm", "device", "boot")]
                self.assertEqual(kvm["id"], "kvm")
                self.assertLess(steps.index(save), steps.index(kvm))
                self.assertIn("steps.kvm.outputs.status == 'ready'", device["if"])
                self.assertIn("steps.device.outputs.status == 'ready'", boot["if"])

    def test_windows_gpg_setup_is_bounded_and_precedes_verification(self):
        steps = workflows.jobs("native-build")["package"]["steps"]
        prepare, = [s for s in steps if s.get("run") == "./scripts/native-gnupg.ps1"]
        verify, = [s for s in steps if "verify-ci" in s.get("run", "")]
        self.assertEqual(prepare["if"], "runner.os == 'Windows'")
        self.assertLessEqual(prepare["timeout-minutes"], 5)
        self.assertLess(steps.index(prepare), steps.index(verify))
        self.assertNotIn("choco install", json.dumps(steps))

    def test_only_checkout_runs_as_an_action(self):
        for phase in sorted({p for phases in workflows.plan().values() for p in phases}):
            with self.subTest(phase=phase):
                doc = workflows.workflow(phase, False)
                self.assertEqual(doc["on"], ["push"])
                self.assertEqual(list(doc["jobs"]), [phase])
                steps = doc["jobs"][phase]["steps"]
                self.assertRegex(steps[0]["uses"], r"^actions/checkout@[a-f0-9]{40}$")
                self.assertIs(steps[0]["with"]["persist-credentials"], False)
                self.assertTrue(all("run" in step and "uses" not in step for step in steps[1:]))
                self.assertNotRegex(
                    json.dumps(doc),
                    r"secrets\.|github\.token|gh api|sudo |release-signing|signatures.py release",
                )
        for action in (
            {"uses": "third-party/action@v1"},
            {
                "uses": "./.github/actions/signed-artifact",
                "with": {"name": "upload", "directory": "output", "mode": "release"},
            },
        ):
            with self.assertRaises(ValueError):
                workflows.adapt(action, False)

    def test_real_check_commands_and_every_shard(self):
        self.assertIn("npm run package", shell("build"))
        checks = workflows.jobs("checks")
        for phase in ("go", "integration"):
            self.assertEqual(checks[phase]["needs"], "build")
            commands = shell(phase)
            self.assertIn("bash scripts/browser-preview.sh", commands)
            self.assertIn("bash scripts/prepare-regtest.sh", commands)
            self.assertIn(f"./scripts/check.sh --ci-{phase}", commands)
            self.assertEqual(commands.count("./scripts/check.sh"), 1)
        self.assertIn("node scripts/test-web-release.mjs", shell("acceptance"))
        original = checks["playwright"]
        shards = original["strategy"]["matrix"]["shard"]
        phases = [f"playwright-{n}" for n in range(1, len(shards) + 1)]
        self.assertEqual(workflows.plan()["checks"], ["build", "go", "integration", *phases, "acceptance"])
        self.assertEqual([job(p)["strategy"]["matrix"]["shard"] for p in phases], [[s] for s in shards])
        for phase in phases:
            step = job(phase)["steps"][-1]
            self.assertEqual(step, original["steps"][-1])
            self.assertIn('--shard="$SHARD"', step["run"])

    def test_offline_keeps_tests_and_vet_without_online_audits(self):
        for phase, audit, required in (
            ("go", "govulncheck", "go vet ./..."),
            ("integration", "npm audit", "bash scripts/forgejo/cross.sh"),
        ):
            online, offline = shell(phase), shell(phase, True)
            self.assertIn(audit, online)
            self.assertNotIn(audit, offline)
            self.assertIn(required, offline)
            self.assertIn(f"check.sh --ci-{phase}", offline)
            self.assertIn("playwright install", online)
            self.assertNotIn("playwright install", offline)
            self.assertIn("chromium.launch()", offline)
        self.assertIn("node scripts/dependency-watch.mjs", shell("watch"))
        self.assertNotIn("node scripts/dependency-watch.mjs", shell("watch", True))
        self.assertIn("dependency-watch.test.mjs", shell("watch", True))

    def test_package_plans_do_not_read_github_packaging_steps(self):
        # A display-name edit, a new step or a reflowed shell command in
        # native.yml must have no bearing on the local build plan.
        read = workflows.read

        def independent(path):
            self.assertNotEqual(path, workflows.WORKFLOWS / "native.yml")
            return read(path)

        with patch.object(workflows, "read", independent):
            for phase in workflows.plan()["all-platforms"]:
                with self.subTest(phase=phase):
                    job(phase)

    def test_each_package_uses_the_right_verified_wallet_and_signs_its_result(self):
        for network in ("mainnet", "mutinynet"):
            preparation = job(f"assets-{network}")
            self.assertEqual(preparation["strategy"]["matrix"], {"network": [network]})
            assets = preparation["steps"][-1]
            self.assertIn("verify-ci", assets["run"])
            for platform, build in (
                ("linux", "scripts/native-ci.sh linux"),
                ("android", "scripts/native-ci.sh android"),
                ("windows", "scripts/forgejo/windows.sh"),
                ("macos", "scripts/forgejo/apple.sh macos"),
                ("ios", "scripts/forgejo/apple.sh ios"),
            ):
                with self.subTest(network=network, platform=platform):
                    package = job(f"{platform}-{network}")
                    self.assertEqual(
                        package["strategy"]["matrix"], {"network": [network], "platform": [platform]}
                    )
                    self.assertEqual(package["env"], {"TARGET_NETWORK": network, "TARGET_PLATFORM": platform})
                    steps = package["steps"]
                    (restore,) = [s for s in steps if s.get("name") == "Restore and verify"]
                    self.assertEqual(restore["env"]["NAME"], assets["env"]["NAME"])
                    self.assertIn("verify-ci", restore["run"])
                    commands = [s.get("run", "") for s in steps]
                    ordered = ["scripts/native-ci.sh prepare", build]
                    if platform == "android":
                        ordered.append("scripts/forgejo/android.sh")
                    ordered.append("scripts/native-package.py")
                    previous = steps.index(restore)
                    for command in ordered:
                        (index,) = [i for i, line in enumerate(commands) if command in line]
                        self.assertLess(previous, index)
                        previous = index
                    self.assertLess(previous, len(steps) - 1)
                    kind = "candidate" if platform in ("linux", "android") else "portable"
                    self.assertEqual(steps[-1]["env"]["NAME"], kind + "-${{ matrix.network }}-" + platform)
                    self.assertIn("verify-ci", steps[-1]["run"])
                    self.assertNotRegex(
                        "\n".join(commands), r"Start-Process|hdiutil|xcodebuild|sdkmanager |rustup target add"
                    )

    def test_portable_routes_do_not_claim_an_emulator(self):
        portable = shell("routes")
        self.assertIn("native/tests/route/test_server.py", portable)
        self.assertIn("native-route-*.test.mjs", portable)
        self.assertNotIn("adb ", portable)
        self.assertEqual(job("android-route")["strategy"]["matrix"], {"platform": ["android"]})
        android = shell("android-route")
        for cmd in (
            "tests/route/android-build.sh",
            "avdmanager create avd",
            "adb install",
            "route/server.py",
        ):
            self.assertIn(cmd, android)

    def test_cross_uses_linux_chromium_and_no_native_artifacts(self):
        self.assertNotIn("cross", workflows.plan()["all"])
        integration = workflows.jobs("checks")["integration"]
        for offline in (True, False):
            cross = job("cross", offline)
            self.assertEqual(cross["runs-on"], "ubuntu-24.04")
            self.assertNotIn("strategy", cross)
            self.assertIn(cross["steps"][-1], integration["steps"])
            self.assertEqual(shell("integration", offline).count("bash scripts/forgejo/cross.sh"), 1)
            self.assertNotIn("scripts/forgejo/cross.sh", shell("go", offline))
            commands = shell("cross", offline)
            self.assertIn("npm ci", commands)
            self.assertIn("chromium.launch()", commands)
            self.assertEqual("playwright install" in commands, not offline)
            self.assertIn("bash scripts/forgejo/cross.sh", commands)
            self.assertNotIn("signatures.py", commands)

    def test_cross_compilers_are_opt_in(self):
        profiles = workflows.plan()
        manual = workflows.read(Path(".forgejo/workflows/linux.yml"))
        options = manual[True]["workflow_dispatch"]["inputs"]["profile"]["options"]
        self.assertEqual(set(options), set(profiles) - {"fast"})
        self.assertCountEqual(
            profiles["all-platforms"],
            (
                f"{phase}-{network}"
                for network in ("mainnet", "mutinynet")
                for phase in ("assets", "linux", "android", "windows", "macos", "ios")
            ),
        )
        for profile in ("windows", "macos", "ios", "macos-objects", "ios-lib", "ios-swift"):
            self.assertNotIn(profiles[profile][-1], profiles["all"])
        for network in ("mainnet", "mutinynet"):
            obj = shell(f"macobj-{network}", True)
            self.assertIn("scripts/forgejo/macos.sh", obj)
            self.assertNotIn("signatures.py ci ", obj)
        for phase, script in (("ios-lib", "ios-lib"), ("ios-swift", "swift")):
            commands = shell(phase, True)
            self.assertIn(f"scripts/forgejo/{script}.sh", commands)
            self.assertNotRegex(commands, r"signatures.py|xcodebuild|simctl")

    def test_transfer_rejects_tampering_after_a_valid_restore(self):
        upload = job("build")["steps"][-1]
        (restore,) = [s for s in job("go")["steps"] if s.get("name") == "Restore and verify"]
        self.assertIn(restore, job("integration")["steps"])
        self.assertEqual(upload["env"]["NAME"], restore["env"]["NAME"])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "preview").mkdir()
            (root / "preview/package").write_bytes(b"verified bytes")

            def transfer(step, directory):
                env = {
                    "PATH": os.environ["PATH"],
                    "HOME": tmp,
                    "TRANSFER": tmp,
                    "NAME": "artifact",
                    "DIRECTORY": str(root / directory),
                }
                return subprocess.run(
                    ["bash", "-ec", step["run"]],
                    env=env,
                    text=True,
                    capture_output=True,
                    timeout=30,
                    check=False,
                )

            transfer(upload, "preview").check_returncode()
            self.assertTrue((root / "artifact/package.asc").is_file())
            transfer(restore, "good").check_returncode()
            self.assertEqual((root / "good/package").read_bytes(), b"verified bytes")
            (root / "artifact/package").write_bytes(b"tampered")
            bad = transfer(restore, "bad")
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("signature does not match the file", bad.stderr)

    def test_acceptance_requires_complete_current_receipts(self):
        rev = "abc offline"
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / ".passed"
            state.mkdir()
            preview = Path(tmp) / "ci-preview-abc"
            preview.mkdir()
            (preview / "package").write_bytes(b"preview")
            (preview / "package.asc").write_bytes(b"first signature")
            context = run.receipt_context("build", state, rev)
            required = workflows.plan()["checks"][:-1]
            for phase in required:
                (state / phase).write_text(f"{phase} {context}")
            run.check_prerequisites("acceptance", state, rev)
            for phase in required:
                (state / phase).unlink()
                with self.subTest(missing=phase), self.assertRaises(ValueError):
                    run.check_prerequisites("acceptance", state, rev)
                (state / phase).write_text(f"{phase} {context}")
            for stale in ("def offline", "abc online"):
                (state / "playwright-1").write_text("playwright-1 " + context.replace(rev, stale))
                with self.assertRaises(ValueError):
                    run.check_prerequisites("acceptance", state, rev)
            # Another build of the same revision can have identical payloads.
            (preview / "package.asc").write_bytes(b"second signature")
            for phase in ("go", "integration"):
                with self.subTest(stale_build=phase), self.assertRaises(ValueError):
                    run.check_prerequisites(phase, state, rev)
            current = run.receipt_context("build", state, rev)
            for phase in required:
                (state / phase).write_text(f"{phase} {current}")
            for phase in ("go", "integration", "playwright-1"):
                (state / phase).write_text(f"{phase} {context}")
                with self.subTest(stale=phase), self.assertRaises(ValueError):
                    run.check_prerequisites("acceptance", state, rev)
                (state / phase).write_text(f"{phase} {current}")

    def test_native_jobs_require_the_exact_assets_for_their_network(self):
        rev = "abc offline"
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / ".passed"
            state.mkdir()
            for network in ("mainnet", "mutinynet"):
                assets = Path(tmp) / f"native-assets-{network}"
                assets.mkdir()
                (assets / "assets.tgz").write_bytes(b"same archive")
            main = run.receipt_context("assets-mainnet", state, rev)
            (state / "assets-mainnet").write_text(f"assets-mainnet {main}")
            (state / "assets-mutinynet").write_text(f"assets-mutinynet {main}")
            with self.assertRaises(ValueError):
                run.check_prerequisites("linux-mutinynet", state, rev)
            for platform in ("linux", "android", "windows", "macos", "macobj", "ios"):
                self.assertEqual(run.check_prerequisites(f"{platform}-mainnet", state, rev), main)
            (Path(tmp) / "native-assets-mainnet/assets.tgz").write_bytes(b"changed archive")
            for platform in ("linux", "android", "windows", "macos", "macobj", "ios"):
                with self.assertRaises(ValueError):
                    run.check_prerequisites(f"{platform}-mainnet", state, rev)

    def test_exec_drops_credentials_and_requires_real_job_success(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch("subprocess.Popen") as popen,
            patch.dict(os.environ, GH_TOKEN="token", GPG_PRIVATE_KEY="key", SSH_AUTH_SOCK="socket"),
            patch("sys.stdout", new=io.StringIO()),
        ):
            doc = {"jobs": {"go": {"steps": [{"run": "true"}]}}}
            proc = popen.return_value.__enter__.return_value
            proc.wait.return_value = 0

            def result(**fields):
                return json.dumps({"jobID": "go", "msg": "ok", "dryrun": False, **fields})

            success = result(jobResult="success")
            step = result(stage="Main", stepResult="success", stepNumber=0)
            for events in (
                [step, result(jobResult="success", dryrun=True)],
                [step, result(jobID="build", jobResult="success")],
                [success],
            ):
                proc.stdout = events
                with self.assertRaises(RuntimeError):
                    run.execute("go", doc, Path(tmp) / "repo", Path(tmp))
            proc.stdout = [step, success]
            run.execute("go", doc, Path(tmp) / "repo", Path(tmp))
            env = popen.call_args.kwargs["env"]
            self.assertEqual(env["HOME"], str(Path(tmp) / "runner"))
            self.assertIn("HOME=" + os.environ["HOME"], popen.call_args.args[0])
            self.assertFalse({"GH_TOKEN", "GPG_PRIVATE_KEY", "SSH_AUTH_SOCK"} & env.keys())
