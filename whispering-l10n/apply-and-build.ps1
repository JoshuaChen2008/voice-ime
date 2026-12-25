param(
    [string]$WhisperingSrc = "",
    [string]$TargetDir = "",
    [string]$InstallDir = "",
    [string]$Vcvars = "",
    [string]$CmakeBin = "",
    [switch]$SkipInstall,
    [switch]$BundleNsis
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path $PSScriptRoot -Parent

function Resolve-WhisperingSrc([string]$Explicit) {
    if ($Explicit) { return $Explicit }
    if (Test-Path "D:\A1\whispering-src\apps\whispering") { return "D:\A1\whispering-src" }
    $sibling = Join-Path (Split-Path $repoRoot -Parent) "whispering-src"
    if (Test-Path (Join-Path $sibling "apps\whispering")) { return $sibling }
    $nested = Join-Path $repoRoot "_epicenter"
    if (Test-Path (Join-Path $nested "apps\whispering")) { return $nested }
    return "D:\A1\whispering-src"
}

function Resolve-VsInstallation {
    $vswhereCandidates = @(
        "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe",
        "${env:ProgramFiles}\Microsoft Visual Studio\Installer\vswhere.exe"
    ) | Where-Object { $_ -and (Test-Path $_) }

    foreach ($vswhere in $vswhereCandidates) {
        $installPath = (& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null | Select-Object -First 1)
        if ($installPath -and (Test-Path $installPath)) {
            return $installPath.Trim()
        }
    }

    foreach ($fallback in @(
        "C:\Program Files\Microsoft Visual Studio\18\Community",
        "C:\Program Files\Microsoft Visual Studio\18\BuildTools",
        "C:\Program Files\Microsoft Visual Studio\2022\Community",
        "C:\Program Files\Microsoft Visual Studio\2022\Professional",
        "C:\Program Files\Microsoft Visual Studio\2022\Enterprise",
        "C:\Program Files\Microsoft Visual Studio\2022\BuildTools"
    )) {
        if (Test-Path $fallback) { return $fallback }
    }
    return $null
}

$WhisperingSrc = Resolve-WhisperingSrc $WhisperingSrc
$appDir = Join-Path $WhisperingSrc "apps\whispering"
if (-not (Test-Path $appDir)) {
    throw "Whispering source not found at $appDir. Clone EpicenterHQ/epicenter at tag v7.11.0 (a6b15c28db9076742d7ae7014f8ec9f97aa615d1) or pass -WhisperingSrc <path>."
}

if (-not $TargetDir) {
    if (Test-Path "D:\A1\whispering-target") {
        $TargetDir = "D:\A1\whispering-target"
    } else {
        $TargetDir = Join-Path $appDir "src-tauri\target"
    }
}

if (-not $InstallDir) {
    if (Test-Path "D:\Whispering") {
        $InstallDir = "D:\Whispering"
    } else {
        $InstallDir = Join-Path $env:LOCALAPPDATA "Whispering"
    }
}

$vsInstall = $null
if (-not $Vcvars -or -not $CmakeBin) {
    $vsInstall = Resolve-VsInstallation
}

if (-not $Vcvars) {
    if ($vsInstall) {
        $candidate = Join-Path $vsInstall "VC\Auxiliary\Build\vcvars64.bat"
        if (Test-Path $candidate) { $Vcvars = $candidate }
    }
    if (-not $Vcvars) {
        throw "Could not locate Visual Studio vcvars64.bat. Install VS C++ Build Tools (2022/18) or pass -Vcvars <path>."
    }
} elseif (-not (Test-Path $Vcvars)) {
    throw "Specified -Vcvars not found: $Vcvars"
}

if (-not $CmakeBin) {
    $cmakeFromPath = Get-Command cmake.exe -ErrorAction SilentlyContinue
    if ($vsInstall) {
        $vsCmake = Join-Path $vsInstall "Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
        if (Test-Path (Join-Path $vsCmake "cmake.exe")) { $CmakeBin = $vsCmake }
    }
    if (-not $CmakeBin -and $cmakeFromPath) {
        $CmakeBin = Split-Path $cmakeFromPath.Source -Parent
    }
    if (-not $CmakeBin) {
        throw "Could not locate cmake.exe. Install CMake (or VS CMake Tools) or pass -CmakeBin <dir>."
    }
} elseif (-not (Test-Path $CmakeBin)) {
    throw "Specified -CmakeBin not found: $CmakeBin"
}

# 1. Copy runtime zh-CN dictionary and all added overlay/frontend/backend files.
$i18nDir = Join-Path $appDir "src\lib\i18n"
New-Item -ItemType Directory -Force -Path $i18nDir | Out-Null
Copy-Item -Force (Join-Path $PSScriptRoot "zh-cn.ts") (Join-Path $i18nDir "zh-cn.ts")

$extraFiles = Join-Path $PSScriptRoot "files"
if (Test-Path $extraFiles) {
    Copy-Item -Recurse -Force (Join-Path $extraFiles "*") $appDir
}

# 2. Apply tracked upstream.patch idempotently (covers tray zh-CN, overlay window, RMS meter, actions state machine).
$patchPath = Join-Path $PSScriptRoot "upstream.patch"
if (Test-Path $patchPath) {
    # On clean checkouts the reverse probe fails by design. With Stop, PS 5.1 treats even redirected stderr as terminating.
    git -C $WhisperingSrc apply --quiet --reverse --check $patchPath
    if ($LASTEXITCODE -eq 0) {
        Write-Host "upstream.patch already applied."
    } else {
        git -C $WhisperingSrc apply --check $patchPath
        if ($LASTEXITCODE -ne 0) {
            throw "upstream.patch failed to apply cleanly against $WhisperingSrc. Inspect local changes."
        }
        git -C $WhisperingSrc apply $patchPath
        if ($LASTEXITCODE -ne 0) { throw "Failed to apply upstream.patch" }
        Write-Host "Applied upstream.patch."
    }
}

# 2b. Stage bundled local ASR server scripts for Tauri bundle.resources (compiled into MSI/NSIS & validated by tauri_build).
$asrSrcDir = Join-Path $repoRoot "asr_server"
$asrStageDir = Join-Path $appDir "src-tauri\resources\asr_server"
New-Item -ItemType Directory -Force -Path $asrStageDir | Out-Null
foreach ($asset in @("server.py", "live_asr.py", "models.json")) {
    $srcAsset = Join-Path $asrSrcDir $asset
    if (-not (Test-Path $srcAsset)) {
        throw "Required bundled ASR resource not found at $srcAsset"
    }
    Copy-Item -Force $srcAsset (Join-Path $asrStageDir $asset)
}

# 3. Build production binary via Tauri CLI (must use tauri build so tauri/custom-protocol is enabled).
$proxy = [System.Net.WebRequest]::GetSystemWebProxy().GetProxy([Uri]"https://crates.io")
$proxyLines = if ($proxy.AbsoluteUri -ne "https://crates.io/") {
    "set `"HTTP_PROXY=$($proxy.AbsoluteUri)`"`r`nset `"HTTPS_PROXY=$($proxy.AbsoluteUri)`""
} else { "" }

$tauriBuildArgs = if ($BundleNsis) { "--bundles nsis" } else { "--no-bundle" }
$tmpUnsignedCfg = $null
if ($BundleNsis -and -not $env:TAURI_SIGNING_PRIVATE_KEY) {
    # Unsigned local NSIS builds should not fail when createUpdaterArtifacts is enabled in tauri.conf.json.
    $tmpUnsignedCfg = Join-Path $env:TEMP ("whispering_unsigned_nsis_" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".json")
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmpUnsignedCfg, '{"bundle":{"createUpdaterArtifacts":false}}', $utf8NoBom)
    $tauriBuildArgs = "$tauriBuildArgs --config `"$tmpUnsignedCfg`""
    Write-Host "TAURI_SIGNING_PRIVATE_KEY not set; building unsigned local NSIS installer (createUpdaterArtifacts disabled)."
}

$tmpBat = Join-Path $env:TEMP ("rebuild_whispering_zh_" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".bat")
$batContent = @"
@echo off
call "$Vcvars"
if errorlevel 1 exit /b 1
set "PATH=$CmakeBin;%PATH%"
set "CARGO_TARGET_DIR=$TargetDir"
set "NODE_ENV=production"
$proxyLines
cd /d "$appDir"
call bun x tauri build $tauriBuildArgs
"@
[System.IO.File]::WriteAllText($tmpBat, $batContent, [System.Text.Encoding]::ASCII)

try {
    cmd.exe /c $tmpBat
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed with exit code $LASTEXITCODE" }
} finally {
    Remove-Item $tmpBat -Force -ErrorAction SilentlyContinue
    if ($tmpUnsignedCfg) {
        Remove-Item $tmpUnsignedCfg -Force -ErrorAction SilentlyContinue
    }
}

$builtExe = Join-Path $TargetDir "release\whispering.exe"
$destExe = Join-Path $InstallDir "whispering.exe"
$backupExe = Join-Path $InstallDir "whispering.exe.orig"

if ($BundleNsis) {
    $nsisDir = Join-Path $TargetDir "release\bundle\nsis"
    Write-Host "Built NSIS installer bundle in $nsisDir"
}

if ($SkipInstall) {
    Write-Host "Built custom Whispering at $builtExe (skipped install to $destExe)"
    return
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Get-Process -Name "whispering" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
if ((Test-Path $destExe) -and -not (Test-Path $backupExe)) {
    Copy-Item $destExe $backupExe
}
Copy-Item -Force $builtExe $destExe
$installAsrDir = Join-Path $InstallDir "asr_server"
if (Test-Path -LiteralPath $installAsrDir) {
    foreach ($asset in @("server.py", "live_asr.py", "models.json")) {
        Copy-Item -Force (Join-Path $asrSrcDir $asset) (Join-Path $installAsrDir $asset)
    }
    Write-Host "Synced local asr_server/{server.py,live_asr.py,models.json} to $installAsrDir"
}
Write-Host "Installed custom Whispering to $destExe (original backup at $backupExe)"
