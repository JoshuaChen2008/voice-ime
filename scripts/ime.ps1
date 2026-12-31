Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Force UTF-8 (no BOM) console I/O on Windows PowerShell 5.1 to prevent CJK mojibake.
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
} catch {
    # Non-interactive hosts without an attached console handle can safely ignore this.
}
$OutputEncoding = $utf8NoBom

function Resolve-ImeWhisperingSrc {
    param(
        [string]$Explicit,
        [string]$RepoRoot
    )

    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
        $candidates.Add($Explicit)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:WHISPERING_SRC)) {
        $candidates.Add($env:WHISPERING_SRC)
    }

    # CI / checkout-embedded upstream clone
    $candidates.Add((Join-Path $RepoRoot '_epicenter'))

    # Sibling feature worktrees / checkouts relative to this voice-ime repo or D:\A1
    $parentDir = Split-Path -Parent $RepoRoot
    $repoLeaf = Split-Path -Leaf $RepoRoot
    if (-not [string]::IsNullOrWhiteSpace($parentDir)) {
        if (-not [string]::IsNullOrWhiteSpace($repoLeaf)) {
            $candidates.Add((Join-Path $parentDir ("whispering-src-" + $repoLeaf)))
        }
        $candidates.Add((Join-Path $parentDir 'whispering-src'))
    }
    if (-not [string]::IsNullOrWhiteSpace($repoLeaf)) {
        $candidates.Add((Join-Path 'D:\A1' ("whispering-src-" + $repoLeaf)))
    }
    $candidates.Add('D:\A1\whispering-src')

    foreach ($cand in $candidates) {
        if ([string]::IsNullOrWhiteSpace($cand)) { continue }
        $cliFile = Join-Path $cand 'apps\whispering\tools\ime\cli.ts'
        if (Test-Path -LiteralPath $cliFile) {
            return (Resolve-Path -LiteralPath $cand).Path
        }
    }

    throw "Could not locate whispering-src containing apps\whispering\tools\ime\cli.ts. Pass --whispering-src <path> or set WHISPERING_SRC."
}

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$explicitSrc = ''
$explicitRoot = ''
$forwardArgs = New-Object System.Collections.Generic.List[string]

for ($i = 0; $i -lt $args.Count; $i++) {
    $tok = [string]$args[$i]
    if (($tok -eq '-WhisperingSrc' -or $tok -eq '--whispering-src') -and ($i + 1) -lt $args.Count) {
        $explicitSrc = [string]$args[$i + 1]
        $forwardArgs.Add('--whispering-src')
        $forwardArgs.Add($explicitSrc)
        $i++
        continue
    }
    if ($tok -like '--whispering-src=*') {
        $explicitSrc = $tok.Substring('--whispering-src='.Length)
        $forwardArgs.Add($tok)
        continue
    }
    if (($tok -eq '--voice-ime-root') -and ($i + 1) -lt $args.Count) {
        $explicitRoot = [string]$args[$i + 1]
        $forwardArgs.Add($tok)
        $forwardArgs.Add($explicitRoot)
        $i++
        continue
    }
    if ($tok -like '--voice-ime-root=*') {
        $explicitRoot = $tok.Substring('--voice-ime-root='.Length)
        $forwardArgs.Add($tok)
        continue
    }
    $forwardArgs.Add($tok)
}

if ([string]::IsNullOrWhiteSpace($explicitRoot)) {
    $forwardArgs.Add('--voice-ime-root')
    $forwardArgs.Add($repoRoot)
}

$bunCmd = Get-Command 'bun' -ErrorAction SilentlyContinue
if ($null -eq $bunCmd) {
    throw 'Bun runtime not found on PATH. Install Bun >= 1.3 to run ime CLI.'
}

$whisperingSrc = Resolve-ImeWhisperingSrc -Explicit $explicitSrc -RepoRoot $repoRoot
$cliEntry = Join-Path $whisperingSrc 'apps\whispering\tools\ime\cli.ts'

& $bunCmd.Source 'run' $cliEntry @forwardArgs
exit $LASTEXITCODE
