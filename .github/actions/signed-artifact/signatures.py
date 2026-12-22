"""Detached signatures for flat Actions downloads and individual release assets."""
import argparse
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

CI_KEY = "CI-KEY.gpg"
RELEASE_KEY = "RELEASE-KEY.gpg"


def fingerprint(value):
    value = value.replace(" ", "").upper()
    if not re.fullmatch(r"[0-9A-F]{40}|[0-9A-F]{64}", value):
        raise ValueError("Set GPG_FINGERPRINT to the full primary key fingerprint")
    return value


def gpg_tool(name):
    # Git Bash prepends its own tools to PATH. The Windows workflow selects
    # one native installation for both the keyring and the signing agent.
    if sys.platform == "win32" and "ARKET_GNUPG_BIN" in os.environ:
        tool = Path(os.environ["ARKET_GNUPG_BIN"]) / (name + ".exe")
        if not tool.is_absolute() or not tool.is_file():
            raise ValueError(f"ARKET_GNUPG_BIN must point to an absolute directory containing {tool.name}")
        return str(tool)
    tool = shutil.which(name)
    if not tool:
        raise ValueError(f"GPG requires the {name} executable on PATH")
    return os.path.abspath(tool)


def gpg(home, *args, data=None, stdin=None, stderr=None):
    # Native Python and Git Bash's GnuPG can disagree about drive-letter
    # paths. Let the OS set the working directory and GnuPG resolve its home.
    try:
        return subprocess.run(
            [gpg_tool("gpg"), "--no-options", "--homedir", ".", "--batch", "--quiet", "--no-tty",
             "--no-default-keyring", "--keyring", "./pubring.kbx",
             "--no-auto-key-retrieve", *map(str, args)],
            cwd=home, input=data, stdin=stdin, stdout=subprocess.PIPE, stderr=stderr, check=True,
        ).stdout
    except OSError as error:
        raise ValueError(f"Cannot run gpg in the isolated keyring directory. {error}") from None


def primary(home, secret=False):
    command = ["--list-secret-keys"] if secret else ["--no-autostart", "--list-keys"]
    listing = gpg(home, "--with-colons", "--fingerprint", *command)
    keys = []
    for line in listing.decode().splitlines():
        fields = line.split(":")
        if fields[0] in ("sec", "pub"):
            keys.append(None)
        elif fields[0] == "fpr" and len(fields) > 9 and keys and keys[-1] is None:
            keys[-1] = fields[9]
    if len(keys) != 1 or not keys[0]:
        raise ValueError("Expected exactly one primary GPG key")
    return fingerprint(keys[0])


@contextmanager
def keyring(*, signing=False):
    gpgconf = gpg_tool("gpgconf") if signing else None
    try:
        temporary = tempfile.TemporaryDirectory(prefix="arket-gpg-")
    except OSError as error:
        raise ValueError(f"GPG requires a writable temporary directory for its isolated keyring. {error}") from None
    with temporary as directory:
        home = Path(directory)
        try:
            yield home
        finally:
            if gpgconf:
                subprocess.run([gpgconf, "--homedir", ".", "--kill", "gpg-agent"],
                               cwd=home, check=True)


class Verifier:
    def __init__(self, home, public, expected):
        self.home = home
        try:
            gpg(home, "--no-autostart", "--import", data=public)
            self.fingerprint = primary(home)
        except subprocess.CalledProcessError as error:
            raise ValueError("GPG could not load the public key. Verification requires a valid "
                             f"public key and a writable isolated keyring (exit {error.returncode}).") from None
        if expected and self.fingerprint != fingerprint(expected):
            raise ValueError("Unexpected GPG public key fingerprint")

    def verify(self, path):
        # Keep both the signature and the signed bytes independent of the
        # platform's path syntax. Stream large installers without copying them.
        signature = self.home / "signature.asc"
        shutil.copyfile(path.with_name(path.name + ".asc"), signature)
        with signature.open("rb") as f:
            if f.readline(64).rstrip() != b"-----BEGIN PGP SIGNATURE-----":
                raise ValueError(f"Expected an armored detached signature for {path.name}")
        try:
            with path.open("rb") as payload:
                status = gpg(self.home, "--no-autostart", "--status-fd", "1",
                             "--verify", "--", signature.name, "-", stdin=payload)
        except subprocess.CalledProcessError as error:
            # The verifier keyring contains only the expected primary and its subkeys.
            status = error.stdout or b""
            if b"[GNUPG:] NO_PUBKEY " in status:
                reason = "unrecognized signing key"
            elif b"[GNUPG:] BADSIG " in status:
                reason = "signature does not match the file"
            else:
                reason = f"GPG verification failed (exit {error.returncode})"
            raise ValueError(f"Verification of {path.name!r} failed ({reason}). "
                             f"Expected primary key {self.fingerprint}.") from None
        # VALIDSIG ends with the primary key fingerprint even for a signing subkey.
        valid = [line.split() for line in status.decode().splitlines()
                 if line.startswith("[GNUPG:] VALIDSIG ")]
        if (len(valid) != 1 or valid[0][-1] != self.fingerprint
                or b"[GNUPG:] GOODSIG " not in status):
            raise ValueError(f"Wrong signer for {path.name}")


class Signer(Verifier):
    def __init__(self, home, verifier, expected, password):
        self.signing_home = home
        self.password = password
        if primary(home, secret=True) != expected:
            raise ValueError("Private key does not match GPG_FINGERPRINT")
        self.public = gpg(home, "--export", expected)
        super().__init__(verifier, self.public, expected)

    def sign(self, path):
        path = path.absolute()
        gpg(self.signing_home, "--pinentry-mode", "loopback", "--passphrase-fd", "0",
            "--local-user", self.fingerprint, "--armor", "--detach-sign",
            "--output", path.with_name(path.name + ".asc"), "--", path,
            data=self.password + b"\n")
        self.verify(path)


@contextmanager
def release_signer():
    # Keep key material off the command line and out of child environments.
    credentials = {name: os.environ.pop(name, None)
                   for name in ("GPG_PRIVATE_KEY", "GPG_PASSPHRASE", "GPG_FINGERPRINT")}
    problems = [f"{name} is {'unset' if value is None else 'empty'}"
                for name, value in credentials.items() if not value]
    if problems:
        raise ValueError(". ".join(problems) + ". Check the release-signing environment and workflow inputs. "
                         "GitHub Actions can also pass an empty value when a secret or variable is unavailable.")
    expected = fingerprint(credentials["GPG_FINGERPRINT"])
    with keyring(signing=True) as home, keyring() as verifier:
        # GnuPG can quote malformed armor in its diagnostics.
        try:
            gpg(home, "--import", data=credentials["GPG_PRIVATE_KEY"].encode(), stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            raise ValueError(f"Could not import GPG_PRIVATE_KEY (exit {error.returncode}). "
                             "Check the armored private key and its line breaks.") from None
        yield Signer(home, verifier, expected, credentials["GPG_PASSPHRASE"].encode())


@contextmanager
def ci_signer():
    # Pull requests and internal transfers never receive the release key.
    with keyring(signing=True) as home, keyring() as verifier:
        gpg(home, "--pinentry-mode", "loopback", "--passphrase", "",
            "--quick-generate-key", "Arket disposable CI <ci@example.invalid>", "ed25519", "sign", "0")
        yield Signer(home, verifier, primary(home, secret=True), b"")


def files(directory):
    entries = sorted(directory.iterdir())
    if not entries or any(p.is_symlink() or not p.is_file() or p.name.startswith(".") for p in entries):
        raise ValueError("Expected a nonempty directory of ordinary, visible files")
    return entries


def sign_directory(directory, release):
    payloads = files(directory)
    if any(p.name.lower().endswith(".asc") or p.name in (CI_KEY, RELEASE_KEY) for p in payloads):
        raise ValueError("Refusing preexisting signatures or signing keys")
    with (release_signer() if release else ci_signer()) as signer:
        key = directory / (RELEASE_KEY if release else CI_KEY)
        key.write_bytes(signer.public)
        for path in [*payloads, key]:
            signer.sign(path)
        print(f"Verified {len(payloads) + 1} signatures from {signer.fingerprint}")


def verify_directory(directory, expected=None):
    entries = files(directory)
    payloads = [p for p in entries if not p.name.endswith(".asc")]
    if len(entries) != len(payloads) * 2:
        raise ValueError("Missing or extra detached signatures")
    key = directory / (RELEASE_KEY if expected is not None else CI_KEY)
    with keyring() as verifier:
        checker = Verifier(verifier, key.read_bytes(), expected)
        for path in payloads:
            checker.verify(path)
        print(f"Verified {len(payloads)} signatures from {checker.fingerprint}")
    return [p for p in payloads if p != key]


def validate_package(directory, payloads):
    from native_manifest import checksums, validate

    commit, sums = directory / "COMMIT", directory / "SHA256SUMS"
    packages = [p for p in payloads if p not in (commit, sums, directory / "BUILD.json")]
    if len(packages) != 1 or commit.read_bytes() != (os.environ["GITHUB_SHA"] + "\n").encode():
        raise ValueError("Unexpected package count or source commit")
    package, = packages
    suffix = {"linux": ".tar.gz", "windows": ".exe", "macos": ".dmg",
              "ios": ".ipa", "android": ".apk"}[os.environ["TARGET_PLATFORM"]]
    network = os.environ["TARGET_NETWORK"]
    if not package.name.endswith(suffix) or not package.name.startswith(
            f"arket-{network}-" if suffix == ".apk" else f"{network}-"):
        raise ValueError("Unexpected platform or network")
    build = validate(package, os.environ["TARGET_PLATFORM"])
    if sums.read_bytes() != checksums(build):
        raise ValueError("Package or BUILD.json does not match SHA256SUMS")
    return package


def promote(directory, output):
    payloads = verify_directory(directory)
    validate_package(directory, payloads)
    output.mkdir()
    for path in payloads:
        shutil.move(path, output / path.name)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["ci", "release", "verify-ci", "verify", "promote"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("argument", nargs="?")
    args = parser.parse_args()
    if args.mode == "verify":
        verify_directory(args.directory, fingerprint(args.argument or ""))
    elif args.mode == "verify-ci":
        verify_directory(args.directory)
    elif args.mode == "promote":
        if not args.argument:
            parser.error("promote requires an output directory")
        promote(args.directory, Path(args.argument))
    else:
        sign_directory(args.directory, args.mode == "release")


def run_cli(command, *args):
    system = platform.system() or sys.platform
    if system == "Darwin":
        system = "macOS (Darwin)"
    try:
        command(*args)
    except subprocess.CalledProcessError as error:
        sys.exit(f"{system}: {error.cmd[0]} failed (exit {error.returncode}).")
    except (ValueError, KeyError, OSError, NotImplementedError) as error:
        sys.exit(f"{system}: {error}")


if __name__ == "__main__":
    run_cli(main)
