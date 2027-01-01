<#
.SYNOPSIS
    Shared CI, Release, Pre-flight, and local build helper functions for voice-ime.

.DESCRIPTION
    Single source of truth for:
      - Bundled asr_server resource manifest (Get-VoiceImeBundledAsrAssets)
      - Whispering overlay staging & strict LF upstream.patch application
      - tauri.conf.json updater, branding, and bundle.resources cross-check guardrails
      - asr_server/models.json schema validation, py_compile, and stubbed Python unit tests
      - PowerShell AST syntax validation across all repository scripts
      - Tracked-file secret and private-key hygiene scan

    Compatible with both Windows PowerShell 5.1 and PowerShell 7+ (pwsh).
#>

function Get-VoiceImeBundledAsrAssets {
    return @(
        "server.py",
        "live_asr.py",
        "tinyasr_backend.py",
        "models.json"
    )
}

function Get-VoiceImeAsrPythonFiles {
    return @(
        "asr_server\server.py",
        "asr_server\live_asr.py",
        "asr_server\tinyasr_backend.py"
    )
}

function Assert-VoiceImeComplianceFiles {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )
    $ErrorActionPreference = "Stop"
    foreach ($reqFile in @("LICENSE", "THIRD_PARTY_NOTICES.md", "asr_server\requirements.txt")) {
        $reqPath = Join-Path $RepoRoot $reqFile
        if (-not (Test-Path -LiteralPath $reqPath) -or (Get-Item -LiteralPath $reqPath).Length -eq 0) {
            throw "Required file missing or empty: $reqFile"
        }
    }
}

function Assert-VoiceImePatchLfOnly {
    param(
        [Parameter(Mandatory = $true)][string]$PatchPath
    )
    $ErrorActionPreference = "Stop"
    if (-not (Test-Path -LiteralPath $PatchPath)) {
        throw "Required patch file not found: $PatchPath"
    }
    $patchBytes = [System.IO.File]::ReadAllBytes($PatchPath)
    if ($patchBytes.Length -eq 0) {
        throw "Patch file is empty: $PatchPath"
    }
    for ($i = 0; $i -lt ($patchBytes.Length - 1); $i++) {
        if ($patchBytes[$i] -eq 13 -and $patchBytes[$i + 1] -eq 10) {
            throw "whispering-l10n/upstream.patch contains CRLF line endings. Normalize it to LF and enforce via .gitattributes."
        }
    }
    return $patchBytes.Length
}

function Copy-VoiceImeBundledAsrResources {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$DestinationDir
    )
    $ErrorActionPreference = "Stop"
    $asrSrcDir = Join-Path $RepoRoot "asr_server"
    New-Item -ItemType Directory -Force -Path $DestinationDir | Out-Null
    $assets = Get-VoiceImeBundledAsrAssets
    foreach ($asset in $assets) {
        $srcPath = Join-Path $asrSrcDir $asset
        if (-not (Test-Path -LiteralPath $srcPath)) {
            throw "Required bundled ASR resource not found at $srcPath"
        }
        Copy-Item -Force -LiteralPath $srcPath -Destination (Join-Path $DestinationDir $asset)
    }
    return $assets
}

function Invoke-VoiceImeStageOverlay {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$EpicenterDir
    )
    $ErrorActionPreference = "Stop"
    $appDir = Join-Path $EpicenterDir "apps\whispering"
    $l10nDir = Join-Path $RepoRoot "whispering-l10n"

    Assert-VoiceImeComplianceFiles -RepoRoot $RepoRoot

    # Copy runtime zh-CN dictionary and all added custom files.
    $i18nDir = Join-Path $appDir "src\lib\i18n"
    New-Item -ItemType Directory -Force -Path $i18nDir | Out-Null
    Copy-Item -Force (Join-Path $l10nDir "zh-cn.ts") (Join-Path $i18nDir "zh-cn.ts")

    $extraFiles = Join-Path $l10nDir "files"
    if (Test-Path -LiteralPath $extraFiles) {
        Copy-Item -Recurse -Force (Join-Path $extraFiles "*") $appDir
    }

    # Enforce strict LF line endings on tracked upstream.patch and apply cleanly.
    $patchPath = Join-Path $l10nDir "upstream.patch"
    $patchSize = Assert-VoiceImePatchLfOnly -PatchPath $patchPath

    git -C $EpicenterDir config core.autocrlf false
    if ($LASTEXITCODE -ne 0) { throw "Failed configuring core.autocrlf in $EpicenterDir" }

    git -C $EpicenterDir apply --check $patchPath
    if ($LASTEXITCODE -ne 0) {
        throw "upstream.patch failed git apply --check against pinned EpicenterHQ/epicenter v7.11.0."
    }
    git -C $EpicenterDir apply $patchPath
    if ($LASTEXITCODE -ne 0) {
        throw "Failed applying upstream.patch."
    }

    # Stage bundled asr_server resources required by tauri_build::build().
    $asrResDir = Join-Path $appDir "src-tauri\resources\asr_server"
    $assets = Copy-VoiceImeBundledAsrResources -RepoRoot $RepoRoot -DestinationDir $asrResDir
    Write-Host "Applied whispering-l10n ($patchSize bytes, LF-only) and staged [$($assets -join ', ')] into $asrResDir"
}

function Assert-VoiceImeTauriConfGuardrails {
    param(
        [Parameter(Mandatory = $true)][string]$AppDir,
        [string]$ExpectedVersion = "",
        [string]$Repo = "JoshuaChen2008/voice-ime"
    )
    $ErrorActionPreference = "Stop"
    $confPath = Join-Path $AppDir "src-tauri\tauri.conf.json"
    if (-not (Test-Path -LiteralPath $confPath)) {
        throw "tauri.conf.json not found at $confPath"
    }
    $confObj = Get-Content -LiteralPath $confPath -Raw -Encoding UTF8 | ConvertFrom-Json

    if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion)) {
        if ([string]$confObj.version -ne $ExpectedVersion) {
            throw "tauri.conf.json version mismatch: expected '$ExpectedVersion', got '$($confObj.version)'"
        }
    }

    $pubkey = [string]$confObj.plugins.updater.pubkey
    if ([string]::IsNullOrWhiteSpace($pubkey)) {
        throw "tauri.conf.json plugins.updater.pubkey is empty."
    }
    $decodedPubkey = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($pubkey))
    if ($decodedPubkey -notmatch '^untrusted comment: minisign public key: [0-9A-F]{16}\r?\nRW[A-Za-z0-9+/=]+\r?$') {
        throw "tauri.conf.json plugins.updater.pubkey is not a valid Base64-encoded minisign public key."
    }
    if ($decodedPubkey.Contains("50C15F12E8D7840A")) {
        throw "tauri.conf.json still contains upstream Braden Wong pubkey!"
    }
    if ($decodedPubkey.Contains("434EEC8A9F132918")) {
        throw "tauri.conf.json still contains broken @tauri-apps/cli 2.9.6 pubkey (434EEC8A9F132918)!"
    }

    $endpoints = @($confObj.plugins.updater.endpoints) -join ","
    $expectedEndpointPattern = [regex]::Escape("$Repo/releases/latest/download/latest.json")
    if ($endpoints -notmatch $expectedEndpointPattern -or $endpoints -match "EpicenterHQ/epicenter") {
        throw "tauri.conf.json updater endpoints invalid: $endpoints"
    }

    if (-not [bool]$confObj.bundle.createUpdaterArtifacts) {
        throw "tauri.conf.json bundle.createUpdaterArtifacts must be true."
    }

    $publisher = [string]$confObj.bundle.publisher
    $homepage = [string]$confObj.bundle.homepage
    if ([string]::IsNullOrWhiteSpace($publisher) -or $publisher -match 'Braden Wong') {
        throw "tauri.conf.json bundle.publisher must not impersonate upstream Braden Wong (got '$publisher')."
    }
    if ([string]::IsNullOrWhiteSpace($homepage) -or $homepage -match 'whispering\.epicenter\.so' -or $homepage -notmatch [regex]::Escape($Repo)) {
        throw "tauri.conf.json bundle.homepage must point to $Repo (got '$homepage')."
    }

    # Cross-check every bundled ASR resource is both staged on disk AND declared in bundle.resources.
    $resourcesObj = $confObj.bundle.resources
    if ($null -eq $resourcesObj) {
        throw "tauri.conf.json bundle.resources is missing."
    }
    foreach ($asset in (Get-VoiceImeBundledAsrAssets)) {
        $stagedPath = Join-Path $AppDir "src-tauri\resources\asr_server\$asset"
        if (-not (Test-Path -LiteralPath $stagedPath)) {
            throw "Expected staged bundled ASR resource missing: $stagedPath"
        }
        $expectedKey = "resources/asr_server/$asset"
        $expectedVal = "asr_server/$asset"
        $resProp = $resourcesObj.PSObject.Properties[$expectedKey]
        if ($null -eq $resProp -or [string]$resProp.Value -ne $expectedVal) {
            $actualVal = if ($null -ne $resProp) { [string]$resProp.Value } else { "<missing>" }
            throw "tauri.conf.json bundle.resources missing or mismatched mapping '$expectedKey' -> '$expectedVal' (got '$actualVal')."
        }
    }

    Write-Host "tauri.conf.json updater, branding, and bundle.resources guardrails passed."
}

function Assert-VoiceImeModelsManifest {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )
    $ErrorActionPreference = "Stop"
    $manifestPath = Join-Path $RepoRoot "asr_server\models.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "asr_server/models.json not found at $manifestPath"
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([int]$manifest.schema_version -lt 1) {
        throw "models.json schema_version must be >= 1"
    }
    $models = @($manifest.models)
    if ($models.Count -eq 0) {
        throw "models.json must define at least one model"
    }
    $hfProp = $manifest.mirrors.PSObject.Properties["huggingface"]
    $hfMirrorProp = $manifest.mirrors.PSObject.Properties["hf-mirror"]
    if ($null -eq $hfProp -or $null -eq $hfMirrorProp) {
        throw "models.json mirrors must include both 'huggingface' and 'hf-mirror'"
    }
    $modelIds = @()
    foreach ($m in $models) {
        if ([string]::IsNullOrWhiteSpace([string]$m.id) -or
            [string]::IsNullOrWhiteSpace([string]$m.filename) -or
            [string]::IsNullOrWhiteSpace([string]$m.repo) -or
            [string]::IsNullOrWhiteSpace([string]$m.license)) {
            throw "models.json entry missing required id/filename/repo/license"
        }
        if ([int64]$m.size_bytes -le 0) {
            throw "models.json entry '$($m.id)' has invalid size_bytes"
        }
        if ([string]$m.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
            throw "models.json entry '$($m.id)' has invalid 64-hex sha256"
        }
        $modelIds += [string]$m.id
    }
    if ($modelIds -notcontains [string]$manifest.default_model) {
        throw "models.json default_model '$($manifest.default_model)' not found in models list"
    }
    Write-Host "asr_server/models.json validated ($($models.Count) models, default: $($manifest.default_model))."
}

function Assert-VoiceImeAsrPythonSyntax {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [string]$PythonExe = "python"
    )
    $ErrorActionPreference = "Stop"
    foreach ($pyRel in (Get-VoiceImeAsrPythonFiles)) {
        $pyFull = Join-Path $RepoRoot $pyRel
        if (-not (Test-Path -LiteralPath $pyFull)) {
            throw "Required Python file missing: $pyRel"
        }
        $tmpPyc = Join-Path $env:TEMP ("voice_ime_pycheck_" + [Guid]::NewGuid().ToString("N") + ".pyc")
        try {
            & $PythonExe -c "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)" $pyFull $tmpPyc
            if ($LASTEXITCODE -ne 0) {
                throw "py_compile failed for $pyRel"
            }
            Write-Host "  py_compile OK: $pyRel"
        } finally {
            if (Test-Path -LiteralPath $tmpPyc) {
                Remove-Item -LiteralPath $tmpPyc -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

function Invoke-VoiceImeAsrUnitTests {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [string]$PythonExe = "python",
        [switch]$InstallDeps
    )
    $ErrorActionPreference = "Stop"
    if ($InstallDeps) {
        & $PythonExe -m pip install --disable-pip-version-check --quiet fastapi uvicorn python-multipart numpy "websockets>=13.0"
        if ($LASTEXITCODE -ne 0) {
            throw "Failed installing lightweight Python ASR test dependencies"
        }
    }

    $asrDir = Join-Path $RepoRoot "asr_server"
    $pyRunner = @"
import sys, types, unittest
sys.path.insert(0, sys.argv[1])
if "transcribe_cpp" not in sys.modules:
    stub = types.ModuleType("transcribe_cpp")
    stub.Model = object
    stub.backends = lambda: []
    sys.modules["transcribe_cpp"] = stub
import test_server
loader = unittest.TestLoader()
suite = loader.loadTestsFromModule(test_server)
res = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if res.wasSuccessful() else 1)
"@
    $pyRunner | & $PythonExe - $asrDir
    if ($LASTEXITCODE -ne 0) {
        throw "Stubbed asr_server/test_server.py unit & integration tests failed"
    }
}

function Assert-VoiceImePowerShellAst {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )
    $ErrorActionPreference = "Stop"
    $psFiles = New-Object System.Collections.Generic.List[System.IO.FileInfo]
    foreach ($f in (Get-ChildItem -Path (Join-Path $RepoRoot "scripts\*.ps1") -ErrorAction SilentlyContinue)) {
        $psFiles.Add($f)
    }
    $applyBuild = Join-Path $RepoRoot "whispering-l10n\apply-and-build.ps1"
    if (-not (Test-Path -LiteralPath $applyBuild)) {
        throw "Required PowerShell script missing: $applyBuild"
    }
    $psFiles.Add((Get-Item -LiteralPath $applyBuild))

    $startAsr = Join-Path $RepoRoot "asr_server\start-asr.ps1"
    if (Test-Path -LiteralPath $startAsr) {
        $psFiles.Add((Get-Item -LiteralPath $startAsr))
    }

    foreach ($psFile in $psFiles) {
        $tokens = $null
        $errs = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($psFile.FullName, [ref]$tokens, [ref]$errs)
        if ($errs.Count -gt 0) {
            throw "PowerShell syntax error in $($psFile.FullName): $($errs[0].Message) (line $($errs[0].Extent.StartLineNumber))"
        }
        Write-Host "  AST OK: $($psFile.Name)"
    }
}

function Find-VoiceImeTrackedSecrets {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )
    $ErrorActionPreference = "Stop"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $global:LASTEXITCODE = 0
        $lsOut = & git --no-optional-locks -C $RepoRoot ls-files 2>&1
        $lsCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($lsCode -ne 0) {
        throw "git ls-files failed (exit $lsCode): $(($lsOut | ForEach-Object { [string]$_ }) -join "`n")"
    }

    $trackedFiles = @($lsOut | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $secretHits = New-Object System.Collections.Generic.List[string]

    # Build patterns dynamically so this helper script never matches itself.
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

    $binaryExts = @(".png", ".jpg", ".jpeg", ".ico", ".icns", ".exe", ".dll", ".gguf", ".tzf", ".gz", ".wav", ".mp3", ".zip", ".7z", ".pdf")

    foreach ($relPath in $trackedFiles) {
        if ($relPath -match '(?i)(?:\.key|\.pem|\.p12|\.pfx)$' -or
            $relPath -match '(?i)(?:^|/)\.env(?:\.(?!example$).+)?$' -or
            $relPath -match '(?i)voice-ime-updater\.key') {
            $secretHits.Add("${relPath}: forbidden secret filename")
            continue
        }

        $fullPath = Join-Path $RepoRoot ($relPath -replace "/", "\")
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

    return [PSCustomObject]@{
        TrackedCount = $trackedFiles.Count
        Hits         = @($secretHits)
    }
}

function Assert-VoiceImeTrackedSecretsClean {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot
    )
    $ErrorActionPreference = "Stop"
    $scan = Find-VoiceImeTrackedSecrets -RepoRoot $RepoRoot
    if ($scan.Hits.Count -gt 0) {
        throw ("Potential secret(s) detected in tracked files: " + ($scan.Hits -join "; "))
    }
    Write-Host "Tracked-file secret scan clean ($($scan.TrackedCount) file(s))."
}
