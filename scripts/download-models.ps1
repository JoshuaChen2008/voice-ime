<#
.SYNOPSIS
    Download and verify Apache-2.0 GGUF ASR models defined in asr_server/models.json.

.DESCRIPTION
    Windows PowerShell 5.1 compatible downloader with resume support (.part temp file),
    Windows system proxy detection, Hugging Face / hf-mirror auto-fallback, and strict
    size + SHA-256 verification before atomic placement.

.EXAMPLE
    .\scripts\download-models.ps1 -List
    .\scripts\download-models.ps1 -Model qwen3-asr-1.7b
    .\scripts\download-models.ps1 -Model all -Mirror hf-mirror
    .\scripts\download-models.ps1 -Model all -VerifyOnly -ModelDir "D:\Whispering\Model"
#>
[CmdletBinding()]
param(
    [string[]]$Model = @("qwen3-asr-1.7b"),

    [ValidateSet("auto", "huggingface", "hf-mirror")]
    [string]$Mirror = "auto",

    [string]$ModelDir = "",

    [switch]$List,

    [switch]$VerifyOnly,

    [switch]$Force
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path (Join-Path $repoRoot "asr_server") "models.json"
if (-not (Test-Path -LiteralPath $manifestPath)) {
    $fallbackManifests = @(
        (Join-Path $PSScriptRoot "models.json")
    )
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $fallbackManifests += (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA "Whispering") "asr_server") "models.json")
        $fallbackManifests += (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA "com.bradenwong.whispering") "asr_server") "models.json")
    }
    foreach ($candidate in $fallbackManifests) {
        if (Test-Path -LiteralPath $candidate) {
            $manifestPath = $candidate
            break
        }
    }
}

if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "Model manifest not found: $manifestPath"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$allModels = @($manifest.models)

if ([string]::IsNullOrWhiteSpace($ModelDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:ASR_MODEL_DIR)) {
        $ModelDir = $env:ASR_MODEL_DIR.Trim()
    } elseif (Test-Path -LiteralPath "D:\Whispering") {
        $ModelDir = "D:\Whispering\Model"
    } elseif (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        # Matches asr_manager.rs portable Windows discovery path on non-D: machines.
        $ModelDir = Join-Path (Join-Path $env:LOCALAPPDATA "com.bradenwong.whispering") "Model"
    } else {
        $ModelDir = Join-Path $repoRoot "models"
    }
}

function Format-ByteSize {
    param([Parameter(Mandatory = $true)][int64]$Bytes)
    if ($Bytes -ge 1073741824) {
        return ("{0:N2} GiB" -f ($Bytes / 1073741824.0))
    }
    if ($Bytes -ge 1048576) {
        return ("{0:N1} MiB" -f ($Bytes / 1048576.0))
    }
    return "$Bytes B"
}

function Get-ProxyForUrl {
    param([Parameter(Mandatory = $true)][string]$Url)
    try {
        $uri = [Uri]$Url
        $sysProxy = [System.Net.WebRequest]::GetSystemWebProxy()
        if ($null -eq $sysProxy) {
            return $null
        }
        if ($sysProxy.IsBypassed($uri)) {
            return $null
        }
        $proxyUri = $sysProxy.GetProxy($uri)
        if ($null -eq $proxyUri -or $proxyUri.AbsoluteUri -eq $uri.AbsoluteUri) {
            return $null
        }
        return $proxyUri.AbsoluteUri.TrimEnd("/")
    } catch {
        return $null
    }
}

function Get-MirrorBaseUrl {
    param([Parameter(Mandatory = $true)][string]$MirrorName)
    $prop = $manifest.mirrors.PSObject.Properties[$MirrorName]
    if ($null -eq $prop -or [string]::IsNullOrWhiteSpace([string]$prop.Value)) {
        throw "Mirror '$MirrorName' is not configured in $manifestPath"
    }
    return ([string]$prop.Value).TrimEnd("/")
}

function Get-ModelDownloadUrl {
    param(
        [Parameter(Mandatory = $true)]$Entry,
        [Parameter(Mandatory = $true)][string]$MirrorName
    )
    $base = Get-MirrorBaseUrl -MirrorName $MirrorName
    $repo = ([string]$Entry.repo).Trim("/")
    $hfPath = ([string]$Entry.hf_path).TrimStart("/")
    return "$base/$repo/resolve/main/$hfPath"
}

function Resolve-RequestedModels {
    param([Parameter(Mandatory = $true)][string[]]$Requested)

    $tokens = New-Object System.Collections.Generic.List[string]
    foreach ($item in $Requested) {
        if ([string]::IsNullOrWhiteSpace($item)) {
            continue
        }
        foreach ($piece in ($item -split ",")) {
            $trimmed = $piece.Trim()
            if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                $tokens.Add($trimmed)
            }
        }
    }

    if ($tokens.Count -eq 0) {
        $tokens.Add([string]$manifest.default_model)
    }

    $selected = New-Object System.Collections.Generic.List[object]
    $seenIds = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($token in $tokens) {
        if ($token.Equals("all", [System.StringComparison]::OrdinalIgnoreCase)) {
            foreach ($entry in $allModels) {
                if ($seenIds.Add([string]$entry.id)) {
                    $selected.Add($entry)
                }
            }
            continue
        }

        $matched = $null
        foreach ($entry in $allModels) {
            if ($token.Equals([string]$entry.id, [System.StringComparison]::OrdinalIgnoreCase) -or
                $token.Equals([string]$entry.filename, [System.StringComparison]::OrdinalIgnoreCase)) {
                $matched = $entry
                break
            }
            if ($null -ne $entry.aliases) {
                foreach ($alias in @($entry.aliases)) {
                    if ($token.Equals([string]$alias, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $matched = $entry
                        break
                    }
                }
                if ($null -ne $matched) {
                    break
                }
            }
        }

        if ($null -eq $matched) {
            $validIds = ($allModels | ForEach-Object { [string]$_.id }) -join ", "
            throw "Unknown model '$token'. Valid values: $validIds, cohere-2.0, all"
        }

        if ($seenIds.Add([string]$matched.id)) {
            $selected.Add($matched)
        }
    }

    return @($selected.ToArray())
}

function Test-ModelFileIntegrity {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][int64]$ExpectedSize,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256
    )

    if (-not (Test-Path -LiteralPath $FilePath)) {
        return [PSCustomObject]@{
            Exists       = $false
            SizeMatch    = $false
            HashMatch    = $false
            ActualSize   = [int64]0
            ActualSha256 = ""
        }
    }

    $actualSize = (Get-Item -LiteralPath $FilePath).Length
    if ($actualSize -ne $ExpectedSize) {
        return [PSCustomObject]@{
            Exists       = $true
            SizeMatch    = $false
            HashMatch    = $false
            ActualSize   = $actualSize
            ActualSha256 = ""
        }
    }

    $actualHash = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $hashOk = $actualHash.Equals($ExpectedSha256.ToLowerInvariant(), [System.StringComparison]::OrdinalIgnoreCase)

    return [PSCustomObject]@{
        Exists       = $true
        SizeMatch    = $true
        HashMatch    = $hashOk
        ActualSize   = $actualSize
        ActualSha256 = $actualHash
    }
}

function Invoke-FileDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$PartPath,
        [Parameter(Mandatory = $true)][int64]$ExpectedSize,
        [string]$ProxyUrl = ""
    )

    if (Test-Path -LiteralPath $PartPath) {
        $partSize = (Get-Item -LiteralPath $PartPath).Length
        if ($partSize -gt $ExpectedSize) {
            Write-Host "  Removing oversized partial file ($partSize > $ExpectedSize bytes)..."
            Remove-Item -LiteralPath $PartPath -Force
        }
    }

    $curlCmd = Get-Command "curl.exe" -ErrorAction SilentlyContinue
    if ($null -ne $curlCmd) {
        $curlArgs = New-Object System.Collections.Generic.List[string]
        $curlArgs.Add("-L")
        $curlArgs.Add("--fail")
        $curlArgs.Add("-C")
        $curlArgs.Add("-")
        $curlArgs.Add("--connect-timeout")
        $curlArgs.Add("20")
        $curlArgs.Add("--retry")
        $curlArgs.Add("3")
        $curlArgs.Add("--retry-delay")
        $curlArgs.Add("2")
        if (-not [string]::IsNullOrWhiteSpace($ProxyUrl)) {
            $curlArgs.Add("-x")
            $curlArgs.Add($ProxyUrl)
        }
        $curlArgs.Add("-o")
        $curlArgs.Add($PartPath)
        $curlArgs.Add($Url)

        $global:LASTEXITCODE = 0
        & $curlCmd.Source @curlArgs
        if ($LASTEXITCODE -ne 0) {
            throw "curl.exe exited with code $LASTEXITCODE"
        }
        return
    }

    # Fallback for environments without curl.exe: .NET HttpClient streaming with Range resume.
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $true
    if (-not [string]::IsNullOrWhiteSpace($ProxyUrl)) {
        $handler.Proxy = New-Object System.Net.WebProxy($ProxyUrl)
        $handler.UseProxy = $true
    }
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromHours(2)
    try {
        $existing = [int64]0
        if (Test-Path -LiteralPath $PartPath) {
            $existing = (Get-Item -LiteralPath $PartPath).Length
        }
        $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $Url)
        if ($existing -gt 0 -and $existing -lt $ExpectedSize) {
            $request.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($existing, $null)
        }
        $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        if (-not $response.IsSuccessStatusCode) {
            throw "HTTP $([int]$response.StatusCode) $($response.ReasonPhrase)"
        }
        $appendMode = ($existing -gt 0 -and [int]$response.StatusCode -eq 206)
        $fileMode = [System.IO.FileMode]::Create
        if ($appendMode) {
            $fileMode = [System.IO.FileMode]::Append
        }
        $inStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $outStream = [System.IO.File]::Open($PartPath, $fileMode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
            $buffer = New-Object byte[] (2 * 1024 * 1024)
            $written = if ($appendMode) { $existing } else { [int64]0 }
            $lastTick = [Environment]::TickCount
            while ($true) {
                $read = $inStream.Read($buffer, 0, $buffer.Length)
                if ($read -le 0) {
                    break
                }
                $outStream.Write($buffer, 0, $read)
                $written += $read
                $now = [Environment]::TickCount
                if (($now - $lastTick) -ge 3000) {
                    $pct = [Math]::Round(($written * 100.0) / $ExpectedSize, 1)
                    Write-Host ("  {0,5:N1}% ({1} / {2})" -f $pct, (Format-ByteSize $written), (Format-ByteSize $ExpectedSize))
                    $lastTick = $now
                }
            }
        } finally {
            $outStream.Dispose()
            $inStream.Dispose()
            $response.Dispose()
            $request.Dispose()
        }
    } finally {
        $client.Dispose()
        $handler.Dispose()
    }
}

if ($List) {
    Write-Host "Manifest : $manifestPath"
    Write-Host "ModelDir : $ModelDir"
    Write-Host ""
    $rows = foreach ($entry in $allModels) {
        $targetPath = Join-Path $ModelDir ([string]$entry.filename)
        $status = "missing"
        if (Test-Path -LiteralPath $targetPath) {
            $sz = (Get-Item -LiteralPath $targetPath).Length
            if ($sz -eq [int64]$entry.size_bytes) {
                $status = "present (size ok)"
            } else {
                $status = "size mismatch ($sz B)"
            }
        }
        $recLabel = "no"
        if ([bool]$entry.recommended) {
            $recLabel = "yes"
        }
        [PSCustomObject]@{
            Id          = [string]$entry.id
            Recommended = $recLabel
            Size        = Format-ByteSize ([int64]$entry.size_bytes)
            License     = [string]$entry.license
            Status      = $status
            Filename    = [string]$entry.filename
        }
    }
    $rows | Format-Table -AutoSize
    exit 0
}

$targets = Resolve-RequestedModels -Requested $Model

if ($VerifyOnly) {
    Write-Host "Verifying models in $ModelDir ..."
    $failures = 0
    foreach ($entry in $targets) {
        $targetPath = Join-Path $ModelDir ([string]$entry.filename)
        Write-Host ("Checking {0} ({1})..." -f $entry.id, $entry.filename)
        $res = Test-ModelFileIntegrity -FilePath $targetPath -ExpectedSize ([int64]$entry.size_bytes) -ExpectedSha256 ([string]$entry.sha256)
        if (-not $res.Exists) {
            Write-Host "  MISSING: $targetPath"
            $failures++
        } elseif (-not $res.SizeMatch) {
            Write-Host ("  FAIL (size): expected {0} bytes, got {1} bytes" -f $entry.size_bytes, $res.ActualSize)
            $failures++
        } elseif (-not $res.HashMatch) {
            Write-Host ("  FAIL (sha256): expected {0}, got {1}" -f $entry.sha256, $res.ActualSha256)
            $failures++
        } else {
            Write-Host ("  OK: {0} ({1}, SHA-256 {2})" -f (Format-ByteSize $res.ActualSize), $entry.license, $res.ActualSha256)
        }
    }
    if ($failures -gt 0) {
        Write-Error "$failures model(s) failed verification."
        exit 1
    }
    Write-Host "All selected models verified successfully."
    exit 0
}

if (-not (Test-Path -LiteralPath $ModelDir)) {
    New-Item -ItemType Directory -Path $ModelDir -Force | Out-Null
}

$mirrorOrder = @()
if ($Mirror -eq "auto") {
    $mirrorOrder = @("huggingface", "hf-mirror")
} else {
    $mirrorOrder = @($Mirror)
}

Write-Host "ModelDir : $ModelDir"
Write-Host "Mirror   : $Mirror ($($mirrorOrder -join ' -> '))"

foreach ($entry in $targets) {
    $targetPath = Join-Path $ModelDir ([string]$entry.filename)
    $partPath = "$targetPath.part"
    $expectedSize = [int64]$entry.size_bytes
    $expectedHash = ([string]$entry.sha256).ToLowerInvariant()

    Write-Host ""
    Write-Host ("==> {0} ({1}, {2}, {3})" -f $entry.display_name, $entry.filename, (Format-ByteSize $expectedSize), $entry.license)

    if (-not $Force -and (Test-Path -LiteralPath $targetPath)) {
        Write-Host "  Existing file found; verifying size and SHA-256..."
        $existingCheck = Test-ModelFileIntegrity -FilePath $targetPath -ExpectedSize $expectedSize -ExpectedSha256 $expectedHash
        if ($existingCheck.SizeMatch -and $existingCheck.HashMatch) {
            Write-Host ("  SKIP: already present and verified (SHA-256 {0})." -f $existingCheck.ActualSha256)
            continue
        }
        Write-Warning "Existing file failed verification; re-downloading into temporary .part file."
    }

    if ($Force -and (Test-Path -LiteralPath $partPath)) {
        Remove-Item -LiteralPath $partPath -Force
    }

    $downloaded = $false
    $lastErr = ""

    foreach ($mirrorName in $mirrorOrder) {
        $url = Get-ModelDownloadUrl -Entry $entry -MirrorName $mirrorName
        $proxyUrl = Get-ProxyForUrl -Url $url
        $proxyNote = "direct"
        if (-not [string]::IsNullOrWhiteSpace($proxyUrl)) {
            $proxyNote = "proxy $proxyUrl"
        }
        Write-Host ("  Downloading via {0} ({1}): {2}" -f $mirrorName, $proxyNote, $url)

        try {
            Invoke-FileDownload -Url $url -PartPath $partPath -ExpectedSize $expectedSize -ProxyUrl $proxyUrl
            Write-Host "  Verifying size and SHA-256..."
            $check = Test-ModelFileIntegrity -FilePath $partPath -ExpectedSize $expectedSize -ExpectedSha256 $expectedHash
            if (-not $check.SizeMatch) {
                throw ("Size mismatch after download: expected {0} bytes, got {1} bytes" -f $expectedSize, $check.ActualSize)
            }
            if (-not $check.HashMatch) {
                Remove-Item -LiteralPath $partPath -Force
                throw ("SHA-256 mismatch: expected {0}, got {1} (removed corrupt .part file)" -f $expectedHash, $check.ActualSha256)
            }
            Move-Item -LiteralPath $partPath -Destination $targetPath -Force
            Write-Host ("  SAVED & VERIFIED: {0} (SHA-256 {1})" -f $targetPath, $check.ActualSha256)
            $downloaded = $true
            break
        } catch {
            $lastErr = $_.Exception.Message
            Write-Warning ("  Download via {0} failed: {1}" -f $mirrorName, $lastErr)
        }
    }

    if (-not $downloaded) {
        throw "Failed to download $($entry.id) from all mirrors ($($mirrorOrder -join ', ')). Last error: $lastErr"
    }
}

Write-Host ""
Write-Host "Done."
