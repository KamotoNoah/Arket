"""Sign attached GitHub assets or publish one already signed app package."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
from subprocess import PIPE, run
import sys
import tempfile
from urllib.parse import quote

import signatures


class GitHub:
    def __init__(self):
        repo = os.environ["GITHUB_REPOSITORY"]
        if not re.fullmatch(r"[\w-]+/[\w-][\w.-]*", repo):
            raise ValueError("Invalid repository")
        self.repo = f"repos/{repo}"
        self.base = f"{self.repo}/releases"
        # Neither gh nor gpg needs the other program's credentials.
        self.env = {key: os.environ[key] for key in ("HOME", "PATH")}
        self.env["GH_TOKEN"] = os.environ.pop("GH_TOKEN")
        if not self.env["GH_TOKEN"]:
            raise ValueError("Missing GH_TOKEN")

    def api(self, endpoint, *args, out=PIPE):
        result = run(["gh", "api", endpoint, *args], check=True, env=self.env, stdout=out)
        if out == PIPE:
            return json.loads(result.stdout)

    def pages(self, endpoint):
        pages = self.api(endpoint + "?per_page=100", "--paginate", "--slurp")
        return [item for page in pages for item in page]

    def download(self, asset, path):
        url = f"{self.base}/assets/{int(asset['id'])}"
        with path.open("wb") as stream:
            self.api(url, "-H", "Accept: application/octet-stream", out=stream)
        if path.stat().st_size != asset["size"]:
            raise ValueError(f"Wrong download size for asset {asset['id']}")
        if asset.get("digest"):
            with path.open("rb") as stream:
                if "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest() != asset["digest"]:
                    raise ValueError(f"Wrong download digest for asset {asset['id']}")

    def upload(self, endpoint, name, path):
        url = f"https://uploads.github.com/{endpoint}?name={quote(name, safe='')}"
        content_type = "application/pgp-signature" if name.endswith(".asc") else "application/octet-stream"
        asset = self.api(url, "--method", "POST", "-H", f"Content-Type: {content_type}",
                         "--input", str(path))
        if asset["state"] != "uploaded" or asset["name"] != name:
            raise ValueError(f"Unexpected asset upload for {name!r}")
        return asset

    def published_release(self, target):
        tag = os.environ["GITHUB_REF_NAME"]
        release = self.api(f"{self.base}/{target}")
        if (not tag or release["id"] != int(target) or release["draft"] is not False
                or release["tag_name"] != tag):
            raise ValueError("Expected a published release for this tag")
        # target_commitish can name a branch even when the release tag is fixed.
        ref = quote("tags/" + tag, safe="")
        if self.api(f"{self.repo}/commits/{ref}")["sha"] != os.environ["GITHUB_SHA"]:
            raise ValueError("Release tag does not point to the qualified commit")
        return release


def inventory(client, endpoint, package=None):
    assets = {}
    for asset in client.pages(endpoint):
        name = asset["name"]
        # Other platform jobs may still be uploading their pairs.
        if package and name not in (package, package + ".asc"):
            continue
        if (not name or name in (".", "..") or "/" in name or "\\" in name
                or not name.isprintable() or name in assets or asset["state"] != "uploaded"):
            raise ValueError(f"Invalid or incomplete release asset {name!r}")
        assets[name] = asset
    if package:
        return assets  # A retry may find only the signature.
    for name in assets:
        if name.lower().endswith(".asc") and not name.endswith(".asc"):
            raise ValueError(f"Expected lowercase .asc for {name!r}")
        if name.endswith(".asc") and (name[:-4] not in assets or name[:-4].endswith(".asc")):
            raise ValueError(f"Orphan signature {name!r}")
    return assets


def process(client, release, signer):
    endpoint = f"{client.base}/{int(release['id'])}/assets"
    assets = inventory(client, endpoint)
    files = [name for name in assets if not name.endswith(".asc")]
    missing = {name for name in files if name + ".asc" not in assets}
    if missing and release.get("immutable"):
        raise ValueError(f"Release {release['id']} is immutable. Sign the draft before publishing.")

    # Verify every existing pair before adding anything. Never replace a signature.
    # Fixed local names keep asset names out of filesystem paths and commands.
    with tempfile.TemporaryDirectory() as tmp:
        payload, sidecar = Path(tmp) / "asset", Path(tmp) / "asset.asc"
        for name in sorted(files, key=lambda name: name in missing):
            client.download(assets[name], payload)
            if name in missing:
                signer.sign(payload)
                assets[name + ".asc"] = client.upload(endpoint, name + ".asc", sidecar)
                sidecar.unlink()
            client.download(assets[name + ".asc"], sidecar)
            try:
                signer.verify(payload)
            except ValueError as error:
                raise ValueError(
                    f"Release {release['id']} could not verify {name + '.asc'!r}. {error} "
                    "Check the asset against the trusted release build and supply its release signature. "
                    "See docs/signatures.md."
                ) from None
            sidecar.unlink()
            print(f"Verified {name!r} for release {release['id']}", flush=True)

    # Detect concurrent asset replacement or uploads while we were signing.
    current = inventory(client, endpoint)
    if {k: v["id"] for k, v in current.items()} != {k: v["id"] for k, v in assets.items()}:
        raise ValueError(f"Assets changed during signing of release {release['id']}. Run again.")


def publish(client, target, directory):
    from native_manifest import digest

    expected = signatures.fingerprint(os.environ["GPG_FINGERPRINT"])
    payloads = signatures.verify_directory(directory, expected)
    package = signatures.validate_package(directory, payloads)
    name = package.name
    sidecar = package.with_name(name + ".asc")
    release = client.published_release(target)
    endpoint = f"{client.base}/{target}/assets"
    assets = inventory(client, endpoint, name)
    if len(assets) < 2 and release.get("immutable"):
        raise ValueError(f"Release {target} is immutable. Attach the signed package to a draft before publishing.")

    # Never replace an asset. A rerun may have generated a different valid
    # signature for the same bytes, or stopped after uploading the signature.
    with tempfile.TemporaryDirectory() as tmp, signatures.keyring() as home:
        payload, signature = Path(tmp) / "asset", Path(tmp) / "asset.asc"
        verifier = signatures.Verifier(home, (directory / signatures.RELEASE_KEY).read_bytes(), expected)

        def check_package():
            client.download(assets[name], payload)
            if digest(payload) != digest(package):
                raise ValueError(f"Release {target} contains different bytes for {name!r}")

        if name in assets:
            check_package()
        else:
            shutil.copyfile(package, payload)
        if sidecar.name not in assets:
            assets[sidecar.name] = client.upload(endpoint, sidecar.name, sidecar)
        client.download(assets[sidecar.name], signature)
        verifier.verify(payload)
        if name not in assets:
            assets[name] = client.upload(endpoint, name, package)
            check_package()

    client.published_release(target)
    current = inventory(client, endpoint, name)
    if any(current.get(k, {}).get("id") != v["id"] for k, v in assets.items()):
        raise ValueError(f"Release {target} assets changed during publication of {name!r}")
    print(f"Verified {name!r} and its signature on release {target}")


def main(target, directory=None):
    if not re.fullmatch("[1-9][0-9]*", target):
        raise ValueError("Expected a numeric release ID")
    client = GitHub()
    if directory is not None:
        return publish(client, target, Path(directory))
    release = client.api(f"{client.base}/{target}")
    with signatures.release_signer() as signer:
        process(client, release, signer)


if __name__ == "__main__":
    signatures.run_cli(main, *(sys.argv[1:] if len(sys.argv) in (2, 3) else [""]))
