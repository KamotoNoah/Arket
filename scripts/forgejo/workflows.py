"""Adapt the repository's GitHub jobs to Forgejo Runner's standalone exec mode."""

import json
from pathlib import Path

import yaml
from routes import find_step, route_job

ACTIONS = Path(".github/actions")
WORKFLOWS = Path(".github/workflows")
EDITIONS = ("mainnet", "mutinynet")
SIGN = "python3 .github/actions/signed-artifact/signatures.py"
CROSS_CHECK = "Check Windows, macOS and iOS fixtures"
CHECK_JOBS = ("go", "integration")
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
    browsers = [f"playwright-{s.split('/')[0]}" for s in shards()]
    checks = ["build", *CHECK_JOBS, *browsers, "acceptance"]

    def builds(*platforms):
        return [f"{phase}-{network}" for network in EDITIONS for phase in ("assets", *platforms)]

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
        "all": ["fast", "routes", *checks, *packages, "watch"],
    }


def fast_job():
    wallet = read(Path(".forgejo/workflows/fast-checks.yaml"))["jobs"]["wallet"]
    wallet.pop("container")
    checkout = wallet["steps"][0]
    checkout["uses"] = checkout["uses"].removeprefix("https://data.forgejo.org/")
    return wallet


def local_checkout():
    return fast_job()["steps"][0]


def native_job(phase, network):
    # The local runner has its own platform policy and no release credentials.
    # Only the actual build scripts are shared with the GitHub release jobs.
    if network not in EDITIONS:
        raise ValueError("Unknown native edition")
    steps = [local_checkout()]
    matrix = {"network": [network]}
    job = {"strategy": {"matrix": matrix}, "steps": steps}
    assets = "native-assets-${{ matrix.network }}"
    directory = "${{ runner.temp }}/assets"
    if phase == "assets":
        routes = ["wss://relay.example.test/"]
        descriptor = json.dumps(
            {
                network: {
                    "network": network,
                    "coordinator": "arket-ci",
                    "service": "a" * 64,
                    "relays": routes,
                    "torRelays": ["ws://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion/relay"],
                }
            }
        )
        steps.append(
            {
                "env": {"TARGET_NETWORK": network, "DESCRIPTOR": descriptor, "WEB_DESCRIPTOR": descriptor},
                "run": "bash scripts/native-ci.sh assets",
            }
        )
        steps.append(transfer(assets, directory, upload=True))
        return job

    platform = "macos" if phase == "macobj" else phase
    matrix["platform"] = [platform]
    job["env"] = {"TARGET_NETWORK": network, "TARGET_PLATFORM": platform}
    steps.append(transfer(assets, directory, upload=False))
    steps.append({"run": "bash scripts/native-ci.sh prepare"})
    build = {
        "linux": 'export CARGO_HOME="$ARKET_ARTIFACTS/native-cargo" CARGO_TARGET_DIR="$ARKET_ARTIFACTS/native-target"\n'
        "bash scripts/native-ci.sh linux",
        "android": "bash scripts/native-ci.sh android",
        "macobj": "bash scripts/forgejo/macos.sh",
        "windows": "bash scripts/forgejo/windows.sh",
        "macos": "bash scripts/forgejo/apple.sh macos",
        "ios": "bash scripts/forgejo/apple.sh ios",
    }[phase]
    steps.append({"run": build})
    if phase == "android":
        steps.append({"run": "bash scripts/forgejo/android.sh"})
    if phase != "macobj":
        record = "python3 scripts/native-package.py"
        if phase != "linux":
            record += " --test-package"
        steps.append({"run": record})
        kind = "candidate" if platform in ("linux", "android") else "portable"
        steps.append(transfer(kind + "-${{ matrix.network }}-" + platform, "packages", upload=True))
    return job


def select(phase, offline):
    name, _, part = phase.partition("-")
    if phase in ("ios-lib", "ios-swift"):
        script = "swift" if phase == "ios-swift" else "ios-lib"
        return {
            "name": "iOS components on Linux",
            "timeout-minutes": 60,
            "steps": [local_checkout(), {"run": f"bash scripts/forgejo/{script}.sh"}],
        }
    if (
        name in ("assets", "linux", "android", "windows", "macos", "macobj", "ios")
        and phase != "android-route"
    ):
        return native_job(name, part)
    if phase in ("routes", "android-route"):
        return route_job(jobs("native-routes"), phase == "android-route")
    if phase == "cross":
        integration = jobs("checks")["integration"]
        return {
            "name": "Native route fixtures in Linux Chromium",
            "timeout-minutes": 15,
            "steps": [
                integration["steps"][0],
                find_step(integration, "Install dependencies"),
                find_step(integration, "Install browser for acceptance"),
                find_step(integration, CROSS_CHECK),
            ],
        }
    if phase == "fast":
        return fast_job()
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
        job = jobs("checks")["integration"]
        (tests,) = [s for s in job["steps"] if "unittest discover" in s.get("run", "")]
        job["steps"] = [job["steps"][0], tests]
        return job

    job = jobs("checks")[name]
    if name == "playwright":
        matrix = job["strategy"]["matrix"]
        matrix["shard"] = [matrix["shard"][int(part) - 1]]
    if phase == "acceptance":
        # Standalone exec cannot receive needs.* from other processes. The
        # driver checks receipts for Go, integration and every shard first.
        gate = job["steps"].pop(0)
        required = [*CHECK_JOBS, "playwright"]
        if gate["name"] != "Require Go, integration and every browser shard" or job["needs"] != required:
            raise ValueError("Review the acceptance dependencies in checks.yml")
    return job


def transfer(name, directory, *, upload):
    env = {"NAME": name, "DIRECTORY": directory}
    if upload:
        body = f'''{SIGN} ci "$DIRECTORY"
mkdir "$TRANSFER/$NAME"
cp -a "$DIRECTORY/." "$TRANSFER/$NAME/"
{SIGN} verify-ci "$TRANSFER/$NAME"'''
    else:
        body = f'''mkdir "$DIRECTORY"
cp -a "$TRANSFER/$NAME/." "$DIRECTORY/"
{SIGN} verify-ci "$DIRECTORY"'''
    return {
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
        "./.github/actions/android-cache",
        "./.github/actions/native-cache",
        "./.github/actions/verifier-cache",
    ):
        return None
    if uses in ("actions/download-artifact", "./.github/actions/signed-artifact"):
        upload = uses == "./.github/actions/signed-artifact"
        args = step["with"]
        if upload and args.get("mode") != "ci":
            raise ValueError("Only disposable CI signatures are allowed")
        local = transfer(args["name"], args["directory" if upload else "path"], upload=upload)
        if "if" in step:
            local["if"] = step["if"]
        return local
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
