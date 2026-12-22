# Extract the pinned Windows tools without running the installer or using Git Bash's GPG.
$ErrorActionPreference = 'Stop'
$version = '2.5.25'
$url = "https://www.gnupg.org/ftp/gcrypt/binary/gnupg-w32-${version}_20261209.exe"
$sha256 = '2924fd01ae92803a8bea9a0ee5ea3b04b92bf099666e8f40de326515872cdc04'
$root = (New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP "gnupg-$version")).FullName
$archive = Join-Path $root 'gnupg.exe'

Write-Host "Downloading native GnuPG $version for Windows"
curl.exe --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' `
    --connect-timeout 10 --max-time 45 --retry 1 --output $archive $url
if ($LASTEXITCODE -ne 0) { throw "GnuPG download failed (curl exit $LASTEXITCODE)." }
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256) {
    throw "GnuPG $version SHA-256 mismatch. Refusing to extract."
}

Write-Host 'Extracting verified GnuPG files in the job directory'
7z.exe x -y -bd -bso0 "-o$root" $archive
if ($LASTEXITCODE -ne 0) { throw "GnuPG extraction failed (7-Zip exit $LASTEXITCODE)." }

# Portable mode keeps the agent and its cache in this installation.
$bin = Join-Path $root 'bin'
New-Item -ItemType File -Path (Join-Path $bin 'gpgconf.ctl') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $root 'home'), (Join-Path $root 'usr/local/var/cache/gnupg') | Out-Null
foreach ($tool in 'gpg', 'gpg-agent', 'gpgconf') {
    Write-Host "Checking native $tool.exe"
    $exe = Join-Path $bin "$tool.exe"
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "GnuPG archive is missing $tool.exe." }
    $report = @(& $exe --version)
    if ($LASTEXITCODE -ne 0) { throw "$tool.exe --version failed (exit $LASTEXITCODE)." }
    if (($report[0] -split '\s+') -notcontains $version) { throw "Expected $tool.exe version $version." }
}
"ARKET_GNUPG_BIN=$bin" >> $env:GITHUB_ENV
