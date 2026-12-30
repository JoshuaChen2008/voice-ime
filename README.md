<div align="center">
  <img src="./whispering-l10n/assets/icon-b1-m3-tonal.svg" width="88" height="88" alt="voice-ime logo" />
  <h1>voice-ime</h1>
  <p>
    <strong>面向 Windows 11 的本地优先 AI 语音输入法</strong><br />
    中英混说高精度 · 场景自适应润色 · 越用越懂你的个人热词库
  </p>
  <p>
    <sub>
      An independently maintained, open-source Windows 11 AI voice IME built on Whispering <code>v7.11.0</code> — pairing local GPU speech recognition (<code>Qwen3-ASR 1.7B</code> / <code>Cohere Transcribe 2.0</code>), context-aware LLM polish, and a self-learning hotword dictionary.
    </sub>
  </p>

  <p>
    <a href="https://github.com/JoshuaChen2008/voice-ime/releases/latest"><img src="https://img.shields.io/github/v/release/JoshuaChen2008/voice-ime?style=flat-square&color=ee4b22" alt="Release" /></a>
    <a href="https://github.com/JoshuaChen2008/voice-ime/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/JoshuaChen2008/voice-ime/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-2f6feb?style=flat-square" alt="License: AGPL-3.0" /></a>
    <a href="#3-步快速开始"><img src="https://img.shields.io/badge/Platform-Windows%2011%20x64-0078D6?style=flat-square" alt="Windows 11 x64" /></a>
  </p>

  <p>
    <a href="#核心亮点">核心亮点</a> &nbsp;·&nbsp;
    <a href="#界面一览">界面一览</a> &nbsp;·&nbsp;
    <a href="#3-步快速开始">3 步快速开始</a> &nbsp;·&nbsp;
    <a href="#支持的本地模型">本地模型</a> &nbsp;·&nbsp;
    <a href="#架构与本地构建">架构与构建</a>
  </p>

  <br />

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-light.png" />
    <img src="./docs/assets/hero-light.png" width="100%" alt="voice-ime 主界面" />
  </picture>
</div>

---

## 核心亮点

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>中英混说高精度，本地零费用</strong><br />
      内置托管本地 GPU 语音识别服务（零黑窗），默认搭载 <code>Qwen3-ASR 1.7B</code>，原生支持热词声学偏置；可与 <code>Cohere Transcribe 2.0</code> 一键热切换，切换前自动卸载旧模型不叠加显存。启动预热、1 小时智能保活，空闲自动释放显存。
    </td>
    <td width="50%" valign="top">
      <strong>按住就说，松手即达</strong><br />
      底层低级键盘钩子原生支持 <code>右 Alt</code>、<code>右 Ctrl</code>、<code>右 Alt + 右 Ctrl</code> 等单修饰键触发，与微软拼音等中文输入法零冲突。按下瞬间异步预热 GPU 并启用麦克风热缓存，说话停顿即可在悬浮胶囊实时预览字幕。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>懂场景的 AI 自适应润色</strong><br />
      按热键瞬间感知前台软件与输入上下文，在 IDE、终端、AI 对话、微信与文档间自动路由润色模板；支持多供应商 API 卡片拖拽排位（<code>#1</code> 即全局主模型）、任意位置设唯一兜底模型，以及零 JSON 的思考开关与思考等级控制。
    </td>
    <td width="50%" valign="top">
      <strong>越用越懂你的个人热词库</strong><br />
      高密度三列词库直连本地 ASR 偏置与润色提示词，支持拼音/英文模糊召回与自动直替。粘贴后你顺手修正的错别字，后台可自动学习并沉淀为个人词条，同时提供本机回环（<code>127.0.0.1:8179</code>）Agent 词库桥接。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>不抢焦点，不毁剪贴板</strong><br />
      底部居中悬浮波形胶囊全程不抢占输入光标；采用 Windows 延迟渲染机制，粘贴完毕自动无损还原原剪贴板内容（含图片、文件与富文本）。内置输出护栏，LLM 异常扩写或超时失败时自动兜底贴入原转写文本。
    </td>
    <td width="50%" valign="top">
      <strong>本地优先，隐私与更新可控</strong><br />
      本地转写音频不离机，可选屏幕 OCR 纯内存运行绝不落盘，API Key 仅存本机，所有云端润色与自动学习均可独立关闭。支持基于 Minisign 验签的静默原地自动更新，升级绝不覆盖你的模型、历史与热词库。
    </td>
  </tr>
</table>

---

## 界面一览

> 截图自动适配 GitHub 深色 / 浅色模式。

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/overlay-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/assets/overlay-light.png" />
        <img src="./docs/assets/overlay-light.png" width="100%" alt="悬浮录音胶囊与停顿实时流式预览" />
      </picture>
      <sub><strong>悬浮录音胶囊</strong> · 全程不抢焦点，停顿实时预览字幕，松手无损粘贴</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/polish-modes-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/assets/polish-modes-light.png" />
        <img src="./docs/assets/polish-modes-light.png" width="100%" alt="润色模式与按前台软件自动切换" />
      </picture>
      <sub><strong>润色模式</strong> · 按当前软件自动切换风格，自定义提示词与抽屉式编辑</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/dictionary-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/assets/dictionary-light.png" />
        <img src="./docs/assets/dictionary-light.png" width="100%" alt="高密度个人热词库" />
      </picture>
      <sub><strong>个人热词库</strong> · 三列高密度浏览，粘贴后改错自学习与高频错字自动替换</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/api-providers-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/assets/api-providers-light.png" />
        <img src="./docs/assets/api-providers-light.png" width="100%" alt="多供应商 API 卡片与拖拽优先级" />
      </picture>
      <sub><strong>多供应商 API 配置</strong> · 拖拽排位定主模型、任意位置设唯一兜底与思考等级</sub>
    </td>
  </tr>
</table>

---

## 3 步快速开始

### 1. 安装客户端

前往 [**GitHub Releases**](https://github.com/JoshuaChen2008/voice-ime/releases/latest) 下载并运行最新版本的 `voice-ime_*_x64-setup.exe`（NSIS 用户级安装，无需管理员权限）。

- 默认即可接入任意云端转写接口；如需 **本地 GPU 免费高精度识别**，继续第 2 步。
- 数据与模型目录自动发现：存在 `D:\Whispering` 时自动沿用，否则默认落盘在 `%LOCALAPPDATA%\com.bradenwong.whispering\`。

### 2. 配置本地 GPU 语音识别（可选，推荐 NVIDIA CUDA 12）

**① 创建 Python 3.12 环境并安装依赖**（`transcribe-cpp[cu12]` 自带 CUDA 12 运行时，无需安装 PyTorch 或 `nvcc`）：

```powershell
# 若使用 D:\Whispering 目录，将 $venvDir 替换为 D:\Whispering\asr-venv
$venvDir = "$env:LOCALAPPDATA\com.bradenwong.whispering\asr-venv"

python -m venv $venvDir
& "$venvDir\Scripts\python.exe" -m pip install -r asr_server\requirements.txt

# 无 NVIDIA GPU 时可改为纯 CPU 安装：
# & "$venvDir\Scripts\python.exe" -m pip install fastapi uvicorn python-multipart numpy "websockets>=13.0" "transcribe-cpp>=0.6.0"
```

**② 一键下载并校验 GGUF 模型**（自动识别 Windows 系统代理并支持回退 `hf-mirror`）：

```powershell
# 下载默认推荐模型 Qwen3-ASR 1.7B (~2.04 GiB)
.\scripts\download-models.ps1 -Model qwen3-asr-1.7b -Mirror auto

# 可选：同时下载全部本地模型 / 仅做 SHA-256 校验
.\scripts\download-models.ps1 -Model all -Mirror auto
.\scripts\download-models.ps1 -Model all -VerifyOnly
```

### 3. 开始使用

1. **语音转写**：在「语音转写」选择本地 `Speaches`（Base URL 填 `http://127.0.0.1:8178`，不带 `/v1`），默认模型为 `qwen3-asr-1.7b`，后续可在标题栏或首页随时一键切换。
2. **快捷键**：在「快捷键」为「按住说话（Push to talk）」选择 `右 Alt`、`右 Ctrl` 或自定义组合键。
3. **可选 AI 润色**：在「设置 → API 配置」添加 DeepSeek、通义千问、OpenAI 或本地 Ollama 卡片，拖动至 `#1` 即设为全局主模型；提示词参考 [`prompts/deepseek-prompts.md`](./prompts/deepseek-prompts.md)。

---

## 支持的本地模型

所有本地模型均遵循 **Apache-2.0** 协议，元数据与精确 SHA-256 声明在 [`asr_server/models.json`](./asr_server/models.json)，不会打包进仓库或安装包，由用户按需下载。

| 模型 | 量化 | 体积 | 适用场景 | 热词声学偏置 |
| :--- | :---: | :---: | :--- | :---: |
| **Qwen3-ASR 1.7B**（默认推荐） | `Q8_0` | ~2.04 GiB | 中文与中英混说高精度识别，日常与编程主力 | 支持 |
| **Cohere Transcribe 2.0** | `Q8_0` | ~2.19 GiB | 14 语种多语言识别与长音频转写备选 | — |

---

## 架构与本地构建

<details>
<summary><strong>系统工作流与仓库结构</strong></summary>

<br />

`voice-ime` 采用**可复现 Overlay + Patch 架构**：基于固定上游 `EpicenterHQ/epicenter` `v7.11.0`（`a6b15c28db9076742d7ae7014f8ec9f97aa615d1`），在本地与 GitHub Actions 构建时叠加 `whispering-l10n/` 定制层与 `asr_server/` 资源；每次发版同时附上完整 AGPL-3.0 对应源码归档 `voice-ime-<tag>-source.tar.gz`。

```text
Global Hotkey (WH_KEYBOARD_LL: RightAlt / RightCtrl)
   │
   ▼
voice-ime Desktop Client (Tauri v2 · Svelte 5 · Rust cpal 16kHz Mono Float32 WAV)
   ├─ Foreground App / UIA / RAM-Only WinRT OCR Context Capture
   ├─ POST http://127.0.0.1:8178/v1/warmup                (hotkey async GPU warm-up)
   ├─ WS   ws://127.0.0.1:8178/v1/live                    (pause-based f32le live preview -> floating pill)
   ├─ POST http://127.0.0.1:8178/v1/audio/transcriptions  (local ASR fallback + /dictionary vocabulary)
   │    └─ asr_server/{server.py,live_asr.py} (FastAPI + transcribe-cpp GGUF, 1h keepalive & idle unload)
   ├─ Speculative & Adaptive Polish + Hotword Recall + Output Guard
   ├─ Delayed-Rendering Clipboard-Preserving Paste & Focus-Safe Delivery
   └─ Post-Paste UIA Edit Observer & 127.0.0.1:8179 Lexicon Loopback Bridge
```

| 路径 | 说明 |
| :--- | :--- |
| `asr_server/` | OpenAI / Speaches 兼容多模型本地 ASR 服务（`server.py`、`live_asr.py`、`models.json`、`requirements.txt`、单测） |
| `whispering-l10n/` | 基于 Whispering `v7.11.0` 的中文本地化字典（`zh-cn.ts`）、新增源码镜像（`files/`）、纯 LF 补丁（`upstream.patch`）与构建脚本 |
| `scripts/` | PowerShell 5.1 运维脚本：模型下载校验（`download-models.ps1`）、签名密钥生成、发版前自检（`preflight-release.ps1`） |
| `prompts/` | 场景化润色提示词参考模板（日常聊天、编程与 AI 对话、书面文档） |
| `.github/` | CI 门禁（`ci.yml`）与 Windows NSIS 签名发版 + AGPLv3 源码归档流水线（`release-windows.yml`） |
| `docs/` | 发布与自动更新操作手册（[`06-release-guide.md`](./docs/06-release-guide.md)）及 README 截图资源 |

</details>

<details>
<summary><strong>自动更新与隐私说明</strong></summary>

<br />

- **签名自动更新**：从 `JoshuaChen2008/voice-ime` GitHub Releases 拉取 `latest.json`，使用内置独立 Minisign 公钥（Key ID `F7CF02A787026373`）校验安装包完整性，自动继承 Windows 系统代理并保持 `127.0.0.0/8` 本地回环直连。
- **无损原地升级**：先下载并完成验签，确认无误后再停止托管的本地 ASR 进程并执行 NSIS 静默升级；升级仅更新客户端程序与内置 `asr_server` 脚本，**不会删除或覆盖**已下载的 `Model/`、`asr-venv/`、`data/` 历史记录、热词库与设置。
- **隐私边界**：本地识别音频始终留在设备内；屏幕 OCR 仅驻留内存不落盘；API Key 仅保存在本机。若配置了云端 LLM，`/dictionary` 的「从历史自动提取热词」默认开启，如需严格离线可在 `/dictionary` 与「上下文与隐私」页面独立关闭。完整策略见 [**SECURITY.md**](./SECURITY.md)。

</details>

<details>
<summary><strong>从源码本地构建与发版</strong></summary>

<br />

**环境要求**：Windows 11 x64、Visual Studio Build Tools（MSVC + CMake，脚本通过 `vswhere.exe` 自动检测）、Rust stable、Bun `1.3.x`、Node.js LTS、Python 3.12、Git。

```powershell
# 1. 检出固定上游 Whispering v7.11.0 底座（仅首次需要）
git clone --no-checkout https://github.com/EpicenterHQ/epicenter.git D:\A1\whispering-src
git -C D:\A1\whispering-src -c core.autocrlf=false checkout a6b15c28db9076742d7ae7014f8ec9f97aa615d1
Push-Location D:\A1\whispering-src; bun install; Pop-Location

# 2. 构建生产二进制（-SkipInstall 避免覆盖正在运行的客户端）
.\whispering-l10n\apply-and-build.ps1 -SkipInstall

# 3. 本地打包 NSIS 安装包
.\whispering-l10n\apply-and-build.ps1 -BundleNsis -SkipInstall

# 4. 发版前一致性自检
.\scripts\preflight-release.ps1 -CheckGitHub -Tag v7.12.0
```

更多架构细节与 Win11 开发踩坑清单见 [**AGENTS.md**](./AGENTS.md)，完整发版与签名流程见 [**docs/06-release-guide.md**](./docs/06-release-guide.md)。

</details>

---

## 开源协议与致谢

- 本项目为独立维护的开源衍生产品，遵循 [**GNU AGPL-3.0**](./LICENSE) 协议发布。
- 桌面客户端底座源自 [**EpicenterHQ/epicenter**](https://github.com/EpicenterHQ/epicenter)（Whispering `v7.11.0`，Copyright © 2023–2025 Braden Wong，AGPL-3.0）；本地模型权重源自 [**Qwen3-ASR-1.7B**](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) 与 [**Cohere Transcribe 2.0**](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)（Apache-2.0）；底层引擎与框架依托 [`transcribe-cpp`](https://github.com/handy-computer/transcribe.cpp)、Tauri、Svelte、Rust 与 Python 开源社区。
- 完整上游修改说明与第三方组件声明见 [**THIRD_PARTY_NOTICES.md**](./THIRD_PARTY_NOTICES.md)，安全与隐私策略见 [**SECURITY.md**](./SECURITY.md)。
