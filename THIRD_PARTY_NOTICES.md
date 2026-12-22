# Third-Party Notices & Attribution

`voice-ime` (<https://github.com/JoshuaChen2008/voice-ime>) is an **independently maintained derivative product** licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** (see [`LICENSE`](./LICENSE)).

`voice-ime` is maintained by JoshuaChen2008 and contributors. It is **not** affiliated with, endorsed by, or officially supported by EpicenterHQ / Braden Wong, Alibaba Qwen Team, Cohere Labs, Handy Computer, NVIDIA, or DeepSeek.

---

## Notice of Modification (GNU AGPLv3 Section 5 & Section 6(d))

In accordance with Sections 4, 5, and 6(d) of the GNU Affero General Public License v3.0:

- **Original work**: Whispering (`apps/whispering` in `EpicenterHQ/epicenter`, pinned tag `v7.11.0`, commit `a6b15c28db9076742d7ae7014f8ec9f97aa615d1`), Copyright © 2023–2025 Braden Wong, licensed under AGPL-3.0.
- **Modifications (2026)**: Substantially modified for Windows 11 Chinese / ZH-EN code-switching voice dictation, including:
  - Win11 native frameless titlebar, tray lifecycle, window geometry persistence, and runtime `zh-CN` / `en` localization (`whispering-l10n/`).
  - Non-activating floating waveform status overlay (`overlay.rs`) with focus-restoring paste.
  - Win32 `WH_KEYBOARD_LL` low-level hotkey hook (`hotkey_hook.rs`) supporting standalone and left/right modifier keys with IME compatibility.
  - Streaming 16 kHz mono 32-bit IEEE Float WAV capture with polyphase Kaiser-sinc resampling (`wav_writer.rs`).
  - Built-in windowless local ASR process manager (`asr_manager.rs`), hotkey async warmup (`/v1/warmup`), multi-model local OpenAI/Speaches-compatible ASR server (`asr_server/`), and 1-click model switching.
  - Personal hotword dictionary (`/dictionary`) with two-tier recall, history extraction, and direct ASR vocabulary biasing.
  - Windows WinINET proxy loopback bypass (`windows_proxy.rs`), HTTP error hardening, and notification level filtering.
  - Independent GitHub Releases auto-update configuration (`JoshuaChen2008/voice-ime`, dedicated Minisign signing key, independent publisher/homepage/copyright metadata, bundled `asr_server` resources, portable data paths).
- **Corresponding Source**: Full source code for all modifications (overlay files, patches, local ASR server, build scripts, and workflows) is published at <https://github.com/JoshuaChen2008/voice-ime>, paired with the pinned upstream commit `a6b15c28db9076742d7ae7014f8ec9f97aa615d1` of <https://github.com/EpicenterHQ/epicenter>. In addition, every GitHub Release published under `JoshuaChen2008/voice-ime` attaches a self-contained patched Corresponding Source archive (`voice-ime-<tag>-source.tar.gz`) directly alongside the binary installer.
- **Identifier Note**: The desktop application retains the Tauri bundle identifier `com.bradenwong.whispering` strictly to preserve existing users' local WebView2 storage and settings without migration loss. Installer publisher, homepage, updater endpoints, Minisign signing keys, and GitHub Releases are operated independently by `JoshuaChen2008/voice-ime`.

---

## Upstream & Third-Party Components

| Component | Upstream / Author | License | Relationship to `voice-ime` |
| :--- | :--- | :--- | :--- |
| **Whispering (`EpicenterHQ/epicenter` `v7.11.0`)** | Braden Wong / EpicenterHQ (<https://github.com/EpicenterHQ/epicenter>) | **AGPL-3.0** | Upstream desktop client codebase; modified via `whispering-l10n/` overlay and `upstream.patch`. |
| **Qwen3-ASR-1.7B** | Alibaba Qwen Team (<https://huggingface.co/Qwen/Qwen3-ASR-1.7B>); GGUF packaging by Handy Computer (<https://huggingface.co/handy-computer/Qwen3-ASR-1.7B-gguf>) | **Apache-2.0** | Optional local ASR model weights; **not bundled** in git or installers — downloaded separately on demand by the user via `scripts/download-models.ps1`. |
| **Cohere Transcribe 2.0** | Cohere Labs (<https://huggingface.co/CohereLabs/cohere-transcribe-2.0>); GGUF packaging by Handy Computer (<https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf>) | **Apache-2.0** | Optional multilingual local ASR model weights; **not bundled** in git or installers — downloaded separately on demand by the user via `scripts/download-models.ps1`. |
| **transcribe-cpp (`transcribe.cpp` / `ggml`)** | Handy Computer / `transcribe.cpp` & `ggml` contributors (<https://github.com/handy-computer/transcribe.cpp>) | **MIT** | Local GGUF/CUDA speech recognition inference engine installed separately in the user's Python `asr-venv` (`asr_server/requirements.txt`) and invoked by `asr_server/server.py`. |
| **Tauri v2 & Official Plugins** | The Tauri Programme within The Commons Conservancy (<https://tauri.app>) | **Apache-2.0 OR MIT** | Desktop shell, native WebView2 bridge, NSIS bundling, and signed auto-updater (`tauri-plugin-updater`). |
| **Svelte, SvelteKit, Bits UI, Tailwind CSS, Lucide** | Respective open-source maintainers | **MIT / ISC** | Desktop frontend UI framework, accessible primitives, styling, and iconography. |
| **Rust Audio, Input & Windows Crates** | `cpal` (Apache-2.0), `rubato` (MIT), `hound` (Apache-2.0), `enigo` (MIT), `tokio` (MIT), `serde` / `serde_json` (MIT OR Apache-2.0), `windows-sys` & `windows-registry` (MIT OR Apache-2.0), `transcribe-rs` (MIT) | **MIT / Apache-2.0** | Audio capture, polyphase resampling, WAV serialization, Win32 hooks/DWM/Job Objects, and input simulation. |
| **Python Local ASR Runtime Libraries** | `FastAPI` (MIT), `Uvicorn` (BSD-3-Clause), `python-multipart` (Apache-2.0), `AnyIO` (MIT), `NumPy` (BSD-3-Clause) | **MIT / Apache-2.0 / BSD-3-Clause** | HTTP server, multipart form upload handling, async thread offload, and pure-NumPy in-memory WAV decoding & 80 Hz high-pass filtering in `asr_server/server.py`. |
| **NVIDIA CUDA 12 Runtime Wheels (Optional)** | NVIDIA Corporation (`nvidia-cublas-cu12`, `nvidia-cuda-nvrtc-cu12`, `nvidia-cuda-runtime-cu12`) | **NVIDIA CUDA Toolkit EULA** | Pulled on demand from PyPI only when the user installs `transcribe-cpp[cu12]` into their local `asr-venv`; **never bundled** in this repository or desktop installers. |

---

## Optional User-Configured Cloud Services

`voice-ime` supports user-configured OpenAI-compatible LLM / ASR endpoints (such as DeepSeek or self-hosted gateways) through built-in Transformations and transcription providers. No proprietary API keys, models, or third-party cloud SDK credentials are bundled with `voice-ime`; users who enable cloud services are responsible for complying with the terms of their chosen providers.

---

## Complete Dependency License Metadata

For full transitive dependency lists and exact license files:

- **JavaScript / TypeScript & Rust dependencies**: Declared in upstream `EpicenterHQ/epicenter` (`v7.11.0`, commit `a6b15c28db9076742d7ae7014f8ec9f97aa615d1`) `package.json`, `bun.lock`, `apps/whispering/src-tauri/Cargo.toml`, and `Cargo.lock`, plus additions recorded in `whispering-l10n/upstream.patch` and each release's `voice-ime-<tag>-source.tar.gz`.
- **Downloaded GGUF model cards & Apache-2.0 notices**: Hosted at the upstream Hugging Face repositories listed in [`asr_server/models.json`](./asr_server/models.json).
- **Local Python ASR environment**: Inspect installed package license metadata in your local `asr-venv` via `pip show` / `importlib.metadata`.
