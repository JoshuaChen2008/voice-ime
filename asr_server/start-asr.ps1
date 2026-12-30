param(
    [int]$Port = 8178,
    [string]$ModelDir = "D:\Whispering\Model",
    [string]$DefaultModel = "Qwen3-ASR-1.7B-Q8_0.gguf",
    [int]$IdleUnloadSeconds = 3600,
    [string]$PreloadOnStartup = "1",
    [string]$VenvPython = "D:\Whispering\asr-venv\Scripts\python.exe",
    [string]$Backend = "auto",
    [string]$TranscriptStyle = "default",
    [string]$DefaultLanguage = "zh",
    [string]$AudioPreprocess = "gentle",
    [string]$LanguageGuard = "1"
)

if (-not (Test-Path $VenvPython)) {
    Write-Error "Python venv not found at $VenvPython"
    exit 1
}

$env:ASR_HOST = "127.0.0.1"
$env:ASR_PORT = "$Port"
$env:ASR_MODEL_DIR = $ModelDir
$env:ASR_DEFAULT_MODEL = $DefaultModel
$env:ASR_IDLE_UNLOAD_SECONDS = "$IdleUnloadSeconds"
$env:ASR_PRELOAD_ON_STARTUP = $PreloadOnStartup
$env:ASR_BACKEND = $Backend
$env:ASR_TRANSCRIPT_STYLE = $TranscriptStyle
$env:ASR_DEFAULT_LANGUAGE = $DefaultLanguage
$env:ASR_AUDIO_PREPROCESS = $AudioPreprocess
$env:ASR_LANGUAGE_GUARD = $LanguageGuard
$env:PYTHONUTF8 = "1"

$serverScript = Join-Path $PSScriptRoot "server.py"
Write-Host "Starting voice-ime local ASR on http://127.0.0.1:$Port (model dir: $ModelDir, default: $DefaultModel)"
& $VenvPython $serverScript
