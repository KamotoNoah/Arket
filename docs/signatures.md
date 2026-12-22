# Verify a download

## Verify a release with KEYS

Place the artifact and its matching `.asc` beside [`KEYS`](../KEYS) in the
repository root. Inspect the release key before importing it.

```sh
gpg --show-keys --with-fingerprint KEYS
```

Confirm the full **primary fingerprint** with the maintainers through an
independent channel. Ignoring spaces, it must match
`23A1E21F0EE27DFEDE83B69ADFF19FB96C9EEB32`. Stop if the key is missing or differs.

Use GnuPG's [`--assert-signer`](https://www.gnupg.org/documentation/manuals/gnupg/GPG-Configuration-Options.html#index-assert_002dsigner)
to require that signer. Substitute your artifact and signature filenames below.

```sh
gpg --import KEYS &&
  gpg --assert-signer 23A1E21F0EE27DFEDE83B69ADFF19FB96C9EEB32 \
    --verify arket-mainnet-arm64.apk.asc arket-mainnet-arm64.apk
```

Only open the artifact if the command succeeds and GnuPG reports a good signature.

## Check an entire app download

Extract one `arket-<network>-<platform>` Actions ZIP per directory. Each contains
the package, `BUILD.json`, `COMMIT`, `SHA256SUMS`, `RELEASE-KEY.gpg` and a detached
signature for each of those five files. From the repository root, use GnuPG and Python 3.11+
to verify the directory against the independently obtained fingerprint.

```sh
python3 .github/actions/signed-artifact/signatures.py verify /path/to/download 'FULL_PRIMARY_FINGERPRINT' &&
  (cd /path/to/download && sha256sum --check SHA256SUMS)
```

The verifier uses a temporary keyring. The checksums cover the package and
`BUILD.json`. Check the manifest's network, target and commit against the release
you intended to download. It also records tool versions and input hashes.
For Android, `sha256` identifies the final signed APK and `inputs["unsigned.apk"]`
identifies the build before signing. An iPhone IPA still requires Apple code signing.
Any change to the package bytes requires a new signature.

## Configure signing on GitHub

Create a GitHub Actions environment named `release-signing`. Restrict its deployment
branches and tags to trusted release sources. Set these values in that environment.

| Name | Kind | Value |
| --- | --- | --- |
| `GPG_PRIVATE_KEY` | Secret | ASCII-armored, passphrase-protected private signing key or signing subkey export, including the armor lines |
| `GPG_PASSPHRASE` | Secret | Passphrase for that key |
| `GPG_FINGERPRINT` | Variable | Full primary fingerprint, including when using a signing subkey |

Keep the primary private key offline when using a signing subkey. Publish the
public key and fingerprint through a trusted channel. Keep private exports
outside the checkout. A missing secret or mismatched fingerprint stops signing.

The [release workflow](../.github/workflows/release-signatures.yml) runs when
a release or prerelease is published, edited or released. It verifies existing
signatures before adding missing ones, then downloads and verifies each new
signature. Reserve the `.asc` suffix for detached signatures.

For late uploads or releases created using `GITHUB_TOKEN`, run **Verify and
sign release assets** with the numeric release ID after uploading the files.

For [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases),
upload the assets to a draft first. Run **Verify and sign release assets** with
the numeric release ID and wait for success before publishing. To find the ID,
run `gh api repos/OWNER/REPO/releases --paginate --jq '.[] | [.id, .tag_name, .draft] | @tsv'`.

GitHub generates source archive links and Actions ZIP containers separately.
Signatures cover the attached assets and the individual files inside Actions
downloads.

## Recover from a wrong signing key

If verification rejects a signature, compare the asset with the final
`arket-<network>-<platform>` download from the trusted **Installed apps** run.
Verify that download against the release fingerprint above. A `candidate-*` or
`ci-*` download uses a disposable key.

For an editable release, restore the verified artifact and its matching release
`.asc` together, then rerun **Verify and sign release assets**. If the bytes
differ, investigate before publishing anything. For an immutable release,
publish a corrected release. The job never replaces an existing signature.

## Add a workflow upload

Use [the signed artifact action](../.github/actions/signed-artifact/action.yml)
with a flat directory containing only the files to publish. The checks workflow
rejects direct calls to `actions/upload-artifact` elsewhere. Use `mode: ci` for
internal transfers and fixtures, which get disposable keys and `CI-KEY.gpg`.
These signatures check the transfer and carry no release authority. Use
`mode: release` only on a separate trusted runner with the environment above,
as in [Installed apps](../.github/workflows/native.yml).
