"""Exercise the GitHub release path with real GPG and an offline gh transport."""
import hashlib
import json
from contextlib import nullcontext
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".github/actions/signed-artifact"))
import releases
import signatures


class ReleaseAssets(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.signer = cls.enterClassContext(signatures.ci_signer())

    def setUp(self):
        self.base = "repos/owner/project/releases"
        self.release = {"id": 42, "draft": False, "prerelease": True}
        self.assets = {}
        self.uploads = []
        self.downloads = []
        self.corrupt_upload = False
        self.enterContext(patch.object(releases, "run", self.gh))
        self.enterContext(patch.object(signatures, "release_signer", return_value=nullcontext(self.signer)))

    def run_job(self, target="42"):
        with patch.dict("os.environ", GITHUB_REPOSITORY="owner/project", GH_TOKEN="fixture",
                        GPG_PRIVATE_KEY="private", GPG_PASSPHRASE="secret"):
            releases.main(target)

    def add(self, name, data):
        asset = {"id": len(self.assets) + 1, "name": name, "size": len(data),
                 "state": "uploaded", "digest": "sha256:" + hashlib.sha256(data).hexdigest()}
        self.assets[asset["id"]] = (asset, data)
        return asset

    def gh(self, command, *, check, env, stdout):
        self.assertEqual(command[:2], ["gh", "api"])
        self.assertTrue(check)
        self.assertEqual(set(env), {"PATH", "HOME", "GH_TOKEN"})
        endpoint, *args = command[2:]
        if endpoint.endswith("?per_page=100"):
            self.assertEqual(args, ["--paginate", "--slurp"])
            if endpoint == self.base + "?per_page=100":
                result = [[{"id": 11, "draft": True}], [self.release]]
            else:
                self.assertEqual(endpoint, self.base + "/42/assets?per_page=100")
                result = [[asset] for asset, _ in self.assets.values()]
        elif endpoint == self.base + "/42":
            result = self.release
        elif endpoint.startswith(self.base + "/assets/"):
            self.assertIn("Accept: application/octet-stream", args)
            asset, data = self.assets[int(endpoint.split("/")[-1])]
            self.downloads.append(asset["name"])
            stdout.write(data)
            return
        else:
            self.assertEqual(endpoint.split("?")[0], f"https://uploads.github.com/{self.base}/42/assets")
            self.assertIn("POST", args)
            name, = parse_qs(urlsplit(endpoint).query)["name"]
            self.uploads.append(name)
            data = Path(args[args.index("--input") + 1]).read_bytes()
            self.assertTrue(data.startswith(b"-----BEGIN PGP SIGNATURE-----"))
            result = self.add(name, b"broken" if self.corrupt_upload else data)
        return subprocess.CompletedProcess(command, 0, json.dumps(result).encode())

    def test_published_prerelease_and_late_assets(self):
        name = "Arket Mainnet +1&2.dmg"
        self.add(name, b"\0\x80\xff")
        self.run_job()
        self.assertEqual(self.downloads, [name, name + ".asc"])
        self.run_job("missing")
        self.assertEqual(len(self.downloads), 2)
        self.add("SHA256SUMS", b"more bytes")
        self.run_job("missing")
        self.release["prerelease"] = False
        self.run_job()
        self.assertEqual(self.uploads, [name + ".asc", "SHA256SUMS.asc"])
        self.assertEqual(len(self.downloads), 10)

    def test_invalid_existing_signature_blocks_new_uploads(self):
        self.add("missing", b"new")
        self.add("old", b"previous")
        self.add("old.asc", b"invalid")
        with self.assertRaises(ValueError):
            self.run_job()
        self.assertEqual(self.uploads, [])

    def test_broken_older_release_does_not_block_other_releases(self):
        older = {"id": 41, "draft": False, "immutable": True}
        pages = releases.GitHub.pages

        def multiple(client, endpoint):
            if endpoint == self.base:
                return [older, self.release]
            if endpoint == self.base + "/41/assets":
                return [{"name": "old", "state": "uploaded"}]
            return pages(client, endpoint)

        self.add("binary", b"payload")
        with patch.object(releases.GitHub, "pages", multiple), self.assertRaises(ExceptionGroup):
            self.run_job("missing")
        self.assertEqual(self.uploads, ["binary.asc"])

    def test_corrupt_remote_signature_fails_verification(self):
        self.add("binary", b"payload")
        self.corrupt_upload = True
        with self.assertRaises(ValueError):
            self.run_job()

    def test_immutable_release_must_be_signed_as_draft(self):
        self.add("binary", b"payload")
        self.release["immutable"] = True
        with self.assertRaisesRegex(ValueError, "immutable"):
            self.run_job()
        self.assertEqual(self.uploads, [])
        self.release.update(immutable=False, draft=True)
        self.run_job()
        self.assertEqual(self.uploads, ["binary.asc"])

    def test_rejects_invalid_asset_inventory(self):
        for name in ["../payload", "bad\\name", "bad\nname", "missing.asc", "bad.ASC"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.assets.clear()
                self.add(name, b"payload")
                self.run_job()
        self.assertEqual(self.uploads, [])


if __name__ == "__main__":
    unittest.main()
