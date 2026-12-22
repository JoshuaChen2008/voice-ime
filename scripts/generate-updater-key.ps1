<#
.SYNOPSIS
    Generate a Tauri v2 Minisign keypair (>= @tauri-apps/cli 2.10.1) for GitHub Releases auto-update signing.

.DESCRIPTION
    Windows PowerShell 5.1 compatible helper that invokes `@tauri-apps/cli@^2.10.1` (avoiding the
    broken `@tauri-apps/cli` 2.9.3-2.10.0 passwordless key bug, tauri-apps/tauri#14829) and writes
    the private key outside any git repository (`%USERPROFILE%\.tauri\voice-ime-updater.key`).

    For security, this script NEVER reads, prints, or logs the private key file contents, and NEVER
    passes a plaintext password via `-p` CLI arguments (with `-WithPassword`, Tauri's own hidden TTY
    prompt is used directly).

.EXAMPLE
    .\scripts\generate-updater-key.ps1
    .\scripts\generate-updater-key.ps1 -Force
    .\scripts\generate-updater-key.ps1 -WithPassword
#>
[CmdletBinding()]
param(
    [string]$KeyPath = "",

    [string]$TauriCliSpec = "@tauri-apps/cli@^2.10.1",

    [switch]$WithPassword,

    [switch]$Force
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$minCliVersion = [version]"2.10.1"

if ([string]::IsNullOrWhiteSpace($KeyPath)) {
    $tauriDir = Join-Path $env:USERPROFILE ".tauri"
    $KeyPath = Join-Path $tauriDir "voice-ime-updater.key"
}

$pubPath = "$KeyPath.pub"
$keyDir = Split-Path -Parent $KeyPath

# Guard against accidentally placing the private key inside this git repository (directory-boundary safe).
$repoRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).Path
$repoRootPrefix = $repoRoot.TrimEnd("\", "/") + [System.IO.Path]::DirectorySeparatorChar
$fullKeyPath = [System.IO.Path]::GetFullPath($KeyPath)
if ($fullKeyPath.Equals($repoRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    $fullKeyPath.StartsWith($repoRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to generate private key inside repository ($repoRoot). Use a path outside git, e.g. `$env:USERPROFILE\.tauri\voice-ime-updater.key."
}

function Show-SetupInstructions {
    param(
        [Parameter(Mandatory = $true)][string]$PrivateKeyFile,
        [Parameter(Mandatory = $true)][string]$PublicKeyFile,
        [Parameter(Mandatory = $true)][bool]$UsedPassword
    )

    if (-not (Test-Path -LiteralPath $PublicKeyFile)) {
        throw "Public key file not found at $PublicKeyFile"
    }

    $pubKey = (Get-Content -LiteralPath $PublicKeyFile -Raw -Encoding UTF8).Trim()
    $keyIdNote = ""
    try {
        $decoded = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($pubKey))
        if ($decoded -match 'minisign public key:\s*([0-9A-F]{16})') {
            $keyIdNote = " (Key ID: $($Matches[1]))"
        }
    } catch {
        $keyIdNote = ""
    }

    Write-Host ""
    Write-Host "=== Tauri Updater Public Key$keyIdNote (safe to commit into tauri.conf.json) ==="
    Write-Host $pubKey
    Write-Host ""
    Write-Host "=== Next Steps ==="
    Write-Host "1. Put the public key above into apps/whispering/src-tauri/tauri.conf.json -> plugins.updater.pubkey (and refresh whispering-l10n/upstream.patch)."
    Write-Host "2. Keep the private key file safe and NEVER commit it to git:"
    Write-Host "   $PrivateKeyFile"
    Write-Host "3. Upload GitHub Actions Secrets to JoshuaChen2008/voice-ime without printing the key:"
    Write-Host "   Get-Content -LiteralPath `"$PrivateKeyFile`" -Raw | gh secret set TAURI_SIGNING_PRIVATE_KEY --repo JoshuaChen2008/voice-ime"
    if ($UsedPassword) {
        Write-Host "   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo JoshuaChen2008/voice-ime"
    } else {
        Write-Host "   (Generated without password; omit TAURI_SIGNING_PRIVATE_KEY_PASSWORD.)"
    }
}

function Configure-ProxyIfNeeded {
    if (-not [string]::IsNullOrWhiteSpace($env:HTTPS_PROXY) -or -not [string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) {
        return
    }
    try {
        $uri = [Uri]"https://registry.npmjs.org"
        $sysProxy = [System.Net.WebRequest]::GetSystemWebProxy()
        if ($null -ne $sysProxy -and (-not $sysProxy.IsBypassed($uri))) {
            $proxyUri = $sysProxy.GetProxy($uri)
            if ($null -ne $proxyUri -and $proxyUri.AbsoluteUri -ne $uri.AbsoluteUri) {
                $env:HTTP_PROXY = $proxyUri.AbsoluteUri
                $env:HTTPS_PROXY = $proxyUri.AbsoluteUri
            }
        }
    } catch {
        # Best effort only.
    }
}

if ((Test-Path -LiteralPath $KeyPath) -and (-not $Force)) {
    Write-Host "Updater private key already exists at $KeyPath (pass -Force to overwrite)."
    if (Test-Path -LiteralPath $pubPath) {
        Show-SetupInstructions -PrivateKeyFile $KeyPath -PublicKeyFile $pubPath -UsedPassword:$false
    } else {
        Write-Warning "Public key file $pubPath is missing; pass -Force to regenerate a new keypair."
    }
    exit 0
}

$bunxCmd = Get-Command "bunx" -ErrorAction SilentlyContinue
$bunCmd = Get-Command "bun" -ErrorAction SilentlyContinue
if ($null -eq $bunxCmd -and $null -eq $bunCmd) {
    throw "Bun (`bunx` / `bun`) is required to run $TauriCliSpec signer generate, but was not found on PATH."
}

$runnerExe = if ($null -ne $bunxCmd) { $bunxCmd.Source } else { $bunCmd.Source }
$runnerPrefix = if ($null -ne $bunxCmd) { @($TauriCliSpec) } else { @("x", $TauriCliSpec) }

Configure-ProxyIfNeeded

# Verify resolved @tauri-apps/cli version >= 2.10.1 (avoids tauri-apps/tauri#14829 bricked passwordless keys).
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $global:LASTEXITCODE = 0
    $verArgs = @()
    $verArgs += $runnerPrefix
    $verArgs += "--version"
    $verOut = & $runnerExe @verArgs 2>&1
    $verExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prevEap
}

$verText = (@($verOut) | ForEach-Object { [string]$_ }) -join "`n"
if ($verExit -ne 0 -or $verText -notmatch 'tauri-cli\s+(\d+\.\d+\.\d+)') {
    throw "Failed to determine @tauri-apps/cli version from '$TauriCliSpec' (exit $verExit): $verText"
}
$resolvedCliVer = [version]$Matches[1]
if ($resolvedCliVer -lt $minCliVersion) {
    throw "@tauri-apps/cli $resolvedCliVer is older than required $minCliVersion (affected by tauri-apps/tauri#14829 passwordless signing bug). Refusing to generate key."
}
Write-Host "Using @tauri-apps/cli $resolvedCliVer (>= $minCliVersion verified)"

if (-not [string]::IsNullOrWhiteSpace($keyDir) -and (-not (Test-Path -LiteralPath $keyDir))) {
    New-Item -ItemType Directory -Path $keyDir -Force | Out-Null
}

$argsList = New-Object System.Collections.Generic.List[string]
foreach ($p in $runnerPrefix) {
    $argsList.Add($p)
}
$argsList.Add("signer")
$argsList.Add("generate")
if (-not $WithPassword) {
    $argsList.Add("--ci")
}
$argsList.Add("-w")
$argsList.Add($KeyPath)
if ($Force) {
    $argsList.Add("-f")
}

Write-Host "Generating Minisign keypair at $KeyPath ..."
if ($WithPassword) {
    Write-Host "Tauri CLI will prompt interactively for a key password (never passed via CLI arguments)."
}

$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $global:LASTEXITCODE = 0
    if ($WithPassword) {
        # Run interactively so Tauri's hidden TTY prompt collects the password without exposing it in argv.
        & $runnerExe @argsList
    } else {
        # Discard raw CLI stdout/stderr so warnings do not trip PS 5.1 Stop and key output cannot leak.
        $null = & $runnerExe @argsList 2>&1
    }
    $exitCode = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prevEap
}

if ($exitCode -ne 0) {
    throw "tauri signer generate failed with exit code $exitCode."
}

if (-not (Test-Path -LiteralPath $KeyPath) -or (-not (Test-Path -LiteralPath $pubPath))) {
    throw "Key generation completed, but expected files were not created at $KeyPath / $pubPath."
}

Write-Host "Keypair generated successfully."
Show-SetupInstructions -PrivateKeyFile $KeyPath -PublicKeyFile $pubPath -UsedPassword:$WithPassword.IsPresent
