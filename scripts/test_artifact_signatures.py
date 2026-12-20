"""Exercise the artifact action with disposable, offline GnuPG keyrings."""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / ".github/actions/signed-artifact/signatures.py"
SHA = "a" * 40


class UploadPolicy(unittest.TestCase):
    def test_only_signing_action_uses_raw_upload(self):
        github = SCRIPT.parents[2]
        uploads = {p for p in github.rglob("*.y*ml")
                   if re.search(r"""(?i)\buses\s*:\s*["']?actions/upload-artifact@""", p.read_text())}
        self.assertEqual(uploads, {SCRIPT.with_name("action.yml")},
                         "Upload through ./.github/actions/signed-artifact to include .asc files")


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
        binary = b"installer\x00\xff\r\n"
        digest = hashlib.sha256(binary).hexdigest()
        self.files = {self.package: binary, "COMMIT": (SHA + "\n").encode(),
                      "SHA256SUMS": f"{digest}  {self.package}\n".encode()}
        for name, data in self.files.items():
            (self.candidate / name).write_bytes(data)

    def action(self, mode, directory, *args, fail=False, **env):
        result = subprocess.run([sys.executable, "-B", SCRIPT, mode, directory, *args],
                                env={**self.env, **env}, capture_output=True, text=True, timeout=45)
        if fail:
            self.assertNotEqual(result.returncode, 0, mode)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)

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

    def test_signed_stale_manifest_cannot_be_promoted(self):
        (self.candidate / self.package).write_bytes(b"new build with an old checksum")
        self.action("ci", self.candidate)
        self.action("promote", self.candidate, self.output, fail=True)
        self.assertFalse(self.output.exists())

    def test_missing_swapped_or_tampered_files_fail(self):
        self.action("ci", self.candidate)
        signature = self.package + ".asc"
        for name, data in [(self.package, b"tampered"), ("COMMIT", b"wrong commit"),
                           (signature, (self.candidate / "COMMIT.asc").read_bytes()),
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

    def test_release_requires_matching_credentials(self):
        for overrides in ({"GPG_PRIVATE_KEY": ""}, {"GPG_PASSPHRASE": ""},
                          {"GPG_FINGERPRINT": "0" * 40}):
            self.action("release", self.candidate, fail=True, **{**self.release, **overrides})
            self.assertEqual({p.name for p in self.candidate.iterdir()}, set(self.files))


if __name__ == "__main__":
    unittest.main()
