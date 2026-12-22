"""Exercise the artifact action with disposable, offline GnuPG keyrings."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / ".github/actions/signed-artifact/signatures.py"
sys.path.insert(0, str(SCRIPT.parent))
import signatures

SHA = "a" * 40


class UploadPolicy(unittest.TestCase):
    def test_only_signing_action_uses_raw_upload(self):
        github = SCRIPT.parents[2]
        uploads = {p for p in github.rglob("*.y*ml")
                   if re.search(r"""(?i)\buses\s*:\s*["']?actions/upload-artifact@""", p.read_text())}
        self.assertEqual(uploads, {SCRIPT.with_name("action.yml")},
                         "Upload through ./.github/actions/signed-artifact to include .asc files")


class ToolSelection(unittest.TestCase):
    def test_windows_uses_only_the_selected_native_tools(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "Program Files" / "GnuPG" / "bin"
            directory.mkdir(parents=True)
            with patch.object(sys, "platform", "win32"), patch.dict(os.environ, ARKET_GNUPG_BIN=str(directory)):
                for name in ("gpg", "gpgconf"):
                    with self.assertRaisesRegex(ValueError, name + ".exe"):
                        signatures.gpg_tool(name)
                    tool = directory / (name + ".exe")
                    tool.touch()
                    self.assertEqual(signatures.gpg_tool(name), str(tool))


class ArtifactSignatures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        # Neither the test nor its child processes can inherit a real signing key.
        cls.env = {"PATH": os.environ["PATH"], "HOME": temp.name, "GNUPGHOME": temp.name,
                   "GITHUB_SHA": SHA, "TARGET_PLATFORM": "windows", "TARGET_NETWORK": "mainnet"}
        cls.addClassCleanup(subprocess.run, ["gpgconf", "--kill", "gpg-agent"], env=cls.env, check=True)
        password = "disposable test passphrase"

        def gpg(*args):
            return subprocess.run(
                ["gpg", "--no-options", "--batch", "--no-tty", "--no-auto-key-retrieve",
                 "--pinentry-mode", "loopback", "--passphrase-fd", "0", *args],
                env=cls.env, input=password + "\n", text=True, stdout=subprocess.PIPE, check=True,
            ).stdout

        # A certification-only primary forces signing with its protected subkey.
        gpg("--quick-generate-key", "Fixture <fixture@example.invalid>", "ed25519", "cert", "1d")
        listing = gpg("--with-colons", "--list-keys")
        cls.fpr = next(row.split(":")[9] for row in listing.splitlines() if row.startswith("fpr:"))
        gpg("--quick-add-key", cls.fpr, "ed25519", "sign", "1d")
        cls.release = {"GPG_PRIVATE_KEY": gpg("--armor", "--export-secret-keys", cls.fpr),
                       "GPG_PASSPHRASE": password, "GPG_FINGERPRINT": cls.fpr}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.candidate = Path(temp.name) / "candidate"
        self.candidate.mkdir()
        self.output = Path(temp.name) / "release"
        self.package = "mainnet-Arket Mainnet_0.1.0_x64-setup.exe"
        binary = b"installer\x00\xff\r\n\x1aend"
        self.files = {self.package: binary, "COMMIT": (SHA + "\n").encode()}
        self.write_manifest({
            "schema": 1, "commit": SHA, "platform": "windows", "network": "mainnet",
            "target": "x86_64-pc-windows-msvc", "package": self.package,
            "sha256": hashlib.sha256(binary).hexdigest(),
            "tools": dict.fromkeys(("node", "npm", "go", "tinygo", "librsvg", "rustc", "cargo"), "1.2.3"),
            "inputs": dict.fromkeys(("assets.tgz", "package-lock.json", "server/go.sum", "server/go.mod",
                                     "native/Cargo.lock", "native/cli/package-lock.json"), "c" * 64),
        })

    def write_manifest(self, metadata):
        self.files["BUILD.json"] = (json.dumps(metadata, sort_keys=True, indent=2) + "\n").encode()
        self.files["SHA256SUMS"] = "".join(
            f"{hashlib.sha256(self.files[name]).hexdigest()}  {name}\n"
            for name in (self.package, "BUILD.json")
        ).encode()
        for name, data in self.files.items():
            (self.candidate / name).write_bytes(data)

    def action(self, mode, directory, *args, fail=False, cwd=None, **env):
        result = subprocess.run([sys.executable, "-B", SCRIPT, mode, directory, *args],
                                cwd=cwd, env={**self.env, **env}, capture_output=True, text=True, timeout=45)
        if fail:
            self.assertNotEqual(result.returncode, 0, mode)
            self.assertNotIn("Traceback", result.stderr)
            self.assertIn(platform.system(), result.stderr)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def test_verify_keeps_host_paths_out_of_gpg_arguments(self):
        self.action("ci", self.candidate.name, cwd=self.candidate.parent)
        # Model a GPG build that cannot interpret the host's absolute paths.
        # The real tool still imports the key and verifies each signed byte.
        run = subprocess.run
        homes = set()

        def isolated_gpg(command, **kwargs):
            self.assertEqual(Path(command[0]).stem, "gpg")
            self.assertFalse(any(Path(arg).is_absolute() for arg in command[1:]))
            self.assertIn("--no-autostart", command)
            self.assertEqual(command[command.index("--homedir") + 1], ".")
            homes.add(kwargs["cwd"])
            return run(command, **kwargs)

        root = self.candidate.parent / "Runner Name~1"
        root.mkdir()
        with (patch.dict(os.environ, self.env, clear=True),
              patch.object(tempfile, "tempdir", str(root)),
              patch.object(subprocess, "run", isolated_gpg)):
            payloads = signatures.verify_directory(self.candidate)
            self.assertEqual({p.name for p in payloads}, set(self.files))
        self.assertEqual(len(homes), 1)
        self.assertEqual(next(iter(homes)).parent, root)
        self.assertEqual(list(root.iterdir()), [])

    def test_missing_gpg_or_unusable_keyring_stops_verification(self):
        self.action("ci", self.candidate)
        missing = self.action("verify-ci", self.candidate, fail=True, PATH="")
        self.assertIn("gpg executable", missing.stderr)
        broken = self.candidate.parent / ("gpg.exe" if sys.platform == "win32" else "gpg")
        broken.write_bytes(b"invalid executable")
        broken.chmod(0o700)
        unusable = self.action("verify-ci", self.candidate, fail=True, PATH=str(broken.parent))
        self.assertIn("Cannot run gpg", unusable.stderr)
        (self.candidate / "CI-KEY.gpg").write_bytes(b"invalid key")
        unusable = self.action("verify-ci", self.candidate, fail=True)
        self.assertIn("writable isolated keyring", unusable.stderr)

    def test_multiple_primary_keys_are_rejected(self):
        self.action("ci", self.candidate)
        self.output.mkdir()
        (self.output / "file").write_bytes(b"another artifact")
        self.action("ci", self.output)
        key = self.candidate / "CI-KEY.gpg"
        key.write_bytes(key.read_bytes() + (self.output / key.name).read_bytes())
        error = self.action("verify-ci", self.candidate, fail=True)
        self.assertIn("exactly one primary GPG key", error.stderr)

    def check_pairs(self, directory, key):
        names = set(self.files) | {key}
        self.assertEqual({p.name for p in directory.iterdir()}, names | {n + ".asc" for n in names})
        for name in names:
            signature = directory / (name + ".asc")
            self.assertTrue(signature.read_bytes().startswith(b"-----BEGIN PGP SIGNATURE-----"))
            subprocess.run(["gpgv", "--keyring", directory / key, signature, directory / name],
                           env=self.env, check=True, capture_output=True)

    def test_promote_and_sign_final_bytes(self):
        self.action("ci", self.candidate)
        self.action("verify-ci", self.candidate)
        self.check_pairs(self.candidate, "CI-KEY.gpg")
        for mismatch in ({"GITHUB_SHA": "b" * 40}, {"TARGET_NETWORK": "mutinynet"},
                         {"TARGET_PLATFORM": "ios"}):
            self.action("promote", self.candidate, self.output, fail=True, **mismatch)
            self.assertFalse(self.output.exists())
        self.action("promote", self.candidate, self.output)
        self.assertEqual({p.name: p.read_bytes() for p in self.output.iterdir()}, self.files)
        self.action("release", self.output, **self.release)
        self.check_pairs(self.output, "RELEASE-KEY.gpg")
        self.action("verify", self.output, self.fpr)
        self.action("verify", self.output, "0" * 40, fail=True)
        self.action("verify-ci", self.output, fail=True)
        # A valid disposable signature for these exact bytes is not a release signature.
        sidecar = self.package + ".asc"
        (self.output / sidecar).write_bytes((self.candidate / sidecar).read_bytes())
        self.action("verify", self.output, self.fpr, fail=True)

    def assert_signed_candidate_rejected(self):
        self.action("ci", self.candidate)
        self.action("verify-ci", self.candidate)
        self.action("promote", self.candidate, self.output, fail=True)
        self.assertFalse(self.output.exists())

    def test_signed_stale_package_checksum_cannot_be_promoted(self):
        (self.candidate / self.package).write_bytes(b"new build with an old checksum")
        self.assert_signed_candidate_rejected()

    def test_signed_manifest_for_another_package_cannot_be_promoted(self):
        metadata = json.loads(self.files["BUILD.json"])
        metadata["sha256"] = "b" * 64
        self.write_manifest(metadata)  # Both hashes in SHA256SUMS are correct.
        self.assert_signed_candidate_rejected()

    def test_signed_manifest_with_a_host_path_cannot_be_promoted(self):
        metadata = json.loads(self.files["BUILD.json"])
        metadata["tools"]["rustc"] = "1.97.0 (/private/toolchain)"
        self.write_manifest(metadata)
        self.assert_signed_candidate_rejected()

    def test_signed_stale_manifest_checksum_cannot_be_promoted(self):
        stale = self.files["SHA256SUMS"].splitlines(keepends=True)[0] + b"0" * 64 + b"  BUILD.json\n"
        (self.candidate / "SHA256SUMS").write_bytes(stale)
        self.assert_signed_candidate_rejected()

    def test_signed_package_without_manifest_cannot_be_promoted(self):
        (self.candidate / "BUILD.json").unlink()
        (self.candidate / "SHA256SUMS").write_bytes(self.files["SHA256SUMS"].splitlines(keepends=True)[0])
        self.assert_signed_candidate_rejected()

    def test_missing_swapped_or_tampered_files_fail(self):
        self.action("ci", self.candidate)
        signature = self.package + ".asc"
        for name, data in [(self.package, b"tampered"), ("COMMIT", b"wrong commit"),
                           (signature, (self.candidate / "COMMIT.asc").read_bytes()),
                           ("BUILD.json", b"{}"), ("BUILD.json.asc", None),
                           (signature, None), ("SHA256SUMS.asc", None)]:
            with self.subTest(name=name, missing=data is None):
                path = self.candidate / name
                original = path.read_bytes()
                if data is None:
                    path.unlink()
                else:
                    path.write_bytes(data)
                self.action("verify-ci", self.candidate, fail=True)
                path.write_bytes(original)

    def test_release_reports_each_unset_or_empty_input(self):
        for name in self.release:
            for state in ("unset", "empty"):
                with self.subTest(name=name, state=state):
                    credentials = self.release.copy()
                    if state == "unset":
                        del credentials[name]
                    else:
                        credentials[name] = ""
                    result = self.action("release", self.candidate, fail=True, **credentials)
                    self.assertIn(f"{name} is {state}", result.stderr)
                    self.assertIn("release-signing", result.stderr)
                    for other in self.release.keys() - {name}:
                        self.assertNotIn(other, result.stderr)
                    self.assertNotIn("PRIVATE KEY BLOCK", result.stdout + result.stderr)
                    self.assertNotIn(self.release["GPG_PASSPHRASE"], result.stdout + result.stderr)
                    self.assertEqual({p.name for p in self.candidate.iterdir()}, set(self.files))

    def test_release_rejects_invalid_keys_without_quoting_them(self):
        malformed = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nprivate-fixture-line\n"
        for overrides, reason in (({"GPG_PRIVATE_KEY": malformed}, "Could not import GPG_PRIVATE_KEY"),
                                  ({"GPG_FINGERPRINT": "0" * 40}, "does not match GPG_FINGERPRINT")):
            result = self.action("release", self.candidate, fail=True, **{**self.release, **overrides})
            self.assertIn(reason, result.stderr)
            self.assertNotIn("private-fixture-line", result.stdout + result.stderr)
            self.assertNotIn(self.release["GPG_PASSPHRASE"], result.stdout + result.stderr)
            self.assertEqual({p.name for p in self.candidate.iterdir()}, set(self.files))

    def test_release_credentials_do_not_reach_child_environments(self):
        run = subprocess.run

        def check_child(command, **kwargs):
            self.assertTrue(self.release.keys().isdisjoint(kwargs.get("env", os.environ)))
            return run(command, **kwargs)

        with (patch.dict(os.environ, self.env | self.release, clear=True),
              patch.object(subprocess, "run", check_child),
              signatures.release_signer() as signer):
            self.assertEqual(signer.fingerprint, self.fpr)


if __name__ == "__main__":
    unittest.main()
