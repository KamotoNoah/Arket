#!/usr/bin/env python3
"""Execute reviewed Linux jobs with Forgejo Runner, without a server or a push."""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from workflows import plan, workflow


def receipt_context(producer, state, revision):
    """Identify one signed transfer, including its disposable key and signatures."""
    if producer == "build":
        name = "ci-preview-" + revision.split()[0]
    elif producer.startswith("assets-"):
        name = "native-" + producer
    else:
        return revision
    directory = state.parent / name
    files = sorted(directory.iterdir()) if directory.is_dir() and not directory.is_symlink() else []
    if not files or any(path.is_symlink() or not path.is_file() for path in files):
        raise ValueError(f"Missing or invalid transfer: {name}")
    digest = hashlib.sha256()
    for path in files:
        digest.update(os.fsencode(path.name) + b"\0")
        with path.open("rb") as stream:
            digest.update(hashlib.file_digest(stream, "sha256").digest())
    return f"{revision} {name} {digest.hexdigest()}"


def check_prerequisites(phase, state, revision):
    profiles = plan()
    checks = profiles["checks"]
    required = []
    if phase == "acceptance":
        required = checks[:-1]
    elif phase in checks[1:]:
        required = ["build"]
    elif phase in profiles["all-platforms"] + profiles["macos-objects"] and not phase.startswith("assets-"):
        required = ["assets-" + phase.split("-", 1)[1]]
    if not required:
        return None
    context = receipt_context(required[0], state, revision)
    for job in required:
        receipt = state / job
        if not receipt.is_file() or receipt.read_text() != f"{job} {context}":
            raise ValueError(f"{phase} requires a successful {job} for this revision, mode and transfer")
    return context


def snapshot(path, commit):
    # Runner's built-in checkout copies its entire source directory, including
    # ignored files. Fetch only the selected tree and its commit into an empty repo.
    def git(*args):
        subprocess.run(["git", "-C", path, *args], check=True)

    path.mkdir()
    git("init", "-q", "-b", "main")
    git("fetch", "-q", "--depth=1", "--no-tags", str(Path.cwd()), commit)
    git("reset", "-q", "--hard", "FETCH_HEAD")
    git("remote", "add", "origin", "https://example.invalid/local/arket.git")


def execute(phase, doc, source, transfer):
    definition = source.parent / "workflow.yml"
    definition.write_text(json.dumps(doc))
    cmd = [
        "forgejo-runner",
        "exec",
        "--image=-self-hosted",
        "--env-file=/dev/null",
        "--use-gitignore=false",
        "--event=push",
        "--json",
        "--workflows",
        str(definition),
    ]
    # Use a dedicated worker account. In particular, exec must never inherit
    # the parent Actions token, SSH agent, signing variables or wallet settings.
    allowed = {
        "PATH",
        "HOME",
        "LANG",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "PLAYWRIGHT_BROWSERS_PATH",
        "GOMAXPROCS",
        "GOWORK",
        "GOPROXY",
        "GOSUMDB",
        "GOTOOLCHAIN",
        "npm_config_offline",
        "npm_config_audit",
        "npm_config_fund",
        "npm_config_cache",
        "RAYON_NUM_THREADS",
        "RUSTUP_HOME",
        "CARGO_BUILD_JOBS",
        "ARKET_DARWIN_SYSROOT",
        "ARKET_APPLE_SDK_DIR",
        "ARKET_SWIFT_RESOURCES",
        "ARKET_IOS_OBJECTS",
        "RUSTUP_TOOLCHAIN",
        "RUSTUP_AUTO_INSTALL",
        "ANDROID_HOME",
        "JAVA_HOME",
        "JAVA_HOME_21_X64",
        "GRADLE_USER_HOME",
        "ANDROID_NDK_HOME",
        "ANDROID_SDK_ROOT",
        "PKG_CONFIG_ALLOW_SYSTEM_LIBS",
        "PKG_CONFIG_PATH",
        "PKG_CONFIG_LIBDIR",
        "PKG_CONFIG_SYSROOT_DIR",
        "LD_LIBRARY_PATH",
        "LIBRARY_PATH",
        "C_INCLUDE_PATH",
        "CPLUS_INCLUDE_PATH",
        "CPATH",
        "CFLAGS",
        "CXXFLAGS",
        "LDFLAGS",
    }
    env = {k: os.environ[k] for k in allowed if k in os.environ}
    env.update(CI="true", TRANSFER=str(transfer))
    # Each exec opens an exclusive lock on ~/.cache/actcache/bolt.db. Give
    # the runner its own home, while steps keep the worker's prepared caches.
    cmd.extend(["--env", "HOME=" + env["HOME"]])
    env["HOME"] = str(source.parent / "runner")
    print(f"Starting {phase}", flush=True)
    passed = False
    # Success alone can mean the runner skipped a conditional build or test.
    steps = doc["jobs"][phase]["steps"]
    pending = {i for i, step in enumerate(steps) if not step.get("if", "").startswith("failure()")}

    with subprocess.Popen(
        cmd,
        cwd=source,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
    ) as proc:
        for line in proc.stdout:
            try:
                entry = json.loads(line)
            except ValueError:
                print(line.rstrip(), flush=True)
                continue
            if entry.get("jobID") == phase and entry.get("dryrun") is False:
                if entry.get("jobResult") == "success":
                    passed = True
                if entry.get("stage") == "Main" and entry.get("stepResult") == "success":
                    pending.discard(entry["stepNumber"])
            if (
                entry.get("raw_output")
                or entry.get("stepResult")
                or entry.get("jobResult")
                or entry.get("level") in ("error", "fatal", "warning")
            ):
                print(entry["msg"].rstrip(), flush=True)
        if proc.wait() or not passed:
            raise RuntimeError(f"{phase}: Forgejo did not report a successful job (exit {proc.returncode})")
    if pending:
        raise RuntimeError(f"{phase}: missing successful steps at indexes {sorted(pending)}")


def main():
    os.chdir(Path(__file__).resolve().parents[2])
    profiles = plan()
    stages = sorted({s for group in profiles.values() for s in group})
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=profiles, nargs="?", default="checks")
    parser.add_argument("--offline", action="store_true", help="use prepared caches, omit online audits")
    parser.add_argument("--list", action="store_true", help="show the selected stages")
    parser.add_argument("--output", type=Path, help="new output directory outside the checkout")
    parser.add_argument("--stage", choices=stages, help="run one stage in a separately isolated worker")
    args = parser.parse_args()
    if args.list:
        for phase in [args.stage] if args.stage else profiles[args.profile]:
            workflow(phase, args.offline)
            print(phase)
        return

    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    output = args.output.resolve() if args.output else Path(tempfile.mkdtemp(prefix="arket-forgejo-"))
    if args.output:
        if output.is_relative_to(Path.cwd()):
            parser.error("--output must be outside the checkout")
        output.mkdir(mode=0o700, exist_ok=bool(args.stage))
    state = output / ".passed"
    state.mkdir(exist_ok=True)
    revision = sha + (" offline" if args.offline else " online")
    print(f"Forgejo Runner · {revision} · {output}", flush=True)
    if args.offline:
        print("Offline: no live registries, npm audit, govulncheck or deployment.", flush=True)
    with tempfile.TemporaryDirectory(prefix="arket-fj-") as scratch:
        source = Path(scratch) / "repo"
        snapshot(source, sha)
        os.chdir(source)
        for phase in [args.stage] if args.stage else plan()[args.profile]:
            receipt = state / phase
            receipt.unlink(missing_ok=True)
            context = check_prerequisites(phase, state, revision)
            execute(phase, workflow(phase, args.offline), source, output)
            if context is None:
                context = receipt_context(phase, state, revision)
            elif context != check_prerequisites(phase, state, revision):
                raise ValueError(f"{phase}: signed inputs changed while running")
            receipt.write_text(f"{phase} {context}")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
