# Linux checks with Forgejo Runner

Use [Forgejo Runner](https://forgejo.org/docs/latest/admin/actions/installation/binary/) to exercise a commit on a Linux worker before pushing it. No Forgejo account or repository mirror is needed for a local run. The existing GitHub workflows remain the release pipeline.

## Start a local run

Use a disposable Linux x86-64 worker with a private network, a dedicated home directory and no production credentials. Use only trusted commits. Standalone `exec` runs shell commands directly on the worker and starts a cache listener. Keep inbound connections blocked. A clean Git snapshot and a filtered environment do not sandbox the job.

Install Git, Bash, Python 3.11 or newer with PyYAML, GnuPG, curl, xz and the [development tools](setup.md#local-development). Use `python` and `python3` for the same interpreter. Match the Node version in [checks.yml](../.github/workflows/checks.yml) and the Go version in [server/go.mod](../server/go.mod). The full suite also needs a C compiler, OpenSSL, Chromium system libraries and Docker at its default socket **inside the disposable worker** for PostgreSQL and the first stock relay build. The launcher does not forward `DOCKER_HOST`.

From the repository root, install the pinned runner and try the fast checks.

```sh
scripts/forgejo/install-runner.sh "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
python3 -B scripts/forgejo/run.py fast
python3 -B scripts/forgejo/run.py checks --list
```

The installer checks the archive digest and the [Forgejo release signing fingerprint](https://forgejo.org/docs/latest/admin/actions/installation/binary/) before installing the executable. The launcher checks out only the commit at `HEAD`. Commit local changes before testing them. Choose a fresh output directory outside the checkout or use the temporary directory printed at startup.

```sh
out=$(mktemp -d)
python3 -B scripts/forgejo/run.py checks --output "$out/results"
python3 .github/actions/signed-artifact/signatures.py verify-ci "$out/results/ci-fixtures-$(git rev-parse HEAD)"
```

| Profile | Work performed |
| --- | --- |
| `fast` | Verify the SDK, typecheck the wallet and run focused tests |
| `checks` | Build a signed preview, run core, CLI, integration and every browser shard, then exercise the release bundles |
| `routes` | Test the SOCKS verifier and probe workers on Linux |
| `cross` | Cross-compile the desktop route helpers and exercise the Windows, macOS and iOS route fixtures in Linux Chromium |
| `linux`, `android`, `native` | Build both network editions for the selected platform or both platforms, with example service descriptors |
| `android-route` | Build the test APK, boot a real emulator, interrupt SOCKS and require recovery |
| `signatures` | Test signing, preview restoration and the release API with disposable keys and fixtures |
| `watch` | Run a read-only dependency scan and print findings |
| `all` | Fast checks, `routes`, `cross`, full checks, native packages and dependency scan. Full checks include the signature suite. Run `android-route` separately on a KVM worker. |

For packages, prepare rustup, Rust, Cargo, rsync, librsvg (`rsvg-convert`) and the [platform build dependencies](setup.md#installed-app-packages). Linux needs patchelf and development files for WebKitGTK 4.1, librsvg and Ayatana AppIndicator. Android needs unzip, JDK 21 (`JAVA_HOME_21_X64`), `ANDROID_HOME`, NDK 28.2.13676358, build tools 36.0.0, platforms 36 and 37.0, and the Rust `aarch64-linux-android` target. Put JDK tools on `PATH`. The Android route test additionally needs Rust 1.93.1 with `x86_64-linux-android`, the SDK command line tools, platform tools, emulator, `system-images;android-35;google_apis;x86_64`, free emulator port 5554 and read/write access to `/dev/kvm`.

## Windows, macOS and iOS

Run `python3 -B scripts/forgejo/run.py cross` with Python 3.13+, Go, a C compiler, `file`, OpenSSL, GNU coreutils and Chromium's system libraries. The check builds the Windows x64 and macOS arm64 Go helpers and checks the iOS C stub against its header. It prepares each fixture separately, loads its content security policy, and drives the connection screen, page and worker in Chromium. The native connection bridge is mocked. The HTTPS, WebSocket and SOCKS traffic is real. The verifier requires the interruption, recovery and all eight observations including Direct `/finished`.

Keep the [native route](../.github/workflows/native-routes.yml) and [packaging](../.github/workflows/native.yml) jobs for the following checks.

| Target | Where to verify it |
| --- | --- |
| Windows | A Windows desktop session with WebView2 for the shell, installer and registry checks. [Dockur Windows](https://github.com/dockur/windows) runs a Windows VM using KVM. Keep management ports private and the Docker socket outside jobs. |
| macOS and iOS | One compatible Mac with [Xcode and the iOS Simulator](https://developer.apple.com/xcode/system-requirements/) can run both jobs in sequence. Check the mounted DMG and both WKWebViews there. Set `ENABLE_APPLE_BUILDS=true` in GitHub repository variables to include both platforms. |

For a small Windows worker, keep one offline, credential-free base disk on the HDD and use a disposable [QEMU overlay](https://www.qemu.org/docs/master/tools/qemu-img.html) per run. The overlay records changed blocks. A personal VM still exposes its files to the guest even with an overlay. Keep it separate from CI.

## How the jobs run

The [launcher](../scripts/forgejo/run.py) reads the GitHub job definitions at runtime. It resolves the shard and network matrices, uses installed compilers and local caches, and replaces server artifact transfers with directories. It checks every required step and the job result. Unknown actions stop the run. The launcher never invokes the GitHub jobs that edit issues, publish releases or use production signing credentials.

The default is one job at a time because the fixtures use fixed loopback ports. For isolated parallel workers, use `--stage` with an ID from `--list` and `--output` for the run. Start with `build`. Copy its output into a separate directory per worker, run `core` and each `playwright-N`, then return only their success records from `.passed/` to the build directory. Run `acceptance` there. It requires the build, core and every shard for the same revision, mode and signed preview. Rebuilding the same commit with a new disposable key invalidates old records. Native builds apply the same check to `assets-NETWORK` before running the corresponding Linux and Android jobs.

Use `--offline` inside a network-isolated worker with prepared npm, Go, browser, Bitcoin, relay and compiler caches. Native builds also need the Cargo registry and offline Gradle cache. This mode leaves out the live npm and Go vulnerability scans and uses fixtures for dependency monitoring. Network isolation belongs to the worker. A cache miss can fail the job.

Every transferred payload has a detached `.asc` signature. The disposable CI key travels with the files. This checks transfer integrity and **does not authenticate a release**. Never deploy these packages. Use [release signatures](signatures.md) for published downloads.

## Optional Forgejo server

[Fast checks](../.forgejo/workflows/fast-checks.yaml) run on a Docker runner labeled `docker` for pull requests and pushes to `main`. The [Linux qualification workflow](../.forgejo/workflows/linux.yml) is manual. Provide a single-use worker labeled `arket-linux` with the tools above, including `forgejo-runner` on `PATH`. Restrict the worker to trusted repositories and revisions. Keep it separate from personal machines and release infrastructure. Do not give a job access to the workstation Docker socket.

Select **Linux qualification → Run workflow** and choose a profile. The outer job verifies the commit, signatures and checksums of final test packages and retains them for one day using the [Forgejo artifact action](https://forgejo.org/docs/latest/user/actions/advanced-features/). Intermediate archives stay on the worker. macOS, iOS and Windows still need their native runners. GitHub retains the weekly dependency issue, release verification and publishing.

After changing a workflow or adapter, run `python3 -B -m unittest discover -s scripts/forgejo` and exercise the affected profile.
