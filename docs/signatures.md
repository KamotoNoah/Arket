# Verify a download

Download the file and its matching `.asc`. For example, keep
`arket-mainnet-arm64.apk` and `arket-mainnet-arm64.apk.asc` in the same folder.
Obtain the release key's **full primary fingerprint** independently from the maintainers.
A public key inside the download alone cannot establish who signed it.

With the release public key imported into GnuPG, run the following command.
Check that GnuPG reports a good signature and the expected primary fingerprint.
If either check fails, leave the file unopened.

```sh
gpg --verify arket-mainnet-arm64.apk.asc arket-mainnet-arm64.apk
```

## Check an entire app download

Extract one `arket-<network>-<platform>` Actions ZIP per directory. Each contains
the package, `COMMIT`, `SHA256SUMS`, `RELEASE-KEY.gpg` and a detached signature
for each of those four files. From the repository root, use GnuPG and Python 3.11+
to verify the directory against the independently obtained fingerprint.

```sh
python3 .github/actions/signed-artifact/signatures.py verify /path/to/download 'FULL_PRIMARY_FINGERPRINT'
(cd /path/to/download && sha256sum --check SHA256SUMS)
```

The verifier uses a temporary keyring. Android gets its GPG signature after APK
signing and alignment checks. An iPhone IPA still requires Apple code signing.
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

The [release workflow](../.github/workflows/release-signatures.yml) handles
published releases and prereleases. It verifies existing signatures before
adding missing ones, then downloads and verifies each new signature. A daily
check catches missing pairs on published releases, including late uploads and
releases created by workflows using `GITHUB_TOKEN`. It also checks older releases
for gaps. Reserve the `.asc` suffix for detached signatures.

For [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases),
upload the assets to a draft first. Run **Verify and sign release assets** with
the numeric release ID and wait for success before publishing. To find the ID,
run `gh api repos/OWNER/REPO/releases --paginate --jq '.[] | [.id, .tag_name, .draft] | @tsv'`.
An automated publisher can call the same workflow with `release_id` and
`contents: write` before publishing. GitHub generates source archive links and
Actions ZIP containers separately. Signatures cover the attached assets and
the individual files inside Actions downloads.

## Add a workflow upload

Use [the signed artifact action](../.github/actions/signed-artifact/action.yml)
with a flat directory containing only the files to publish. The checks workflow
rejects direct calls to `actions/upload-artifact` elsewhere. Use `mode: ci` for
internal transfers and fixtures, which get disposable keys and `CI-KEY.gpg`.
These signatures check the transfer and carry no release authority. Use
`mode: release` only on a separate trusted runner with the environment above,
as in [Installed apps](../.github/workflows/native.yml).
