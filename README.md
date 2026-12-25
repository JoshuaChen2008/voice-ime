# voice-ime

[![CI](https://github.com/JoshuaChen2008/voice-ime/actions/workflows/ci.yml/badge.svg)](https://github.com/JoshuaChen2008/voice-ime/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/JoshuaChen2008/voice-ime)](https://github.com/JoshuaChen2008/voice-ime/releases/latest)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![Platform: Windows 11 x64](https://img.shields.io/badge/Platform-Windows_11_x64-0078D6.svg)](#快速开始windows-11-x64)

面向 **Windows 11**、主打**中英混说高精度**的独立维护开源 AI 语音输入法。基于深度定制的 **Whispering `v7.11.0`** 桌面客户端、零常驻显存的本地多模型 GPU 语音识别服务（**`Qwen3-ASR-1.7B (Q8_0)`** / **`Cohere Transcribe 2.0 (Q8_0)`**，支持停顿分段实时上屏预览）以及可选的 **DeepSeek**（或任意 OpenAI 兼容模型）上下文自适应润色。

> **English summary**: `voice-ime` is an independently maintained open-source Windows 11 AI voice IME built as a derivative of [Whispering `v7.11.0`](https://github.com/EpicenterHQ/epicenter) (GNU AGPL-3.0). It pairs a customized Win11 desktop client (frameless chrome, floating waveform & live-preview pill, `WH_KEYBOARD_LL` right-modifier hotkeys, Win32 Delayed Rendering clipboard-preserving paste + LLM output guard, foreground UIA/RAM-only OCR context + adaptive polish, personal hotword dictionary with post-paste edit learning & loopback agent bridge, signed GitHub Releases auto-updater) with a loopback-only local GGUF GPU ASR server (`Qwen3-ASR-1.7B` / `Cohere Transcribe 2.0`, zero idle VRAM + hotkey warmup + pause-based Float32 WebSocket live streaming).

---

## 核心特性

- **原生 Win11 桌面体验、无损剪贴板投放与输出护栏**
  - 暗色无边框标题栏（圆角 DWM、`Ctrl+K` 中英双语命令面板、本地 ASR 状态与 **1-Click 模型切换弹层**、通知中心抽屉、置顶/托盘常驻、单实例唤起、窗口几何持久化）、运行期中英切换与 3 态主题。
  - 仿 Typeless 底部居中悬浮状态胶囊（`cpal` 实时 RMS 波形、实时流式字幕预览、计时、点击取消/停止），全程不抢焦点并在上屏前自动恢复外部前台窗口焦点。
  - **无损剪贴板恢复与单次终态投放**：通过 Win32 Delayed Rendering（`paste-owner`）自动保存并在粘贴完成后无损恢复用户原剪贴板内容（含富文本/文件/图像句柄），支持可选自动回车发送、单次终态投放（杜绝重复粘贴）以及 **LLM 输出护栏**（检测异常扩写、提示词泄漏、拒答或空输出时自动兜底贴入转写原文）。
- **前台上下文感知 + 场景自适应润色**
  - 按下热键瞬间并发采集前台应用元信息、`CUIAutomation8` 光标附近输入上下文，以及可选纯内存 `Windows.Media.Ocr` 屏幕词条（不落盘、仅驻留内存），支持按应用进程/标题自动路由不同后处理规则。
  - **4 档自适应润色与标点风格**：识别口语自纠与口头禅、保护代码/路径/专有名词、注入上下文同音提示，并在 LLM 后处理未启用或关闭自适应模式时依然保留安全上下文热词召回。
- **高精度本地多模型 ASR + 停顿分段 Float32 实时流式预览（空闲 0 显存）**
  - 内置无黑窗托管本地 ASR 服务（`asr_server/` + `asr_manager.rs`，支持 Windows Job Object 随退出清理、自动接管外部服务与一键释放显存）。
  - **`Qwen3-ASR-1.7B (Q8_0)`**（中英混说推荐默认，原生支持热词偏置，2.035 GiB）与 **`Cohere Transcribe 2.0 (Q8_0)`**（多语种备选，2.191 GiB）共存并支持在线热切换（切换前自动卸载旧模型，不叠加显存）。
  - **6x 瘦身流式录音与停顿实时预览**：Rust `cpal` 回调经多相 Kaiser-sinc 重采样输出 `16 kHz 单声道 32-bit IEEE Float WAV`（`64 KB/s`，避免 PCM16 轻声量化噪底损失）；说话期间通过 `/v1/live` WebSocket 实时推送 `f32le_16k_mono` 音频流，服务端基于有状态重叠相加 `80 Hz` 低切与停顿分句增量返回预览文本并回显到悬浮胶囊，WebSocket 不可用时自动无缝回退整段 HTTP 批处理。
  - **按下即预热（Hotkey Async Warmup）**：按下录音键或 VAD 检测到人声瞬间异步发送 `POST {baseUrl}/v1/warmup`，将 2–3 秒 GPU 冷加载隐藏在说话期间，同时保留 5 分钟空闲自动卸载（`IDLE_UNLOAD_SECONDS=300`）、`zh` 语言护栏、静默底噪防幻觉门限与 `-44 ~ -48 dBFS` 轻声麦克风峰值保护增益。
- **个人热词库、粘贴后改错自学习与 Agent 词库桥接**
  - `/dictionary` 热词库支持手动维护、两级召回（直接/拼音模糊/英文模糊/音译辅音骨架）、自动纠错规则、后台自动提取与整理；已启用热词同时直连 `Qwen3-ASR-1.7B`（最多 80 条经 `vocabulary` 偏置）与 LLM 后处理提示词。
  - **粘贴后改错自学习与本地 Agent 写回闭环**：内置被动式 UIA 粘贴后编辑观察器，捕捉用户对刚粘贴文本的手动修正并推荐沉淀为个人词条/替换规则（亦支持一键快捷纠错）；提供仅监听本机回环 `127.0.0.1:8179` 的轻量词库 HTTP 桥接接口，允许外部 Agent 工具安全写入/查询个人术语库。
  - **隐私提示**：若配置了自定义/云端 LLM API Key，`/dictionary` 的「从历史自动提取热词」默认处于开启状态；如需严格离线或仅手动管理，可在 `/dictionary` 页面独立关闭自动提取、自动注入与上下文感知开关。
- **低级键盘钩子、Windows 代理容错与签名自动更新**
  - Win32 `WH_KEYBOARD_LL` 支持 `右 Alt`、`右 Ctrl`、`右 Alt + 右 Ctrl` 等左右/单独修饰键，完美兼容中文输入法（Microsoft Pinyin `Process` 键回退）。
  - `windows_proxy.rs` 自动将 `127.*` 转为 CIDR `127.0.0.0/8` 写入 `NO_PROXY`，彻底避免系统代理劫持本地回环；HTTP 响应先按文本读取再安全解析 JSON，防止空体 `502` 卡住转写状态。
  - 接入 `JoshuaChen2008/voice-ime` GitHub Releases、独立 Minisign 签名验签与 NSIS `currentUser` + `passive` 静默原地升级。

---

## 快速开始（Windows 11 x64）

### 1. 安装客户端

前往 [**GitHub Releases**](https://github.com/JoshuaChen2008/voice-ime/releases/latest) 下载并运行最新版本的 `Whispering_*_x64-setup.exe`（NSIS 用户级安装，无需管理员权限）。

- 默认支持任意云端转写接口；如需**本地 GPU 免费高精度识别**，请继续完成第 2 步。
- 便携路径自动发现：若本机存在 `D:\Whispering` 目录则沿用 `D:\Whispering\{data,Model,asr-venv}`；否则自动使用 `%LOCALAPPDATA%\com.bradenwong.whispering\{data,Model,asr-venv}`（亦支持在客户端安装目录下放置 `Model/` 与 `asr-venv/`）。

### 2. 配置本地 GPU ASR 环境并下载模型（可选，推荐 NVIDIA CUDA 12）

1. **创建 Python 3.12 虚拟环境（`asr-venv`）并安装 [`asr_server/requirements.txt`](./asr_server/requirements.txt)**（包含 `fastapi`、`uvicorn`、`python-multipart`、`numpy`、`websockets` 以及自带 CUDA 12 运行时 wheel 的 `transcribe-cpp[cu12]`，无需安装 PyTorch 或 `nvcc`）：

```powershell
# 非 D: 盘便携默认路径（若本机使用 D:\Whispering，请将路径替换为 D:\Whispering\asr-venv）
$venvDir = "$env:LOCALAPPDATA\com.bradenwong.whispering\asr-venv"

# 方式 A：使用系统 Python 3.12
python -m venv $venvDir
& "$venvDir\Scripts\python.exe" -m pip install -r asr_server\requirements.txt

# 方式 B：使用 uv（更快）
# uv venv $venvDir --python 3.12
# uv pip install --python "$venvDir\Scripts\python.exe" -r asr_server\requirements.txt

# 无 NVIDIA GPU 的 CPU 回退安装（省略 [cu12]）：
# & "$venvDir\Scripts\python.exe" -m pip install fastapi uvicorn python-multipart numpy "websockets>=13.0" "transcribe-cpp>=0.6.0"
```

2. **下载并校验 Apache-2.0 GGUF 模型**（元数据与 SHA-256 声明在 [`asr_server/models.json`](./asr_server/models.json)；未传 `-ModelDir` 时，非 `D:` 盘机器自动下载到 `%LOCALAPPDATA%\com.bradenwong.whispering\Model`，存在 `D:\Whispering` 时则落盘至 `D:\Whispering\Model`）：

```powershell
# 查看可用模型与本地状态
.\scripts\download-models.ps1 -List

# 下载推荐默认模型（Qwen3-ASR-1.7B Q8_0，约 2.03 GiB；自动识别 Windows 系统代理并支持回退 hf-mirror）
.\scripts\download-models.ps1 -Model qwen3-asr-1.7b -Mirror auto

# 同时下载 Qwen3-ASR-1.7B 与 Cohere Transcribe 2.0
.\scripts\download-models.ps1 -Model all -Mirror auto

# 仅校验已下载模型的精确字节数与 SHA-256
.\scripts\download-models.ps1 -Model all -VerifyOnly
```

### 3. 配置客户端

1. **转写服务（Speaches）**：在「设置 -> 转写」选择 `Speaches`，Base URL 填写 `http://127.0.0.1:8178`（**不要**带尾部 `/v1`），默认模型为 `qwen3-asr-1.7b`（后续可随时在标题栏或设置页一键切换）。
2. **快捷键**：在「快捷键」为「按住说话（Push to talk）」选择预设（如 `右 Alt`、`右 Ctrl`、`右 Alt + 右 Ctrl` 或 `Alt + Shift + D`）。
3. **可选 LLM 后处理**：在「文本后处理（Transformations）」配置 DeepSeek（`https://api.deepseek.com/v1`，模型 `deepseek-chat`）或任意 OpenAI 兼容网关，参考 [`prompts/deepseek-prompts.md`](./prompts/deepseek-prompts.md)。API Key 仅保存在本机客户端内，绝不写入仓库。

---

## 自动更新行为

- **更新清单**：`https://github.com/JoshuaChen2008/voice-ime/releases/latest/download/latest.json`
- **验签机制**：客户端使用内置的独立 Minisign 公钥（Key ID `F7CF02A787026373`）强制校验安装包签名，通过 Rust `reqwest` / `hyper-util` 自动继承 Windows 系统代理（同时 `windows_proxy.rs` 将 `127.0.0.0/8` 写入 `NO_PROXY` 确保本地回环直连）。
- **触发时机**：启动约 5 秒后静默检查（可在「设置 -> 通用」关闭 `启动时自动检查更新`，离线/无网时静默忽略），也支持随时点击「检查更新」或在 `Ctrl+K` 命令面板触发（手动检查会明确提示是否已是最新版）。
- **无损原地升级**：先下载并完成 Minisign 验签，确认无误后再停止托管的本地 ASR 进程释放文件锁并执行 NSIS 安装（下载或验签失败不会中断正在运行的本地 ASR）；NSIS 仅覆盖客户端程序与内置 `resources/asr_server/{server.py,live_asr.py,models.json}`，**绝不删除或覆盖**已下载的 `Model/`、`asr-venv/`、`data/` 历史/热词/规则及本地设置。

---

## 架构与仓库结构

`voice-ime` 采用**可复现 Overlay + Patch 架构**：在 GitHub Actions 与本地构建中均基于固定的上游 `EpicenterHQ/epicenter` `v7.11.0` 提交（`a6b15c28db9076742d7ae7014f8ec9f97aa615d1`），叠加 `whispering-l10n/` 定制层与 `asr_server/` 打包资源；每个 GitHub Release 同时随安装包附上完整的 AGPLv3 对应源码归档 `voice-ime-<tag>-source.tar.gz`。

```text
Global Hotkey (WH_KEYBOARD_LL / RightAlt / RightCtrl)
   │
   ▼
Whispering Desktop Client (Tauri v2 + Svelte 5 + Rust cpal 16kHz Mono Float32 WAV)
   ├─[Foreground / UIA / RAM-Only WinRT OCR Context Capture]
   ├─[POST http://127.0.0.1:8178/v1/warmup]                (async GPU pre-warm on keydown)
   ├─[WS   ws://127.0.0.1:8178/v1/live]                    (pause-based f32le live preview -> overlay)
   ├─[POST http://127.0.0.1:8178/v1/audio/transcriptions]  (local ASR fallback + /dictionary vocabulary)
   │    └─ asr_server/{server.py,live_asr.py} (FastAPI + transcribe-cpp GGUF, idle VRAM unload)
   ├─[Adaptive Polish + Hotword Recall + Output Guard]     (optional DeepSeek / OpenAI-compatible)
   ├─[Delayed-Rendering Clipboard-Preserving Paste & Focus-Safe Delivery]
   └─[Post-Paste UIA Edit Observer & 127.0.0.1:8179 Lexicon Loopback Bridge]
```

| 路径 | 说明 |
| :--- | :--- |
| `.github/` | CI 门禁（`workflows/ci.yml`）、Windows NSIS 签名发版与 AGPLv3 源码归档流水线（`workflows/release-windows.yml`）与 Issue/PR 模板 |
| `asr_server/` | OpenAI / `Speaches` 兼容多模型本地 ASR 服务（`server.py`、`live_asr.py`、`models.json`、`requirements.txt`、`start-asr.ps1`、`test_server.py`、`test_live_asr.py`） |
| `whispering-l10n/` | 基于 Whispering `v7.11.0` 的 `zh-cn.ts` 词典、新增源码镜像（`files/`）、LF 补丁（`upstream.patch`）与本地一键重编脚本（`apply-and-build.ps1`） |
| `scripts/` | PowerShell 5.1 运维工具：`download-models.ps1`（模型下载校验）、`generate-updater-key.ps1`（Minisign 密钥生成，`@tauri-apps/cli >= 2.10.1`）、`preflight-release.ps1`（发版前自检） |
| `prompts/` | DeepSeek 3 套场景化润色提示词模板（日常聊天、编程与 AI 对话、书面文档） |
| `docs/` | GitHub Releases 发布与自动更新操作手册（`06-release-guide.md`） |
| `LICENSE` / `THIRD_PARTY_NOTICES.md` | GNU AGPLv3 协议正文与上游/第三方组件致谢声明 |
| `SECURITY.md` / `AGENTS.md` | 安全与隐私策略、开发导航与 Win11 架构/踩坑清单 |

---

## 本地开发、测试与发版

- **环境要求**：Windows 11 x64、Visual Studio Build Tools（MSVC + CMake，脚本通过 `vswhere.exe` 自动发现）、Rust stable、Bun（`1.3.x`）、Node.js LTS、Python 3.12、Git（建议 `core.autocrlf=false`，仓库 `.gitattributes` 已锁定 `*.patch` 为 LF）。
- **准备上游底座并本地构建**：
  ```powershell
  # 1. 检出固定上游 EpicenterHQ/epicenter v7.11.0（仅首次需要）
  git clone --no-checkout https://github.com/EpicenterHQ/epicenter.git D:\A1\whispering-src
  git -C D:\A1\whispering-src -c core.autocrlf=false checkout a6b15c28db9076742d7ae7014f8ec9f97aa615d1
  Push-Location D:\A1\whispering-src; bun install; Pop-Location

  # 2. 构建生产二进制并跳过覆盖已运行的客户端（可用 -WhisperingSrc 指定其他目录）
  .\whispering-l10n\apply-and-build.ps1 -SkipInstall

  # 3. 本地打包 NSIS 安装包（未设置 TAURI_SIGNING_PRIVATE_KEY 时自动以未签名模式打包）
  .\whispering-l10n\apply-and-build.ps1 -BundleNsis -SkipInstall
  ```
- **发版前自检**：
  ```powershell
  .\scripts\preflight-release.ps1 -CheckGitHub -Tag v7.12.0
  ```
- 完整本地开发规范与踩坑清单见 [**AGENTS.md**](./AGENTS.md)；独立仓库初始化、签名密钥管理与 GitHub Releases 发版流程见 [**docs/06-release-guide.md**](./docs/06-release-guide.md)。

---

## 文档索引

1. [**docs/06-release-guide.md**](./docs/06-release-guide.md) — GitHub Releases 独立发布、签名密钥与自动更新操作指南
2. [**AGENTS.md**](./AGENTS.md) — 开发导航、边界与 Win11 架构/踩坑清单
3. [**prompts/deepseek-prompts.md**](./prompts/deepseek-prompts.md) — DeepSeek 后处理提示词参考
4. [**SECURITY.md**](./SECURITY.md) · [**THIRD_PARTY_NOTICES.md**](./THIRD_PARTY_NOTICES.md) · [**LICENSE**](./LICENSE)

---

## 上游致谢与开源协议

- 本项目为独立维护的衍生开源产品，遵循 **GNU Affero General Public License v3.0 (AGPL-3.0)** 发布，完整协议正文见 [**LICENSE**](./LICENSE)。
- 桌面客户端底座源自 [**EpicenterHQ/epicenter**](https://github.com/EpicenterHQ/epicenter)（Whispering `v7.11.0`，Copyright © 2023–2025 Braden Wong，AGPL-3.0）；本地模型权重遵循 Apache-2.0（[**Qwen3-ASR-1.7B**](https://huggingface.co/Qwen/Qwen3-ASR-1.7B)、[**Cohere Transcribe 2.0**](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)），推理引擎与框架依托 [`transcribe-cpp`](https://github.com/handy-computer/transcribe.cpp)、Tauri、Svelte 与 Rust/Python 开源社区。完整第三方声明见 [**THIRD_PARTY_NOTICES.md**](./THIRD_PARTY_NOTICES.md)。
