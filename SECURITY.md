# Security Policy

## Supported Versions

Security fixes are shipped on `main` and delivered to users via signed GitHub Releases (`v7.12.0` and later):

| Version | Supported |
| :--- | :--- |
| Latest signed GitHub Release (`v7.12.x+`) | Yes |
| `main` branch | Yes |
| Pre-release development milestones (`v0.1`–`v0.9`) / unpatched upstream `v7.11.0` | No — please upgrade to the latest signed release |

---

## Privacy & Local-First Data Model

`voice-ime` is designed with a local-first privacy boundary:

1. **Local Audio Capture & Storage**
   - Audio is recorded locally via Rust `cpal` into 16 kHz mono 32-bit IEEE Float WAV files stored under your local data directory (`D:\Whispering\data\recordings\` or `%LOCALAPPDATA%\com.bradenwong.whispering\data\recordings\`).
   - You can enable automatic post-transcription audio deletion (`database.deleteAudioAfterTranscription`) so only Markdown transcripts remain after successful transcription.
   - When using the local ASR server (`http://127.0.0.1:8178`), recorded audio never leaves your machine.
2. **Loopback-Only Local ASR Server**
   - `asr_server/server.py` binds to `127.0.0.1` by default (never `0.0.0.0`), performs no outbound telemetry, and only reads model weights from the configured local `Model` directory.
   - `windows_proxy.rs` explicitly adds `127.0.0.0/8` to `NO_PROXY` before Tokio initializes so local loopback requests are never accidentally forwarded through a Windows system HTTP proxy.
3. **API Keys & Optional Cloud Post-Processing**
   - Cloud LLM or cloud ASR API keys (e.g., DeepSeek or custom OpenAI-compatible gateways) are stored strictly in the local desktop client (`localStorage` on your machine) and are **never** written to the Git repository, `data/dictionary/` JSON files, or release artifacts.
   - No transcript text is sent to any external server unless you explicitly configure a cloud transcription provider, cloud Transformation step, or remote gateway for hotword extraction/organization.
   - Note: if hotword auto-extraction or a Transformation is configured to use a remote/custom OpenAI-compatible endpoint, the text being processed (and matched hotwords/aliases) will be sent to that configured endpoint. Disable auto-extract / auto-inject in `/dictionary` or use local-only steps if you want strictly offline operation.
4. **Cryptographically Verified Auto-Updates**
   - Updates fetched from `https://github.com/JoshuaChen2008/voice-ime/releases/latest/download/latest.json` are verified by `tauri-plugin-updater` using the pinned Minisign public key (Key ID `F7CF02A787026373`) before installation. Unsigned or tampered installers are rejected.

---

## Secret Hygiene (Contributors & Maintainers)

- **Never commit** API keys, `.env` / `.env.*` files, personal `data/` recordings/transcripts/logs, or Minisign private signing keys (`*.key`, `voice-ime-updater.key`).
- Keep the Minisign private key outside any Git checkout (default: `%USERPROFILE%\.tauri\voice-ime-updater.key`) and upload it to GitHub Actions Secrets (`TAURI_SIGNING_PRIVATE_KEY`) via direct pipe without printing it to terminal output or chat logs (see [`docs/06-release-guide.md`](./docs/06-release-guide.md)).
- Run `.\scripts\preflight-release.ps1` before cutting any release tag to scan tracked files for accidental secret/private-key markers and verify updater public key consistency.
- Before attaching debug or console logs to a GitHub issue, inspect and redact any custom gateway URLs, authorization headers, tokens, or private transcripts.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please use GitHub's private vulnerability reporting flow:

1. Open a private security advisory at:
   <https://github.com/JoshuaChen2008/voice-ime/security/advisories/new>
2. Include as much of the following as possible:
   - Affected `voice-ime` version (or commit SHA) and Windows build.
   - Clear reproduction steps or a minimal proof of concept.
   - Potential security or privacy impact (e.g., arbitrary file access, privilege escalation, unintended data exfiltration, update signature bypass).
3. We aim to acknowledge receipt within **72 hours** and coordinate remediation and disclosure responsibly.

### Scope Note

- Issues specific to `voice-ime`'s customizations (`whispering-l10n/`, `asr_server/`, `scripts/`, release/updater pipeline) are in scope here.
- Vulnerabilities exclusively in unmodified upstream projects (`EpicenterHQ/epicenter`, Tauri, Chromium WebView2, `transcribe-cpp`, or upstream model runtimes) should also be reported to their respective upstream security contacts.
