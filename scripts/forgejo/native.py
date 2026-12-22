"""Select one Linux-hosted native.yml build, using only its disposable credentials."""


def networks(jobs):
    # The GitHub release matrix filters editions per platform. Forgejo builds
    # every edition that the Android signer supports, on every platform.
    names = jobs["sign-android"]["strategy"]["matrix"]["network"]
    if not isinstance(names, list) or sorted(names) != ["mainnet", "mutinynet"]:
        raise ValueError("Review the native.yml signing networks")
    return names


def find_step(job, marker):
    matches = [step for step in job["steps"] if step.get("name") == marker or marker in step.get("run", "")]
    if len(matches) != 1:
        raise ValueError(f"Expected one native step matching {marker!r}")
    return matches[0]


def use_installed_tools(step, *commands):
    """Drop just the host installation commands from a GitHub build step."""
    lines = step["run"].replace("\\\n", " ").splitlines(keepends=True)
    for command in commands:
        matches = [line for line in lines if line.startswith(command)]
        if len(matches) != 1:
            raise ValueError(f"Review native provisioning for {command!r}")
        lines.remove(matches[0])
    step["run"] = '[[ "$GITHUB_EVENT_NAME" == push ]] || exit 1\n' + "".join(lines)


def native_job(jobs, phase, network):
    """Adapt a fresh native.yml job map for one Forgejo Runner exec invocation."""
    if phase not in ("assets", "linux", "android"):
        raise ValueError(f"Unsupported native phase: {phase}")
    job = jobs["assets" if phase == "assets" else "packages"]
    if network not in networks(jobs):
        raise ValueError(f"Unsupported native network: {network}")
    job["strategy"]["matrix"] = {"network": [network]}
    if phase == "assets":
        build = find_step(job, "prepare_native_web ")
        del build["env"]["WEB_DESCRIPTOR"], build["env"]["DESCRIPTOR"]
        use_installed_tools(build, "sudo apt-get update", "sudo apt-get install ")
    else:
        job["strategy"]["matrix"]["platform"] = [phase]
        steps = job["steps"]
        steps.remove(find_step(job, "Install pinned Rust"))
        steps.remove(find_step(job, "Prepare Linux build dependencies"))
        # The unsigned APK belongs only to the release signer.
        steps[:] = [
            step
            for step in steps
            if step.get("if")
            not in {
                "runner.os == 'Windows'",
                "matrix.platform == 'ios'",
                "matrix.platform == 'windows'",
                "matrix.platform == 'macos'",
                "matrix.platform == 'windows' || matrix.platform == 'macos'",
            }
            and not (
                step.get("uses") == "./.github/actions/signed-artifact"
                and step["with"]["name"].startswith("unsigned-android-")
            )
        ]
        linux = find_step(job, "build_linux_desktop")
        android = find_step(job, "Build and check Android APK")
        # Retain the GitHub digest and signature steps for local CI candidates.
        record, publish = steps[-2:]
        for step in (record, publish):
            if step.pop("if", None) != "matrix.platform != 'android'":
                raise ValueError("Review native.yml package collection")
        if phase == "linux":
            steps.remove(android)
            steps.remove(find_step(job, "Match the Android build's Cargo registry"))
            # build_linux_desktop honors CARGO_TARGET_DIR. Its tar command must too.
            if linux["run"].count("-C native/target/release") != 1:
                raise ValueError("Review native.yml Linux archive location")
            linux["run"] = (
                'export CARGO_HOME="${ARKET_ARTIFACTS:?}/native-cargo"\n'
                'export CARGO_TARGET_DIR="$ARKET_ARTIFACTS/native-target"\n'
                + linux["run"].replace("-C native/target/release", '-C "$CARGO_TARGET_DIR/release"')
            )
        else:
            steps.remove(linux)
            steps.remove(find_step(job, "Configure native edition"))
            use_installed_tools(android, "sdkmanager ", "rustup target add ")
            # Use the APK signed by the push step's temporary PKCS12 key. Only
            # borrow verification and CI publication from the separate signer.
            signer = jobs["sign-android"]
            verify = find_step(signer, "Verify signed package and record its digest")
            verify["run"] = 'cd "$ARKET_ARTIFACTS/native-android"\n' + verify["run"]
            steps[-2:] = [verify, signer["steps"][-1]]

    uploads = [step for step in job["steps"] if step.get("uses") == "./.github/actions/signed-artifact"]
    if len(uploads) != 1 or uploads[0]["with"]["mode"] != "ci" or uploads[0].get("if"):
        raise ValueError("Expected one unconditional disposable native artifact")
    return job


def cross_job(jobs, phase, network):
    """Share the signed wallet and edition setup, then cross-compile on Linux."""
    if network not in networks(jobs):
        raise ValueError(f"Unsupported native network: {network}")
    platform = "macos" if phase == "macobj" else phase
    job = jobs["packages"]
    job["strategy"]["matrix"] = {"network": [network], "platform": [platform]}
    (restore,) = [s for s in job["steps"] if s.get("uses", "").startswith("actions/download-artifact@")]
    desktop = find_step(job, "cargo install arti ")
    lines = desktop["run"].splitlines()

    def command(prefix):
        (line,) = [line for line in lines if line.startswith(prefix)]
        return line

    steps = [
        job["steps"][0],
        restore,
        {"name": "Extract verified wallet", "run": 'tar -xzf "$RUNNER_TEMP/assets/assets.tgz"'},
        find_step(job, "Configure native edition"),
    ]
    if platform != "ios":
        setup = [command("npm ci --prefix cli "), command("cli/node_modules/.bin/tauri icon ")]
        if platform == "windows":
            setup.append(command("cargo install arti ") + " --target x86_64-pc-windows-gnu")
        steps.append(
            {"name": "Prepare desktop inputs", "working-directory": "native", "run": "\n".join(setup)}
        )

    if phase == "macobj":
        steps.append({"name": "Compile macOS ARM64 wallet object", "run": "bash scripts/forgejo/macos.sh"})
    else:
        build = {
            "windows": "bash scripts/forgejo/windows.sh",
            "ios": "bash scripts/forgejo/apple.sh ios",
            "macos": "bash scripts/forgejo/apple.sh macos "
            + command("cargo install arti ").removeprefix("cargo install arti "),
        }
        steps.append(
            {
                "name": f"Build {platform} test package on Linux",
                "env": {"NETWORK": "${{ matrix.network }}"},
                "run": build[platform],
            }
        )
        upload = job["steps"][-1]
        if upload["with"]["mode"] != "ci" or upload["with"]["directory"] != "packages":
            raise ValueError("Review native.yml disposable package transfer")
        upload.pop("if")
        upload["with"]["name"] = "portable-${{ matrix.network }}-" + platform
        steps.append(upload)
    job["steps"] = steps
    return job
