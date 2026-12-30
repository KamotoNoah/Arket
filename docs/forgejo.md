# Linux checks with Forgejo Runner

Use [Forgejo Runner](https://forgejo.org/docs/latest/admin/actions/installation/binary/) to exercise a commit on a Linux worker before pushing it. No Forgejo account or repository mirror is needed for a local run. The existing GitHub workflows remain the release pipeline.

## Start a local run

Use a disposable Linux x86-64 worker with a private network, a dedicated home directory and no production credentials. Use only trusted commits. Standalone `exec` runs shell commands directly on the worker and starts a cache listener. Keep inbound connections blocked. A clean Git snapshot and a filtered environment do not sandbox the job.

Install Git, Bash, Python 3.11 or newer with PyYAML, GnuPG, curl, xz and the [development tools](setup.md#local-development). Use `python` and `python3` for the same interpreter. Match the Node version in [checks.yml](../.github/workflows/checks.yml). Forgejo uses the worker’s `go` on `PATH`. For `checks`, install the version in [contracts/test/go.mod](../contracts/test/go.mod) and cache both the server and contract test modules before an offline run. The full suite also needs a C compiler, OpenSSL, Chromium system libraries and Docker at its default socket **inside the disposable worker** for PostgreSQL and the first stock relay build. The launcher does not forward `DOCKER_HOST`.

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
| `checks` | Build a signed preview, run the Go tests, wallet and CLI integration checks and every browser shard, then exercise the release bundles |
| `routes` | Test the SOCKS verifier and probe workers on Linux |
| `cross` | Cross-compile the desktop route helpers and exercise the Windows, macOS and iOS route fixtures in Linux Chromium |
| `linux`, `android`, `native` | Build both network editions for the selected platform or both platforms, with example service descriptors |
| `windows` | Build both x64 portable Windows test ZIPs with stock Arti and the matching WebView2 loader |
| `macos`, `ios` | Build both editions as Apple Silicon app ZIPs or unsigned iPhone IPAs on an authorized worker |
| `all-platforms` | Build all ten test packages, sharing one signed wallet per network |
| `macos-objects`, `ios-lib`, `ios-swift` | Check the desktop object, mobile Rust library or Swift sources separately without Apple SDKs |
| `android-route` | Build the test APK, boot a real emulator, interrupt SOCKS and require recovery |
| `signatures` | Test signing, preview restoration and the release API with disposable keys and fixtures |
| `watch` | Run a read-only dependency scan and print findings |
| `all` | Fast checks, `routes`, full checks, native packages and dependency scan. Full checks include the signature suite and desktop and iOS route fixtures. Run `android-route` separately on a KVM worker. |

For packages, prepare rustup, Rust, Cargo, rsync, librsvg (`rsvg-convert`) and the [platform build dependencies](setup.md#installed-app-packages). Linux needs patchelf and development files for WebKitGTK 4.1, librsvg and Ayatana AppIndicator. Android needs unzip, JDK 21 (`JAVA_HOME_21_X64`), `ANDROID_HOME`, NDK 28.2.13676358, build tools 36.0.0, platforms 36 and 37.0, and the Rust `aarch64-linux-android` target. Put JDK tools on `PATH`. The Android route test additionally needs Rust 1.93.1 with `x86_64-linux-android`, the SDK command line tools, platform tools, emulator, `system-images;android-35;google_apis;x86_64`, free emulator port 5554 and read/write access to `/dev/kvm`.

## Windows, macOS and iOS

These Forgejo package profiles are opt-in. Both network editions remain available locally on all five platforms. The [GitHub release plan](setup.md#installed-app-packages) builds Windows, macOS and iOS for mainnet only. Run `python3 -B scripts/forgejo/run.py all-platforms --list` to see each stage. For a complete run, put the worker home, compiler caches, temporary directory and results on the build disk. Use a clean, single-use worker. The launcher runs one job at a time. For offline Windows and Apple jobs, prepare the public Cargo dependencies in the worker's `$HOME/.cargo`, including the pinned Arti sources for desktop builds. The launcher filters out the caller's `CARGO_HOME`.

```sh
out=$(mktemp -d)
python3 -B scripts/forgejo/run.py all-platforms --output "$out/results"
for dir in "$out/results"/candidate-* "$out/results"/portable-*; do
  python3 .github/actions/signed-artifact/signatures.py verify-ci "$dir"
  (cd "$dir" && sha256sum --check SHA256SUMS)
done
```

Each package directory includes a signed `BUILD.json` with the source revision, network, target, wallet and native tool versions, and input hashes. `SHA256SUMS` covers the package and this manifest. The disposable key verifies the transfer within the run. Only the [release key](signatures.md) authenticates a release.

Put `llvm-readobj` on the worker's `PATH` for these three package profiles. Apple packages also require `llvm-objdump`. The checks run before the worker signs the package for transfer.

- Windows needs the Rust `x86_64-pc-windows-gnu` target, MinGW-w64 GCC and binutils. The packager checks the final x64 executables and WebView2 loader, including the wallet's loader import and common unbundled MinGW runtimes. Extract the entire ZIP together on a Windows desktop with the WebView2 runtime. The portable package omits the NSIS installer and URL registration.
- For Apple builds, use only a worker and SDKs covered by your authorization. Review [Apple’s SDK terms](https://www.apple.com/legal/sla/docs/xcode.pdf). Keep SDKs outside the checkout, runner caches and published artifacts. Provide the Rust `aarch64-apple-darwin` or `aarch64-apple-ios` target, Clang, LLVM tools including `ld64.lld`, and `ARKET_APPLE_SDK_DIR` containing the corresponding `MacOSX.sdk` and `libclang_rt.osx.a` or `iPhoneOS.sdk` and `libclang_rt.ios.a`. Include the framework re-exports and versioned library paths. The macOS package is a test app without Developer ID signing or notarization.
- iOS also needs a compatible Swift compiler and `ARKET_SWIFT_RESOURCES` pointing to the Darwin toolchain's `usr/lib/swift`. The unsigned IPA contains the wallet and share extension, uses loose iPhone icons and needs provisioning and signing for both targets before device installation. Use the Xcode workflow for asset catalogs and distribution preparation.

For each Apple app and its companion, the packager checks the ARM64 executable, target platform and minimum OS against the bundle metadata. It rejects simulator builds and library or search paths outside `/usr/lib/` and `/System/Library/`. Both iOS executables must be unsigned. The detached `.asc` signature covers the IPA as a file.

To split the iOS build across trusted workers, set `RUNNER_TEMP` on the authorized Swift worker and run `bash scripts/forgejo/apple.sh ios-compile`. It tests the payment inbox on Linux and compiles both device targets. Transfer only `Arket.o`, `ArketShare.o` and `swift.sha256` from `$RUNNER_TEMP/apple/` over an authenticated connection. On the linker worker, set `ARKET_IOS_OBJECTS` to that read-only directory before running the `ios` or `all-platforms` profile at the same commit. The job checks both objects, their sources and the SDK version before linking. `BUILD.json` records the Swift compiler version and the digest of `swift.sha256`. The linker worker can omit Swift.

Without Apple SDKs, `macos-objects` uses Clang, LLVM, `file` and the macOS Rust target to compile the wallet entry point to a Mach-O object. `ios-lib` checks the ARM64 library and C exports using the iOS Rust target, Clang, LLVM and `ARKET_DARWIN_SYSROOT` with open-source Darwin headers under `usr/include` (tested with Zig 0.15.2's `lib/libc/include/any-macos-any`). `ios-swift` runs shared Swift tests on the host and parses both iPhone targets. These checks produce no installable artifact.

Run `python3 -B scripts/forgejo/run.py cross` with Python 3.13+, Go, a C compiler, `file`, OpenSSL, GNU coreutils and Chromium's system libraries. The check builds the Windows x64 and macOS arm64 Go helpers and checks the iOS C stub against its header. It prepares each fixture separately, loads its content security policy, and drives the connection screen, page and worker in Chromium. The native connection bridge is mocked. The HTTPS, WebSocket and SOCKS traffic is real. The verifier requires the interruption, recovery and all eight observations including Direct `/finished`.

Keep the [native route](../.github/workflows/native-routes.yml) and [packaging](../.github/workflows/native.yml) jobs for the following checks.

| Target | Where to verify it |
| --- | --- |
| Windows | A Windows desktop session with WebView2 for the shell, installer and registry checks. [Dockur Windows](https://github.com/dockur/windows) runs a Windows VM using KVM. Keep management ports private and the Docker socket outside jobs. |
| macOS and iOS | One compatible Mac with [Xcode and the iOS Simulator](https://developer.apple.com/xcode/system-requirements/) can run both jobs in sequence. Check the mounted DMG and both WKWebViews there. Set `ENABLE_APPLE_BUILDS=true` on GitHub only when hosted Mac runners are available. |

For a small Windows worker, keep one offline, credential-free base disk on the HDD and use a disposable [QEMU overlay](https://www.qemu.org/docs/master/tools/qemu-img.html) per run. The overlay records changed blocks. A personal VM still exposes its files to the guest even with an overlay. Keep it separate from CI.

## How the jobs run

The [launcher](../scripts/forgejo/run.py) adapts the GitHub checks, browser shards and route tests to installed tools and local transfers. It checks every required step and the job result. Unknown actions stop the run. The launcher never invokes jobs that edit issues, publish releases or use production signing credentials.

Forgejo selects its own [package jobs](../scripts/forgejo/workflows.py). Both runners use [the same build script](../scripts/native-ci.sh) to stage the wallet, configure an edition and build the Linux archive or unsigned Android APK. The [package collector](../scripts/native-package.py) records the source revision and digest. GitHub signs Android releases on a separate runner. Forgejo generates a disposable key for each test APK.

The default is one job at a time because the fixtures use fixed loopback ports. The `go` and `integration` stages each start one PostgreSQL instance and relay. The `integration` stage includes the desktop and iOS route fixtures. Use `cross` to run just those fixtures.

For isolated parallel workers, use `--stage` with an ID from `--list` and `--output` for the run. Start with `build`. Copy its output into a separate directory per worker, run `go`, `integration` and each `playwright-N`, then return only their success records from `.passed/` to the build directory. Run `acceptance` there. It requires every stage to have passed against the same revision, mode and signed preview. Rebuilding the same commit with a new disposable key invalidates old records. Native builds apply the same check to `assets-NETWORK` before running any of the five platform builds for that network.

Use `--offline` inside a network-isolated worker with prepared npm, Go, browser, Bitcoin, relay and compiler caches. Native builds also need the Cargo registry and offline Gradle cache. This mode leaves out the live npm and Go vulnerability scans and uses fixtures for dependency monitoring. Network isolation belongs to the worker. A cache miss can fail the job.

Every transferred payload has a detached `.asc` signature. The disposable CI key travels with the files. This checks transfer integrity and **does not authenticate a release**. Never deploy these packages. Use [release signatures](signatures.md) for published downloads.

## Optional Forgejo server

[Fast checks](../.forgejo/workflows/fast-checks.yaml) run on a Docker runner labeled `docker` for pull requests and pushes to `main`. The [Linux qualification workflow](../.forgejo/workflows/linux.yml) is manual. Provide a single-use worker labeled `arket-linux` with the tools above, including `forgejo-runner` on `PATH`. Restrict the worker to trusted repositories and revisions. Keep it separate from personal machines and release infrastructure. Do not give a job access to the workstation Docker socket.

Select **Linux qualification → Run workflow** and choose a profile. The outer job verifies the commit, signatures and checksums of final test packages and retains them for one day using the [Forgejo artifact action](https://forgejo.org/docs/latest/user/actions/advanced-features/). Intermediate archives stay on the worker. Native installation and WebView testing still need the corresponding OS. GitHub retains the weekly dependency issue, release verification and publishing.

After changing a workflow or adapter, run `python3 -B -m unittest discover -s scripts/forgejo` and exercise the affected profile.
