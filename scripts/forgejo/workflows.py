"""Adapt the repository's GitHub jobs to Forgejo Runner's standalone exec mode."""

import json
from pathlib import Path

import yaml
from routes import route_job

from native import cross_job, find_step, native_job, networks

ACTIONS = Path(".github/actions")
WORKFLOWS = Path(".github/workflows")
SIGN = "python3 .github/actions/signed-artifact/signatures.py"
CROSS_CHECK = "Check Windows, macOS and iOS fixtures"
OFFLINE_ONLY_EXCLUSIONS = {"Check production Node dependencies", "Check Go dependencies"}


def read(path):
    return yaml.safe_load(path.read_text())


def jobs(workflow):
    return read(WORKFLOWS / f"{workflow}.yml")["jobs"]


def shards():
    matrix = jobs("checks")["playwright"]["strategy"]["matrix"]["shard"]
    if not matrix or matrix != [f"{i + 1}/{len(matrix)}" for i in range(len(matrix))]:
        raise ValueError("Review the Playwright shard matrix in checks.yml")
    return matrix


def plan():
    workers = ["core", *(f"playwright-{s.split('/')[0]}" for s in shards())]
    checks = ["build", *workers, "acceptance"]
    editions = networks(jobs("native"))

    def builds(*platforms):
        return [f"{phase}-{network}" for network in editions for phase in ("assets", *platforms)]

    packages = builds("linux", "android")
    return {
        "fast": ["fast"],
        "checks": checks,
        "routes": ["routes"],
        "cross": ["cross"],
        "windows": builds("windows"),
        "macos-objects": builds("macobj"),
        "macos": builds("macos"),
        "ios": builds("ios"),
        "all-platforms": builds("linux", "android", "windows", "macos", "ios"),
        "ios-lib": ["ios-lib"],
        "ios-swift": ["ios-swift"],
        "android-route": ["android-route"],
        "signatures": ["signatures"],
        "watch": ["watch"],
        "linux": builds("linux"),
        "android": builds("android"),
        "native": packages,
        "all": ["fast", "routes", "cross", *checks, *packages, "watch"],
    }


def select(phase, offline):
    name, _, part = phase.partition("-")
    if name in ("assets", "linux", "android") and part != "route":
        return native_job(jobs("native"), name, part)
    if name in ("windows", "macos", "macobj", "ios") and part not in ("lib", "swift"):
        return cross_job(jobs("native"), name, part)
    if name == "ios":
        script = {"lib": "ios-lib.sh", "swift": "swift.sh"}[part]
        return {
            "name": "iOS components on Linux",
            "timeout-minutes": 60,
            "steps": [jobs("native")["packages"]["steps"][0], {"run": f"bash scripts/forgejo/{script}"}],
        }
    if phase in ("routes", "android-route"):
        return route_job(jobs("native-routes"), phase == "android-route")
    if phase == "cross":
        core = jobs("checks")["core"]
        return {
            "name": "Native route fixtures in Linux Chromium",
            "timeout-minutes": 15,
            "steps": [
                core["steps"][0],
                find_step(core, "Install dependencies"),
                find_step(core, "Install browser for acceptance"),
                find_step(core, CROSS_CHECK),
            ],
        }
    if phase == "fast":
        job = read(Path(".forgejo/workflows/fast-checks.yaml"))["jobs"]["wallet"]
        job.pop("container")
        checkout = job["steps"][0]
        checkout["uses"] = checkout["uses"].removeprefix("https://data.forgejo.org/")
        return job
    if phase == "watch":
        job = jobs("dependency-watch")["scan"]
        job.pop("outputs")
        if offline:
            watch = next(step for step in job["steps"] if step.get("id") == "watch")
            watch.update(
                name="Dependency policy fixtures (offline)",
                run="node --test scripts/dependency-watch.test.mjs scripts/nostr-upstream.test.mjs",
            )
        return job
    if phase == "signatures":
        # Exercise the repository's release workflow code with disposable keys and a fake API.
        job = jobs("checks")["core"]
        (tests,) = [s for s in job["steps"] if "unittest discover" in s.get("run", "")]
        job["steps"] = [job["steps"][0], tests]
        return job

    job = jobs("checks")[name]
    if phase == "core":
        # The standalone cross stage runs these probes in its own worker.
        job["steps"].remove(find_step(job, CROSS_CHECK))
    if name == "playwright":
        matrix = job["strategy"]["matrix"]
        matrix["shard"] = [matrix["shard"][int(part) - 1]]
    if phase == "acceptance":
        # Standalone exec cannot receive needs.* from other processes. The
        # driver checks receipts for core AND every shard before launching it.
        gate = job["steps"].pop(0)
        if gate["name"] != "Require core and every browser shard" or job["needs"] != ["core", "playwright"]:
            raise ValueError("Review the acceptance dependencies in checks.yml")
    return job


def transfer(step, upload):
    args = step["with"]
    env = {"NAME": args["name"], "DIRECTORY": args["directory" if upload else "path"]}
    if upload:
        if args.get("mode") != "ci":
            raise ValueError("Only disposable CI signatures are allowed")
        body = f'''{SIGN} ci "$DIRECTORY"
mkdir "$TRANSFER/$NAME"
cp -a "$DIRECTORY/." "$TRANSFER/$NAME/"
{SIGN} verify-ci "$TRANSFER/$NAME"'''
    else:
        body = f'''mkdir "$DIRECTORY"
cp -a "$TRANSFER/$NAME/." "$DIRECTORY/"
{SIGN} verify-ci "$DIRECTORY"'''
    return {
        **({"if": step["if"]} if "if" in step else {}),
        "name": "Sign and stage" if upload else "Restore and verify",
        "env": env,
        "shell": "bash",
        "run": body,
    }


def adapt(step, offline):
    """Keep run bodies. Replace only provisioning and server-side services."""
    uses = step.get("uses", "").split("@")[0]
    if uses == "actions/checkout":
        if step["with"] != {"persist-credentials": False}:
            raise ValueError("Expected a checkout of this commit without credentials")
        return step
    if uses in (
        "actions/setup-node",
        "actions/setup-go",
        "actions/setup-python",
        "actions/cache",
        "./.github/actions/native-cache",
        "./.github/actions/verifier-cache",
    ):
        return None
    if uses in ("actions/download-artifact", "./.github/actions/signed-artifact"):
        return transfer(step, uses == "./.github/actions/signed-artifact")
    if uses:
        raise ValueError(f"Review unsupported action {uses}")
    if offline and step.get("name") in OFFLINE_ONLY_EXCLUSIONS:
        return None
    if step.get("name") == "Install browser for acceptance":
        # No system package installation on the worker.
        install = "" if offline else "npx playwright install chromium\n"
        return {
            **step,
            "run": install
            + """node --input-type=module <<'JS'
import { chromium } from 'playwright';
const browser = await chromium.launch();
await browser.close();
JS""",
        }
    return step


def workflow(phase, offline):
    job = select(phase, offline)
    job.pop("needs", None)
    job.pop("if", None)
    job["runs-on"] = "ubuntu-24.04"
    if offline:
        job.setdefault("env", {}).update(
            npm_config_offline="true", npm_config_audit="false", CARGO_NET_OFFLINE="true", GOTOOLCHAIN="local"
        )
    steps = [s for step in job["steps"] if (s := adapt(step, offline))]
    if not steps[0].get("uses", "").startswith("actions/checkout@"):
        raise ValueError("A clean checkout must be the first step")
    setup = read(ACTIONS / "verifier-cache/action.yml")["runs"]["steps"][0]
    steps.insert(
        1,
        {
            **setup,
            "name": "Check revision and prepare local caches",
            "run": 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n' + setup["run"],
        },
    )
    job["steps"] = steps
    doc = {"name": "Local Linux", "on": ["push"], "jobs": {phase: job}}
    if any(text in json.dumps(doc) for text in ("secrets.", "github.token", "sudo ", "release-signing")):
        raise ValueError(f"Review privileged step in {phase}")
    return doc
