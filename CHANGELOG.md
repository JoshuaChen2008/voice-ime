# Changelog

All notable changes to `voice-ime` are documented in this file.

> **Versioning note**: Development milestones prior to the first public signed installer are recorded as `v0.1`–`v0.9`. Starting with the first signed GitHub Release (`v7.12.0`), desktop installer versions follow SemVer strictly above the pinned upstream Whispering `v7.11.0` base so `tauri-plugin-updater` cleanly recognizes upgrades.

---

## [Unreleased] / Planned `v7.12.0` (Initial Signed GitHub Release)

### Added
- **Standalone Open-Source Repository Launch (`JoshuaChen2008/voice-ime`)**:
  - Verbatim GNU AGPLv3 [`LICENSE`](./LICENSE) and comprehensive [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) with explicit upstream attribution to `EpicenterHQ/epicenter` (Whispering `v7.11.0`, Braden Wong), Qwen3-ASR-1.7B, Cohere Transcribe 2.0, `transcribe-cpp`, `python-multipart`, and Tauri.
  - Public-ready [`README.md`](./README.md), [`SECURITY.md`](./SECURITY.md), [`CHANGELOG.md`](./CHANGELOG.md), and GitHub issue/PR templates (`.github/ISSUE_TEMPLATE/`, `.github/PULL_REQUEST_TEMPLATE.md`).
  - `asr_server/requirements.txt` specifying exact local ASR Python dependencies (`fastapi`, `uvicorn`, `python-multipart`, `numpy`, `transcribe-cpp[cu12]`) plus CPU fallback guidance.
  - Continuous Integration workflow (`.github/workflows/ci.yml`) running on `windows-latest` with Bun pinned via `bun-version-file`, LF-safe patch verification, branding/updater guardrails, `bun run check`, `bun run build`, `bun test`, `cargo test`, `models.json` validation, `py_compile`, stubbed `asr_server/test_server.py` integration tests, and PowerShell AST checks.
  - Release pre-flight validator (`scripts/preflight-release.ps1`) verifying clean tree, LF patch integrity, Minisign keypair & pubkey/branding match (without reading private key content), `models.json`/`requirements.txt`/Python/PowerShell syntax, AGPLv3 notices, hardened tracked-file secret hygiene, and optional GitHub remote/secret/tag checks (`-CheckGitHub`).
  - Automatic AGPLv3 Section 6(d) Corresponding Source archive (`voice-ime-<tag>-source.tar.gz`) packaged and uploaded to every GitHub Release by `.github/workflows/release-windows.yml`.
- **Branch Reconciliation & LF Hygiene**:
  - Reconciled all feature branches (`hotword-dict`, `perf-reduce-transcription-latency`, `align-readme-intent`, and `feat/hotword-dictionary`) cleanly into `main` with `docs/07-hotword-dictionary.md` and `.gitattributes` enforcing LF for `*.patch` files.

### Changed
- **Signing Key & CLI Hardening**: Upgraded updater key generation (`scripts/generate-updater-key.ps1`) and CI signing (`.github/workflows/release-windows.yml`) to require `@tauri-apps/cli >= 2.10.1` (resolving `tauri-apps/tauri#14829` passwordless key corruption on `2.9.6`), regenerated the production Minisign keypair (Key ID `F7CF02A787026373`), and verified signing with both unset and empty `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
- **Independent Branding & Attribution**: Updated Windows installer and binary metadata (`publisher`, `copyright`, `homepage`, descriptions), `Cargo.toml` repository, and in-app GitHub links to `JoshuaChen2008/voice-ime` (retaining `com.bradenwong.whispering` identifier for seamless local settings preservation).
- **Out-of-the-Box Local ASR Defaults**: Unified default local ASR model across client settings, `asr_manager.rs`, `server.py`, and `start-asr.ps1` to `qwen3-asr-1.7b` / `Qwen3-ASR-1.7B-Q8_0.gguf`, and updated `scripts/download-models.ps1` non-`D:` default directory to `%LOCALAPPDATA%\com.bradenwong.whispering\Model`.
- **Updater Safety & UX**: Refactored `installUpdateSafely` to run `download` (including Minisign verification) before stopping managed local ASR and running `install`, prevented `UpdateDialog` from showing premature completion on `Finished`, and surfaced visible toasts on manual `Ctrl+K -> Check for Updates` even under default `errors-only` toast filtering.
- **Release Pipeline & Runbook Hardening**: Fixed `.github/workflows/release-windows.yml` concurrency key (`inputs.tag_name || github.ref_name`), added a duplicate tag-push guard for already-published releases, sanitized tracked docs/prompts/tests of personal paths and private gateway names, hardened `whispering-l10n/apply-and-build.ps1` (`vswhere` auto-discovery & unsigned local `-BundleNsis`), and expanded [`docs/06-release-guide.md`](./docs/06-release-guide.md).

---

## [0.9] — 2026-12-20 (GitHub Releases Remote Auto-Updater & Portable Paths)

### Added
- Configured `tauri-plugin-updater` targeting `https://github.com/JoshuaChen2008/voice-ime/releases/latest/download/latest.json` with a dedicated Minisign signing public key (later regenerated on `@tauri-apps/cli >= 2.10.1` for `v7.12.0` -> Key ID `F7CF02A787026373`) and NSIS `currentUser` + `passive` upgrade mode (retaining identifier `com.bradenwong.whispering` for zero settings migration).
- Startup silent update check (5 s delay, toggleable via `system.autoCheckUpdates`), General Settings update panel, `Ctrl+K` command palette action, and monochrome titlebar update badge.
- Safe upgrade sequencing (`installUpdateSafely`) that stops the managed local ASR process before installing so Windows file locks never block updates.
- Bundled `asr_server/{server.py,models.json}` into Tauri `resources/asr_server/` and generalized `windows-data-dir.ts` & `asr_manager.rs` to preserve `D:\Whispering` when present while falling back to `%LOCALAPPDATA%\com.bradenwong.whispering` on non-`D:` PCs.
- Initial `.github/workflows/release-windows.yml`, `scripts/generate-updater-key.ps1`, `-BundleNsis` option in `whispering-l10n/apply-and-build.ps1`, and `docs/06-release-guide.md`.

---

## [0.8] — 2026-12-20 (Multi-Model Local ASR, Latency Overhaul & Model Downloader)

### Added
- **Hotkey Async Warmup**: Pressing the record hotkey or VAD `onSpeechStart` fires a non-blocking `POST {baseUrl}/v1/warmup` (2.5 s timeout, 2 s cooldown dedup, silent fault tolerance), hiding 2–3 s GPU cold loads inside speech time while preserving `IDLE_UNLOAD_SECONDS=300` (0 idle VRAM).
- **Multi-Model Local ASR & 1-Click Switching**: Coexisting `Qwen3-ASR-1.7B (Q8_0)` (ZH / ZH-EN recommended default) and `Cohere Transcribe 2.0 (Q8_0)` with quant-aware alias resolution, automatic hot-switching (unloading previous model first so VRAM never stacks), and 1-click switcher chips in Settings and Titlebar ASR popover.
- **Direct ASR Hotword Biasing**: `selectAsrVocabulary` sends up to 80 enabled `/dictionary` hotwords via the `vocabulary` JSON form field to bias `Qwen3-ASR-1.7B` directly during transcription (safely ignored on Cohere 2.0).
- **Model Manifest & Downloader**: Added `asr_server/models.json` and PowerShell 5.1 `scripts/download-models.ps1` with Windows system proxy detection, `huggingface` / `hf-mirror` auto-fallback, `.part` resume, and strict size + SHA-256 verification.

### Changed
- **6x Smaller Streaming Audio Pipeline**: Upgraded Rust `cpal` / `wav_writer.rs` to downmix and polyphase Kaiser-sinc resample on the worker thread, writing `16 kHz mono 32-bit IEEE Float WAV` (`64 KB/s`, 6x smaller than 48 kHz stereo f32) with zero PCM16 quantization loss for quiet `-44` to `-48 dBFS` microphones.
- **Non-Blocking ASR Server & Quiet-Mic Tuning**: Added O(1) `_meta_lock` snapshots and `anyio.to_thread.run_sync` offload so `GET /health` never blocks during CUDA load/inference; added pure-NumPy in-memory WAV decode (`wav-mem`), room-noise silence gate (preventing `'嗯。'` hallucinations), and `12.0x (+21.6 dB)` peak-bounded quiet-mic gain.
- Restored full DeepSeek thinking chain in `openai-compatible.ts` (exact `{ model, messages }` payload with bounded LRU client cache) to preserve contextual homophone repair.

---

## [0.7] — 2026-12-19 (Win11 Desktop Overhaul, Managed Local ASR & Hotword Dictionary)

### Added
- **Native Win11 Dark Frameless Chrome**: Custom `AppTitlebar` (DWM rounded corners, breadcrumbs, `Ctrl+K` bilingual command palette, local ASR status popover, notification center drawer, always-on-top / hide-to-tray / minimize / maximize / close), default close-to-tray, tray left-click wake, window geometry persistence (`window_state.rs`), and single-instance wake.
- **Managed Local ASR (`asr_manager.rs`)**: Windowless (`CREATE_NO_WINDOW`) local ASR lifecycle management via Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` tracking `system.asrStopOnExit`), direct `.no_proxy()` loopback health probes, external server adoption, and one-click VRAM unload.
- **Personal Hotword Dictionary (`/dictionary`)**: Manual hotword/alias/note management, two-tier recall (direct, ICU pinyin fuzzy matching, English fuzzy token, and transliteration consonant-skeleton matching), automatic background history extraction, and LLM-assisted deduplication/organization.
- Redesigned dictation console home screen (4 readiness cards, microphone stage, polished vs. raw dual view), runtime ZH/EN toggle, 3-state theme, master sound mute/volume/preview, and automatic raw-transcript paste fallback when post-processing fails.

---

## [0.6] — 2026-12-19 (Data Directory Layout, Audio Cleanup & Proxy/HTTP Resilience)

### Added
- Migrated Windows desktop data directory to `D:\Whispering\data\{recordings,transformations,transformation-runs,dictionary}\` with optional `database.deleteAudioAfterTranscription` cleanup.
- Added `windows_proxy.rs` (initializing before Tokio to translate WinINET `127.*` bypass rules into CIDR `127.0.0.0/8` in `NO_PROXY`) so local loopback requests (`127.0.0.1:8178`) are never routed through system proxies.

### Fixed
- Read HTTP response bodies via `response.text()` before `JSON.parse` across `http/{types,desktop,web}.ts` so empty/non-JSON `502` responses return clean `ResponseErr` instead of stranding recordings in `TRANSCRIBING`.
- Released `WavWriter` file handles cleanly on recording cancellation.

---

## [0.5] — 2026-12-19 (Windows Low-Level Hotkeys & Notification Filtering)

### Added
- Added Win32 `WH_KEYBOARD_LL` keyboard hook (`hotkey_hook.rs`) supporting `RightAlt`, `RightControl`, `RightAlt+RightControl`, and standalone/left-right modifier hotkeys with menu-bar suppression (`VK_NONAME`), exact key-set activation, and `GetAsyncKeyState` stale-key reconciliation.
- Added configurable OS and toast notification levels (`notifications.os.level` and `notifications.toast.level`, defaulting to `errors-only`) while always logging all events to in-app `NotificationLog`.

### Fixed
- Resolved 5 global shortcut UX and registration bugs, including Microsoft Pinyin (`e.key === 'Process'`) and shifted punctuation physical `e.code` fallback.

---

## [0.4] — 2026-12-18 (zh-CN Localization, Floating Overlay Pill & ASR Guardrails)

### Added
- Runtime Simplified Chinese localization (`whispering-l10n/zh-cn.ts`) and reproducible build pipeline (`whispering-l10n/apply-and-build.ps1`).
- Non-activating bottom-center floating status pill (`overlay.rs`) with live 30 FPS `cpal` RMS waveform bars, timer, click controls, and external foreground focus restoration before paste (`restore_external_focus_if_owned`).
- `ASR_DEFAULT_LANGUAGE=zh`, non-ZH/EN script language guard (`ASR_LANGUAGE_GUARD=1`), and gentle 80 Hz high-pass + quiet-mic gain preprocessing in `asr_server/server.py`.

---

## [0.1]–[0.3] — 2026-12-17–18 (Foundation)

### Added
- Initial repository setup, Windows 11 environment and model benchmarks (`docs/04-aligned-plan.md`).
- Minimal FastAPI + `transcribe-cpp` OpenAI/Speaches-compatible local ASR server (`asr_server/server.py`, `start-asr.ps1`) with lazy GPU loading and 5-minute idle VRAM unload.
- Three scenario-tuned DeepSeek post-processing prompt templates (`prompts/deepseek-prompts.md`).
