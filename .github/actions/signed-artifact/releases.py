"""Sign attached GitHub release assets, including prereleases and explicit drafts."""
import hashlib
import json
import os
from pathlib import Path
import re
from subprocess import CalledProcessError, PIPE, run
import sys
import tempfile
from urllib.parse import quote

import signatures


class GitHub:
    def __init__(self):
        repo = os.environ["GITHUB_REPOSITORY"]
        if not re.fullmatch(r"[\w-]+/[\w-][\w.-]*", repo):
            raise ValueError("Invalid repository")
        self.base = f"repos/{repo}/releases"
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
        asset = self.api(url, "--method", "POST", "-H", "Content-Type: application/pgp-signature",
                         "--input", str(path))
        if asset["state"] != "uploaded" or asset["name"] != name:
            raise ValueError(f"Unexpected signature upload for {name!r}")
        return asset


def inventory(client, endpoint):
    assets = {}
    for asset in client.pages(endpoint):
        name = asset["name"]
        if (not name or name in (".", "..") or "/" in name or "\\" in name
                or not name.isprintable() or name in assets or asset["state"] != "uploaded"):
            raise ValueError(f"Invalid or incomplete release asset {name!r}")
        assets[name] = asset
    for name in assets:
        if name.lower().endswith(".asc") and not name.endswith(".asc"):
            raise ValueError(f"Expected lowercase .asc for {name!r}")
        if name.endswith(".asc") and (name[:-4] not in assets or name[:-4].endswith(".asc")):
            raise ValueError(f"Orphan signature {name!r}")
    return assets


def process(client, release, signer, missing_only):
    endpoint = f"{client.base}/{int(release['id'])}/assets"
    assets = inventory(client, endpoint)
    files = [name for name in assets if not name.endswith(".asc")]
    missing = {name for name in files if name + ".asc" not in assets}
    if missing_only and not missing:
        return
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
            signer.verify(payload)
            sidecar.unlink()
            print(f"Verified {name!r} for release {release['id']}", flush=True)

    # Detect concurrent asset replacement or uploads while we were signing.
    current = inventory(client, endpoint)
    if {k: v["id"] for k, v in current.items()} != {k: v["id"] for k, v in assets.items()}:
        raise ValueError(f"Assets changed during signing of release {release['id']}. Run again.")


def main(target):
    client = GitHub()
    if target == "missing":
        releases = [r for r in client.pages(client.base) if not r["draft"]]
    elif re.fullmatch("[1-9][0-9]*", target):
        releases = [client.api(f"{client.base}/{target}")]
    else:
        raise ValueError("Expected a numeric release ID or 'missing'")
    if not releases:
        return
    errors = []
    with signatures.release_signer() as signer:
        for release in releases:
            try:
                process(client, release, signer, target == "missing")
            except (ValueError, CalledProcessError) as error:
                if target != "missing":
                    raise
                # A historical immutable or invalid release shouldn't block later ones.
                error.add_note(f"Release {release['id']}")
                errors.append(error)
    if errors:
        raise ExceptionGroup("Failed to process all releases", errors)


if __name__ == "__main__":
    main(sys.argv[1])
