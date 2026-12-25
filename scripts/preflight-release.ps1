<#
.SYNOPSIS
    Pre-flight release validator for JoshuaChen2008/voice-ime (Windows PowerShell 5.1 compatible).

.DESCRIPTION
    Verifies repository readiness before pushing or tagging a GitHub Release:
      1. Clean git working tree (or warns when -AllowDirty is specified)
      2. Optional semver release tag format (> 7.11.0) and local uniqueness
      3. whispering-l10n/upstream.patch presence and strict LF line endings (no CRLF)
      4. Local Minisign private key existence (NEVER reads or prints its content),
         .key.pub exact match against the pubkey in whispering-l10n/upstream.patch,
         updater endpoint match, and non-upstream branding (publisher/homepage) check
      5. asr_server/models.json schema & checksum format validation + requirements.txt check
      6. asr_server/server.py Python syntax check (py_compile if Python is available)
      7. PowerShell AST syntax checks on scripts/*.ps1, whispering-l10n/apply-and-build.ps1,
         and asr_server/start-asr.ps1
      8. AGPLv3 LICENSE and THIRD_PARTY_NOTICES.md compliance checks
      9. Tracked-file secret and private-key hygiene scan (reports file:line only)
     10. Optional -CheckGitHub checks (gh auth, origin remote, repo, Actions secret presence,
         and remote tag/release availability)

.EXAMPLE
    .\scripts\preflight-release.ps1
    .\scripts\preflight-release.ps1 -AllowDirty
    .\scripts\preflight-release.ps1 -CheckGitHub -Tag v7.12.0
#>
[CmdletBinding()]
param(
    [switch]$AllowDirty,

    [switch]$CheckGitHub,

    [string]$Tag = "",

    [string]$KeyPath = "",

    [string]$Repo = "JoshuaChen2008/voice-ime",

    [string]$PythonExe = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).Path
$repoRootPrefix = $repoRoot.TrimEnd("\", "/") + [System.IO.Path]::DirectorySeparatorChar

if ([string]::IsNullOrWhiteSpace($KeyPath)) {
    $KeyPath = Join-Path (Join-Path $env:USERPROFILE ".tauri") "voice-ime-updater.key"
}
$pubPath = "$KeyPath.pub"

$passCount = 0
$warnCount = 0
$failCount = 0

function Write-CheckPass {
    param([Parameter(Mandatory = $true)][string]$Name, [string]$Detail = "")
    $script:passCount++
    if ([string]::IsNullOrWhiteSpace($Detail)) {
        Write-Host "[PASS] $Name" -ForegroundColor Green
    } else {
        Write-Host "[PASS] ${Name}: $Detail" -ForegroundColor Green
    }
}

function Write-CheckWarn {
    param([Parameter(Mandatory = $true)][string]$Name, [string]$Detail = "")
    $script:warnCount++
    if ([string]::IsNullOrWhiteSpace($Detail)) {
        Write-Host "[WARN] $Name" -ForegroundColor Yellow
    } else {
        Write-Host "[WARN] ${Name}: $Detail" -ForegroundColor Yellow
    }
}

function Write-CheckFail {
    param([Parameter(Mandatory = $true)][string]$Name, [string]$Detail = "")
    $script:failCount++
    if ([string]::IsNullOrWhiteSpace($Detail)) {
        Write-Host "[FAIL] $Name" -ForegroundColor Red
    } else {
        Write-Host "[FAIL] ${Name}: $Detail" -ForegroundColor Red
    }
}

function Invoke-NativeCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $global:LASTEXITCODE = 0
        $output = & $FilePath @Arguments 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $lines = @()
    if ($null -ne $output) {
        foreach ($item in @($output)) {
            $lines += [string]$item
        }
    }
    return [PSCustomObject]@{
        ExitCode = $code
        Lines    = $lines
        Text     = ($lines -join "`n").Trim()
    }
}

function Find-PythonCommand {
    param([string]$ExplicitPath = "")
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        if (Test-Path -LiteralPath $ExplicitPath) {
            return [PSCustomObject]@{ Exe = $ExplicitPath; PrefixArgs = @() }
        }
        return $null
    }

    $pyCmd = Get-Command "python" -ErrorAction SilentlyContinue
    if ($null -ne $pyCmd) {
        return [PSCustomObject]@{ Exe = $pyCmd.Source; PrefixArgs = @() }
    }

    $pyLauncher = Get-Command "py" -ErrorAction SilentlyContinue
    if ($null -ne $pyLauncher) {
        return [PSCustomObject]@{ Exe = $pyLauncher.Source; PrefixArgs = @("-3") }
    }

    $venvPy = "D:\Whispering\asr-venv\Scripts\python.exe"
    if (Test-Path -LiteralPath $venvPy) {
        return [PSCustomObject]@{ Exe = $venvPy; PrefixArgs = @() }
    }

    return $null
}

Write-Host "=== voice-ime Release Pre-Flight ==="
Write-Host "RepoRoot : $repoRoot"
if (-not [string]::IsNullOrWhiteSpace($Tag)) {
    Write-Host "Tag      : $Tag"
}
Write-Host ""

# ---------------------------------------------------------------------------
# 1. Git working tree cleanliness (read-only --no-optional-locks)
# ---------------------------------------------------------------------------
$gitCmd = Get-Command "git" -ErrorAction SilentlyContinue
if ($null -eq $gitCmd) {
    Write-CheckFail "Git CLI" "git was not found on PATH."
} else {
    $statusRes = Invoke-NativeCapture -FilePath $gitCmd.Source -Arguments @("--no-optional-locks", "-C", $repoRoot, "status", "--porcelain")
    if ($statusRes.ExitCode -ne 0) {
        Write-CheckFail "Git working tree" "git status failed (exit $($statusRes.ExitCode)): $($statusRes.Text)"
    } else {
        $dirtyLines = @($statusRes.Lines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($dirtyLines.Count -eq 0) {
            Write-CheckPass "Git working tree" "clean"
        } elseif ($AllowDirty) {
            Write-CheckWarn "Git working tree" "$($dirtyLines.Count) uncommitted/untracked item(s) (allowed by -AllowDirty)"
        } else {
            Write-CheckFail "Git working tree" "$($dirtyLines.Count) uncommitted/untracked item(s). Commit/stash or pass -AllowDirty for dry-runs."
        }
    }
}

# ---------------------------------------------------------------------------
# 2. Optional target Tag format & local uniqueness
# ---------------------------------------------------------------------------
if (-not [string]::IsNullOrWhiteSpace($Tag)) {
    $trimmedTag = $Tag.Trim()
    if ($trimmedTag -notmatch '^v(\d+\.\d+\.\d+)$') {
        Write-CheckFail "Release tag format" "'$trimmedTag' does not match vX.Y.Z (e.g. v7.12.0)"
    } else {
        $verStr = $Matches[1]
        if ([version]$verStr -le [version]"7.11.0") {
            Write-CheckFail "Release tag version" "$verStr must be strictly greater than upstream base 7.11.0"
        } else {
            $tagOk = $true
            if ($null -ne $gitCmd) {
                $localTagRes = Invoke-NativeCapture -FilePath $gitCmd.Source -Arguments @("--no-optional-locks", "-C", $repoRoot, "tag", "--list", $trimmedTag)
                if ($localTagRes.ExitCode -eq 0 -and (-not [string]::IsNullOrWhiteSpace($localTagRes.Text))) {
                    Write-CheckWarn "Local git tag" "tag '$trimmedTag' already exists locally"
                    $tagOk = $false
                }
            }
            if ($tagOk) {
                Write-CheckPass "Release tag" "$trimmedTag (version $verStr > 7.11.0, available locally)"
            }
        }
    }
}

# ---------------------------------------------------------------------------
# 3. whispering-l10n/upstream.patch existence & strict LF line endings
# ---------------------------------------------------------------------------
$patchPath = Join-Path (Join-Path $repoRoot "whispering-l10n") "upstream.patch"
$patchText = ""
if (-not (Test-Path -LiteralPath $patchPath)) {
    Write-CheckFail "upstream.patch" "missing at $patchPath"
} else {
    $patchBytes = [System.IO.File]::ReadAllBytes($patchPath)
    if ($patchBytes.Length -eq 0) {
        Write-CheckFail "upstream.patch" "file is empty"
    } else {
        $crlfCount = 0
        for ($i = 0; $i -lt ($patchBytes.Length - 1); $i++) {
            if ($patchBytes[$i] -eq 13 -and $patchBytes[$i + 1] -eq 10) {
                $crlfCount++
            }
        }
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $patchText = [System.IO.File]::ReadAllText($patchPath, $utf8NoBom)
        if ($crlfCount -gt 0) {
            Write-CheckFail "upstream.patch line endings" "found $crlfCount CRLF line ending(s); must be LF-only (check .gitattributes and regenerate patch)"
        } else {
            Write-CheckPass "upstream.patch" "exists ($($patchBytes.Length) bytes), strict LF"
        }
    }
}

# ---------------------------------------------------------------------------
# 4. Local Minisign keypair (NEVER read private key!) + pubkey/branding guard
# ---------------------------------------------------------------------------
$fullKeyPath = [System.IO.Path]::GetFullPath($KeyPath)
if ($fullKeyPath.Equals($repoRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    $fullKeyPath.StartsWith($repoRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-CheckFail "Updater private key location" "key path must be outside git repository ($fullKeyPath)"
} elseif (-not (Test-Path -LiteralPath $KeyPath)) {
    Write-CheckFail "Updater private key" "not found at $KeyPath (run scripts/generate-updater-key.ps1)"
} else {
    $keySize = (Get-Item -LiteralPath $KeyPath).Length
    if ($keySize -le 0) {
        Write-CheckFail "Updater private key" "file is empty at $KeyPath"
    } else {
        Write-CheckPass "Updater private key" "present outside repo ($KeyPath, $keySize bytes; contents not read)"
    }
}

if (-not (Test-Path -LiteralPath $pubPath)) {
    Write-CheckFail "Updater public key" "missing at $pubPath"
} else {
    $pubRaw = (Get-Content -LiteralPath $pubPath -Raw -Encoding UTF8).Trim()
    $pubBase64 = $pubRaw
    if ($pubRaw.StartsWith("untrusted comment:", [System.StringComparison]::Ordinal)) {
        $normPub = ($pubRaw -replace "`r`n", "`n").TrimEnd("`n") + "`n"
        $pubBase64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($normPub))
    }

    $decodedPub = ""
    $pubFormatOk = $false
    $keyId = ""
    try {
        $decodedPub = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($pubBase64))
        if ($decodedPub -match '^untrusted comment: minisign public key: ([0-9A-F]{16})\r?\nRW[A-Za-z0-9+/=]+\r?$') {
            $pubFormatOk = $true
            $keyId = $Matches[1]
        }
    } catch {
        $pubFormatOk = $false
    }

    if (-not $pubFormatOk) {
        Write-CheckFail "Updater public key format" "$pubPath does not contain a valid Base64 minisign public key"
    } elseif ($decodedPub.Contains("50C15F12E8D7840A")) {
        Write-CheckFail "Updater public key" "public key matches upstream Braden Wong Key ID 50C15F12E8D7840A"
    } elseif ($decodedPub.Contains("434EEC8A9F132918")) {
        Write-CheckFail "Updater public key" "public key matches broken @tauri-apps/cli 2.9.6 Key ID 434EEC8A9F132918 (regenerate with scripts/generate-updater-key.ps1)"
    } elseif ([string]::IsNullOrWhiteSpace($patchText)) {
        Write-CheckFail "Updater pubkey vs upstream.patch" "cannot compare because upstream.patch was unavailable"
    } else {
        $inTauriConf = $false
        $patchPubkey = ""
        $patchEndpoint = ""
        $patchPublisher = ""
        $patchHomepage = ""
        $sawUpstreamPublisherContext = $false
        foreach ($line in ($patchText -split "`r?`n")) {
            if ($line -match '^diff --git a/(.+?) b/(.+)$') {
                $inTauriConf = ($Matches[2] -like "*src-tauri/tauri.conf.json")
                continue
            }
            if (-not $inTauriConf) {
                continue
            }
            if ($line -match '^\+\s*"pubkey"\s*:\s*"([^"]+)"') {
                $patchPubkey = $Matches[1]
            }
            if ($line -match '^\+\s*"(https://[^"]+latest\.json)"') {
                $patchEndpoint = $Matches[1]
            }
            if ($line -match '^\+\s*"publisher"\s*:\s*"([^"]+)"') {
                $patchPublisher = $Matches[1]
            }
            if ($line -match '^\s+"publisher"\s*:\s*"Braden Wong"') {
                $sawUpstreamPublisherContext = $true
            }
            if ($line -match '^\+\s*"homepage"\s*:\s*"([^"]+)"') {
                $patchHomepage = $Matches[1]
            }
        }

        if ([string]::IsNullOrWhiteSpace($patchPubkey)) {
            Write-CheckFail "Updater pubkey vs upstream.patch" "no added + `"pubkey`" entry found in tauri.conf.json diff inside upstream.patch"
        } elseif ($patchPubkey -ne $pubBase64) {
            Write-CheckFail "Updater pubkey vs upstream.patch" "pubkey in $pubPath (Key ID $keyId) does not match tauri.conf.json diff in upstream.patch"
        } else {
            Write-CheckPass "Updater pubkey match" "Key ID $keyId matches upstream.patch tauri.conf.json"
        }

        $expectedEndpoint = "https://github.com/$Repo/releases/latest/download/latest.json"
        if ([string]::IsNullOrWhiteSpace($patchEndpoint)) {
            Write-CheckFail "Updater endpoint in upstream.patch" "no added + latest.json endpoint found in tauri.conf.json diff"
        } elseif ($patchEndpoint -ne $expectedEndpoint) {
            Write-CheckFail "Updater endpoint in upstream.patch" "expected '$expectedEndpoint', got '$patchEndpoint'"
        } else {
            Write-CheckPass "Updater endpoint" $patchEndpoint
        }

        if ($sawUpstreamPublisherContext -or $patchPublisher -match 'Braden Wong') {
            Write-CheckFail "Installer branding in upstream.patch" "tauri.conf.json still sets publisher to Braden Wong"
        } elseif ([string]::IsNullOrWhiteSpace($patchPublisher)) {
            Write-CheckFail "Installer branding in upstream.patch" "tauri.conf.json diff does not override upstream publisher from Braden Wong"
        } elseif ([string]::IsNullOrWhiteSpace($patchHomepage) -or $patchHomepage -notmatch [regex]::Escape($Repo) -or $patchHomepage -match 'whispering\.epicenter\.so') {
            Write-CheckFail "Installer branding in upstream.patch" "tauri.conf.json homepage must point to $Repo (got '$patchHomepage')"
        } else {
            Write-CheckPass "Installer branding" "publisher='$patchPublisher', homepage='$patchHomepage'"
        }
    }
}

# ---------------------------------------------------------------------------
# 5. asr_server/models.json & asr_server/requirements.txt validation
# ---------------------------------------------------------------------------
$manifestPath = Join-Path (Join-Path $repoRoot "asr_server") "models.json"
if (-not (Test-Path -LiteralPath $manifestPath)) {
    Write-CheckFail "asr_server/models.json" "missing at $manifestPath"
} else {
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $models = @($manifest.models)
        if ([int]$manifest.schema_version -lt 1) {
            throw "schema_version must be >= 1"
        }
        if ($models.Count -eq 0) {
            throw "models array is empty"
        }
        $hfMirrorProp = $manifest.mirrors.PSObject.Properties["hf-mirror"]
        $hfProp = $manifest.mirrors.PSObject.Properties["huggingface"]
        if ($null -eq $hfProp -or $null -eq $hfMirrorProp) {
            throw "mirrors must include both 'huggingface' and 'hf-mirror'"
        }
        $modelIds = @()
        foreach ($m in $models) {
            if ([string]::IsNullOrWhiteSpace([string]$m.id) -or [string]::IsNullOrWhiteSpace([string]$m.filename) -or [string]::IsNullOrWhiteSpace([string]$m.repo) -or [string]::IsNullOrWhiteSpace([string]$m.license)) {
                throw "model entry missing required fields (id/filename/repo/license)"
            }
            if ([int64]$m.size_bytes -le 0) {
                throw "model '$($m.id)' has invalid size_bytes"
            }
            if ([string]$m.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
                throw "model '$($m.id)' has invalid 64-hex sha256"
            }
            $modelIds += [string]$m.id
        }
        if ($modelIds -notcontains [string]$manifest.default_model) {
            throw "default_model '$($manifest.default_model)' not found in models"
        }
        Write-CheckPass "asr_server/models.json" "$($models.Count) models valid (default: $($manifest.default_model))"
    } catch {
        Write-CheckFail "asr_server/models.json" $_.Exception.Message
    }
}

$reqPath = Join-Path (Join-Path $repoRoot "asr_server") "requirements.txt"
if (-not (Test-Path -LiteralPath $reqPath)) {
    Write-CheckFail "asr_server/requirements.txt" "missing at $reqPath"
} else {
    $reqText = Get-Content -LiteralPath $reqPath -Raw -Encoding UTF8
    $missingDeps = @()
    foreach ($dep in @("fastapi", "uvicorn", "python-multipart", "numpy", "websockets", "transcribe-cpp")) {
        if ($reqText -notmatch ("(?im)^\s*" + [regex]::Escape($dep) + "\b")) {
            $missingDeps += $dep
        }
    }
    if ($missingDeps.Count -gt 0) {
        Write-CheckFail "asr_server/requirements.txt" "missing required dependency line(s): $($missingDeps -join ', ')"
    } else {
        Write-CheckPass "asr_server/requirements.txt" "present with FastAPI, Uvicorn, python-multipart, NumPy, websockets, and transcribe-cpp"
    }
}

# ---------------------------------------------------------------------------
# 6. asr_server/{server,live_asr}.py syntax check (py_compile to temp path, no repo clutter)
# ---------------------------------------------------------------------------
$pyInfo = Find-PythonCommand -ExplicitPath $PythonExe
foreach ($pyRel in @("asr_server\server.py", "asr_server\live_asr.py")) {
    $pyFullPath = Join-Path $repoRoot $pyRel
    $pyLabel = $pyRel -replace "\\", "/"
    if (-not (Test-Path -LiteralPath $pyFullPath)) {
        Write-CheckFail $pyLabel "missing at $pyFullPath"
    } elseif ($null -eq $pyInfo) {
        Write-CheckWarn "$pyLabel syntax" "Python not found on PATH; skipped py_compile"
    } else {
        $tmpPyc = Join-Path $env:TEMP ("voice_ime_preflight_" + [Guid]::NewGuid().ToString("N") + ".pyc")
        try {
            $pyArgs = @()
            $pyArgs += $pyInfo.PrefixArgs
            $pyArgs += @("-c", "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)", $pyFullPath, $tmpPyc)
            $pyRes = Invoke-NativeCapture -FilePath $pyInfo.Exe -Arguments $pyArgs
            if ($pyRes.ExitCode -ne 0) {
                Write-CheckFail "$pyLabel syntax" $pyRes.Text
            } else {
                Write-CheckPass "$pyLabel syntax" "py_compile OK ($($pyInfo.Exe))"
            }
        } finally {
            if (Test-Path -LiteralPath $tmpPyc) {
                Remove-Item -LiteralPath $tmpPyc -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

# ---------------------------------------------------------------------------
# 7. PowerShell AST syntax checks
# ---------------------------------------------------------------------------
$psTargets = New-Object System.Collections.Generic.List[System.IO.FileInfo]
foreach ($f in (Get-ChildItem -Path (Join-Path $repoRoot "scripts\*.ps1") -ErrorAction SilentlyContinue)) {
    $psTargets.Add($f)
}
$applyBuildPath = Join-Path (Join-Path $repoRoot "whispering-l10n") "apply-and-build.ps1"
if (Test-Path -LiteralPath $applyBuildPath) {
    $psTargets.Add((Get-Item -LiteralPath $applyBuildPath))
} else {
    Write-CheckFail "PowerShell AST" "missing required script $applyBuildPath"
}
$startAsrPath = Join-Path (Join-Path $repoRoot "asr_server") "start-asr.ps1"
if (Test-Path -LiteralPath $startAsrPath) {
    $psTargets.Add((Get-Item -LiteralPath $startAsrPath))
}

$astErrors = New-Object System.Collections.Generic.List[string]
foreach ($psFile in $psTargets) {
    $tokens = $null
    $errs = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($psFile.FullName, [ref]$tokens, [ref]$errs)
    if ($errs.Count -gt 0) {
        $rel = $psFile.FullName.Substring($repoRoot.Length).TrimStart("\", "/")
        $astErrors.Add("${rel}: $($errs[0].Message) (line $($errs[0].Extent.StartLineNumber))")
    }
}
if ($astErrors.Count -gt 0) {
    Write-CheckFail "PowerShell AST" ($astErrors -join "; ")
} else {
    Write-CheckPass "PowerShell AST" "$($psTargets.Count) script(s) parsed cleanly"
}

# ---------------------------------------------------------------------------
# 8. AGPLv3 LICENSE & THIRD_PARTY_NOTICES.md checks
# ---------------------------------------------------------------------------
$licensePath = Join-Path $repoRoot "LICENSE"
if (-not (Test-Path -LiteralPath $licensePath)) {
    Write-CheckFail "LICENSE" "missing at repo root"
} else {
    $licText = Get-Content -LiteralPath $licensePath -Raw -Encoding UTF8
    if ($licText -match "GNU AFFERO GENERAL PUBLIC LICENSE" -and $licText -match "Version 3, 19 November 2007") {
        Write-CheckPass "LICENSE" "GNU AGPLv3 present"
    } else {
        Write-CheckFail "LICENSE" "does not appear to contain GNU AGPLv3 text"
    }
}

$noticesPath = Join-Path $repoRoot "THIRD_PARTY_NOTICES.md"
if (-not (Test-Path -LiteralPath $noticesPath)) {
    Write-CheckFail "THIRD_PARTY_NOTICES.md" "missing at repo root"
} else {
    $noticesText = Get-Content -LiteralPath $noticesPath -Raw -Encoding UTF8
    $missingTerms = @()
    foreach ($term in @("EpicenterHQ/epicenter", "Braden Wong", "Qwen3-ASR", "Cohere", "transcribe-cpp", "Tauri")) {
        if ($noticesText -notmatch [regex]::Escape($term)) {
            $missingTerms += $term
        }
    }
    if ($missingTerms.Count -gt 0) {
        Write-CheckFail "THIRD_PARTY_NOTICES.md" "missing expected attribution term(s): $($missingTerms -join ', ')"
    } else {
        Write-CheckPass "THIRD_PARTY_NOTICES.md" "present with upstream and third-party notices"
    }
}

# ---------------------------------------------------------------------------
# 9. Tracked-file secret & private-key hygiene scan
# ---------------------------------------------------------------------------
if ($null -ne $gitCmd) {
    $lsRes = Invoke-NativeCapture -FilePath $gitCmd.Source -Arguments @("--no-optional-locks", "-C", $repoRoot, "ls-files")
    if ($lsRes.ExitCode -ne 0) {
        Write-CheckFail "Secret scan" "git ls-files failed: $($lsRes.Text)"
    } else {
        $trackedFiles = @($lsRes.Lines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $secretHits = New-Object System.Collections.Generic.List[string]

        # Build patterns dynamically so this script does not match itself.
        $pPrivKey = "-----BEGIN " + "(?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"
        $pMinisignPriv = "untrusted comment: " + "minisign (?:encrypted )?secret key"
        $pMinisignEncB64 = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIGVu" + "Y3J5cHRlZCBzZWNyZXQga2V5"
        $pMinisignRawB64 = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHNl" + "Y3JldCBrZXk"
        $pOpenAiKey = "(?<![A-Za-z0-9_-])sk-" + "(?:proj-|ant-)?[A-Za-z0-9_-]{24,}"
        $pSkUnderscore = "(?<![A-Za-z0-9_])sk_" + "[0-9a-zA-Z]{24,}"
        $pGroqKey = "(?<![A-Za-z0-9_])gsk_" + "[A-Za-z0-9]{20,}"
        $pGoogleKey = "(?<![A-Za-z0-9_-])AIza" + "[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])"
        $pGhPat = "(?<![A-Za-z0-9_])(?:ghp_" + "[A-Za-z0-9]{30,}|github_pat_" + "[A-Za-z0-9_]{20,})"
        $pHfToken = "(?<![A-Za-z0-9_])hf_" + "[A-Za-z0-9]{25,}"
        $pAwsKey = "(?<![A-Za-z0-9])AKIA" + "[0-9A-Z]{16}(?![A-Za-z0-9])"

        $contentRules = @(
            @{ Name = "private-key-header"; Pattern = $pPrivKey },
            @{ Name = "minisign-secret-key"; Pattern = $pMinisignPriv },
            @{ Name = "minisign-encrypted-secret-b64"; Pattern = $pMinisignEncB64 },
            @{ Name = "minisign-raw-secret-b64"; Pattern = $pMinisignRawB64 },
            @{ Name = "api-key-sk-dash"; Pattern = $pOpenAiKey },
            @{ Name = "api-key-sk-underscore"; Pattern = $pSkUnderscore },
            @{ Name = "api-key-groq"; Pattern = $pGroqKey },
            @{ Name = "api-key-google"; Pattern = $pGoogleKey },
            @{ Name = "github-token"; Pattern = $pGhPat },
            @{ Name = "huggingface-token"; Pattern = $pHfToken },
            @{ Name = "aws-access-key"; Pattern = $pAwsKey }
        )

        $binaryExts = @(".png", ".jpg", ".jpeg", ".ico", ".icns", ".exe", ".dll", ".gguf", ".wav", ".mp3", ".zip", ".7z", ".pdf")

        foreach ($relPath in $trackedFiles) {
            if ($relPath -match '(?i)(?:\.key|\.pem|\.p12|\.pfx)$' -or
                $relPath -match '(?i)(?:^|/)\.env(?:\.(?!example$).+)?$' -or
                $relPath -match '(?i)voice-ime-updater\.key') {
                $secretHits.Add("${relPath}: forbidden secret filename")
                continue
            }

            $fullPath = Join-Path $repoRoot ($relPath -replace "/", "\")
            if (-not (Test-Path -LiteralPath $fullPath)) {
                continue
            }
            $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
            if ($binaryExts -contains $ext) {
                continue
            }

            $lines = [System.IO.File]::ReadAllLines($fullPath, [System.Text.Encoding]::UTF8)
            for ($idx = 0; $idx -lt $lines.Count; $idx++) {
                $lineText = $lines[$idx]
                foreach ($rule in $contentRules) {
                    if ($lineText -match $rule.Pattern) {
                        $lineNo = $idx + 1
                        $secretHits.Add("${relPath}:${lineNo} ($($rule.Name))")
                    }
                }
            }
        }

        if ($secretHits.Count -gt 0) {
            Write-CheckFail "Tracked-file secret scan" ("potential secret(s) detected: " + ($secretHits -join "; "))
        } else {
            Write-CheckPass "Tracked-file secret scan" "$($trackedFiles.Count) tracked file(s) clean"
        }
    }
}

# ---------------------------------------------------------------------------
# 10. Optional GitHub CLI checks (-CheckGitHub)
# ---------------------------------------------------------------------------
if ($CheckGitHub) {
    $ghCmd = Get-Command "gh" -ErrorAction SilentlyContinue
    if ($null -eq $ghCmd) {
        Write-CheckFail "GitHub CLI" "gh was not found on PATH"
    } else {
        $authRes = Invoke-NativeCapture -FilePath $ghCmd.Source -Arguments @("auth", "status")
        if ($authRes.ExitCode -ne 0) {
            Write-CheckFail "GitHub auth" "gh auth status failed; run 'gh auth login'"
        } else {
            Write-CheckPass "GitHub auth" "authenticated"
        }

        if ($null -ne $gitCmd) {
            $remoteRes = Invoke-NativeCapture -FilePath $gitCmd.Source -Arguments @("--no-optional-locks", "-C", $repoRoot, "remote", "get-url", "origin")
            if ($remoteRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($remoteRes.Text)) {
                Write-CheckFail "Git origin remote" "no 'origin' remote configured (expected $Repo)"
            } elseif ($remoteRes.Text -notmatch ([regex]::Escape($Repo) + '(?:\.git)?$')) {
                Write-CheckFail "Git origin remote" "origin points to '$($remoteRes.Text)', expected '$Repo'"
            } else {
                Write-CheckPass "Git origin remote" $remoteRes.Text
            }
        }

        $repoRes = Invoke-NativeCapture -FilePath $ghCmd.Source -Arguments @("repo", "view", $Repo, "--json", "nameWithOwner,visibility,defaultBranchRef")
        if ($repoRes.ExitCode -ne 0) {
            Write-CheckFail "GitHub repo" "repo '$Repo' not found or inaccessible"
        } else {
            $repoObj = $repoRes.Text | ConvertFrom-Json
            $defBranch = ""
            if ($null -ne $repoObj.defaultBranchRef -and $null -ne $repoObj.defaultBranchRef.PSObject.Properties["name"]) {
                $defBranch = [string]$repoObj.defaultBranchRef.name
            }
            Write-CheckPass "GitHub repo" "$($repoObj.nameWithOwner) ($($repoObj.visibility), default branch: $defBranch)"

            $secRes = Invoke-NativeCapture -FilePath $ghCmd.Source -Arguments @("secret", "list", "--repo", $Repo)
            if ($secRes.ExitCode -ne 0) {
                Write-CheckFail "GitHub Actions secrets" "failed listing secrets for ${Repo}: $($secRes.Text)"
            } elseif ($secRes.Text -match '(?m)^TAURI_SIGNING_PRIVATE_KEY\b') {
                Write-CheckPass "GitHub Actions secrets" "TAURI_SIGNING_PRIVATE_KEY is configured"
            } else {
                Write-CheckFail "GitHub Actions secrets" "TAURI_SIGNING_PRIVATE_KEY is missing in $Repo"
            }

            if (-not [string]::IsNullOrWhiteSpace($Tag)) {
                $trimmedTag = $Tag.Trim()
                $relRes = Invoke-NativeCapture -FilePath $ghCmd.Source -Arguments @("release", "view", $trimmedTag, "--repo", $Repo, "--json", "tagName,isDraft")
                if ($relRes.ExitCode -eq 0) {
                    Write-CheckFail "GitHub release availability" "release '$trimmedTag' already exists on $Repo"
                } else {
                    $tagRemoteOk = $true
                    if ($null -ne $gitCmd) {
                        $lsRem = Invoke-NativeCapture -FilePath $gitCmd.Source -Arguments @("--no-optional-locks", "-C", $repoRoot, "ls-remote", "--tags", "origin", "refs/tags/$trimmedTag")
                        if ($lsRem.ExitCode -eq 0 -and (-not [string]::IsNullOrWhiteSpace($lsRem.Text))) {
                            Write-CheckFail "GitHub tag availability" "tag '$trimmedTag' already exists on origin"
                            $tagRemoteOk = $false
                        }
                    }
                    if ($tagRemoteOk) {
                        Write-CheckPass "GitHub tag/release availability" "'$trimmedTag' is available on $Repo"
                    }
                }
            }
        }
    }
}

Write-Host ""
Write-Host ("Summary: {0} passed, {1} warning(s), {2} failed" -f $passCount, $warnCount, $failCount)

if ($failCount -gt 0) {
    exit 1
}
exit 0
