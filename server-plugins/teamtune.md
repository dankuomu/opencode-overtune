# TeamTune CLI for Overtune 0.8.4

TeamTune delegation and HyperTune media receipts need a patched OpenCode service. The stock npm CLI fetched by `scripts/fetch-cli.mjs` does not implement these extensions. Use the same Desktop commit on every platform and build the CLI below **before** packaging. Do not publish a stock-CLI build as 0.8.4.

## Server source

From the Overtune checkout, with Git and Bun 1.4.4 installed, use a new sibling directory. Run each step only if the preceding one succeeded:

```sh
git init ../teamtune-server
git -C ../teamtune-server fetch --depth=1 https://github.com/anomalyco/opencode.git 63964652e4057c37bb993ce18923a1c275b98997
git -C ../teamtune-server checkout --detach FETCH_HEAD
git -C ../teamtune-server apply --index ../opencode-overtune/server-plugins/teamtune.patch
git -C ../teamtune-server write-tree
```

Adjust `../opencode-overtune` if the desktop folder has a different name. Require tree `a2c38c6ebe898902ad698bcaa9c3169315523b11` (server revision `b208437f79f095ecfe0bb0e0b750dc7b3fbb4d43`). No push to the upstream repository is needed.

## Windows x64

Run from the same clean Desktop checkout in PowerShell 7 with the Rust MSVC toolchain, Windows SDK, CMake, Ninja and Node installed. Use a fresh output folder. The two package passes keep the desktop installer format while replacing the npm CLI with the patched executable.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$server = (Resolve-Path ../teamtune-server).Path
if ((git -C $server write-tree) -ne 'a2c38c6ebe898902ad698bcaa9c3169315523b11') { throw 'Wrong server tree' }
git -C $server diff --exit-code
$out = Join-Path $env:TEMP ('ot084-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$cliVersion = '0.0.0-teamtune-b208437f79'
Push-Location $server
try {
    bun install --frozen-lockfile --ignore-scripts
    $env:OPENCODE_CHANNEL = 'teamtune'
    $env:OPENCODE_VERSION = $cliVersion
    $env:OPENCODE_TARGET = 'windows-x64-baseline'
    $env:OPENCODE_MODELS_SNAPSHOT = "$server/packages/core/src/models-dev/snapshot.txt"
    bun run --cwd packages/cli script/build.ts --skip-install --skip-web-ui "--outdir=$out/cli"
} finally { Pop-Location }
$cli = "$out/cli/cli-windows-x64-baseline/bin/opencode.exe"
if ((& $cli --version) -ne "opencode v$cliVersion") { throw 'Wrong CLI version' }
$env:OPENCODE_RUNE_COMMIT = git rev-parse HEAD
$env:OPENCODE_RUNE_VERSION = '0.8.4'
$env:OVERTUNE_SEQUENCE = '33'
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'overtune-stable'
$env:OPENCODE_RUNE_APP_NAME = 'Overtune'
$env:OPENCODE_RUNE_WINDOW_TITLE = 'Overtune'
$env:OPENCODE_RUNE_BUNDLE_ID = 'io.github.dankuomu.overtune'
$env:OPENCODE_RUNE_URL_SCHEME = 'overtune'
$env:OPENCODE_RUNE_COPYRIGHT = 'dankuomu (Overtune), Anomaly (OpenCode)'
$env:OPENCODE_RUNE_BUNDLE_CLI = '0'
pwsh -NoProfile -File apps/installer/scripts/package.ps1 -Out $out -Arch x64 -StageOnly
$stage = Join-Path $out 'stage'
Copy-Item $cli "$stage/opencode-cli.exe"
Set-Content "$stage/opencode-cli.version" $cliVersion -Encoding ascii
$entries = @(Get-ChildItem -LiteralPath $stage | Sort-Object Name | ForEach-Object Name)
$payload = Join-Path $out 'Overtune-0.8.4.tar.zst'
& "$env:SystemRoot\System32\tar.exe" --format paxr --zstd --options 'zstd:compression-level=19,zstd:threads=0' -cf $payload -C $stage -- @entries
pwsh -NoProfile -File apps/installer/scripts/package.ps1 -Out $out -Arch x64 -Payload $payload
Get-FileHash "$out/OpenCode-Rune-0.8.4-windows-x64-setup.exe"
```

## macOS

In the verified server checkout, run `bun install --frozen-lockfile --ignore-scripts --os='*' --cpu='*'` for cross-compilation. Set `OPENCODE_CHANNEL=teamtune`, `OPENCODE_VERSION=0.0.0-teamtune-b208437f79`, `OPENCODE_MODELS_SNAPSHOT` to the absolute path of `packages/core/src/models-dev/snapshot.txt`, and `OPENCODE_TARGET` to `darwin-arm64` or `darwin-x64-baseline`. Use a new output directory per architecture:

```sh
bun run --cwd packages/cli script/build.ts --skip-install --skip-web-ui --outdir="$CLI_OUT"
```

Set the same Stable identity, version and sequence as on Windows, with `OPENCODE_RUNE_BUNDLE_CLI=0`. Run `apps/desktop/scripts/set-crate-version.sh` and `apps/desktop/scripts/build-app.sh` per the [macOS workflow](../.github/workflows/overtune-sign.yml). Before creating the DMG, copy `$CLI_OUT/cli-$OPENCODE_TARGET/bin/opencode` to `Contents/Resources/opencode-cli`, write the CLI version without the `v` prefix to `Contents/Resources/opencode-cli.version`, sign the CLI and re-sign the app. Verify both architectures, signatures and `--version` outputs before distribution.
