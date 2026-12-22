# 交接文档（Handoff）

- **时间**：2026-12-22（+08:00）
- **仓库与分支状态**：`D:\A1\voice-ime`（`main`，已收口合并全部本地功能分支并完成公开发布合规、CI/发版工作流加固与双模型交叉审计修复，尚未 `git push`）；Whispering 源码工作目录：`D:\A1\whispering-src`（`feat/hotword-dictionary`，基于 `EpicenterHQ/epicenter` `v7.11.0` `a6b15c2`，已完整包含 `whispering-v7-zh` `2b71db0`，工作区干净，尚未 `git push`）
- **导航与踩坑文档**：[AGENTS.md](../AGENTS.md)（以及定制源码内 `apps/whispering/AGENTS.md`）
- **当前阶段**：**v0.9 公开发布就绪（Pre-Launch Audited）** — 已完成 AGPL-3.0 开源合规（`LICENSE` / `THIRD_PARTY_NOTICES.md` / `SECURITY.md` / `CHANGELOG.md` / 二进制与安装包独立署名）、`@tauri-apps/cli >= 2.10.1` 重签 Minisign 密钥（Key ID `F7CF02A787026373`，已通过 `tauri signer sign` 实测）、全链路默认模型对齐 `Qwen3-ASR-1.7B`、先校验签名再停 ASR 安装的更新流程修复、`apply-and-build.ps1` 便携化加固及 CI/发版流水线与预检脚本。
- **详细方案与专项文档**：[04-aligned-plan.md](./04-aligned-plan.md) · [06-release-guide.md](./06-release-guide.md) · [07-hotword-dictionary.md](./07-hotword-dictionary.md)

---

## 1. 核心目标与已拍板约束

- **定位**：基于 Whispering `v7.11.0` 独立维护的开源 Win11 AI 语音输入法（`JoshuaChen2008/voice-ime`，AGPL-3.0；中英混说为主、精度第一，支持签名远程自动更新与非 `D:` 盘便携安装）。
- **底座**：**Whispering `v7.11.0`** 深度定制版（Win11 无边框标题栏、托盘常驻、托管本地 ASR、个人热词库、底部悬浮胶囊、通知降噪、`WH_KEYBOARD_LL` 左右修饰键热键、便携/兼容 `D:\Whispering\data\` 存储、代理回环直连）。
- **本地 ASR 策略**：**零常驻显存**（保留 `IDLE_UNLOAD_SECONDS=300` 空闲自动卸载），通过**按下录音键异步 `POST /v1/warmup`** 将 2–3s 冷加载隐藏在说话时间内；默认首选 **`Qwen3-ASR-1.7B (Q8_0)`**（支持热词偏置），可与 **`Cohere Transcribe 2.0 (Q8_0)`** 共存并 1-Click 热切换。
- **后处理策略**：继续使用 Whispering 内置 **Transformations** + 个人热词库召回 + OpenAI 兼容 **DeepSeek** 完整思考链纠错（保留精确 `{ model, messages }` 请求体，**不**强制 `reasoning_effort="none"` 以防同音词修复退化）。

---

## 2. v0.8 / v0.9 演进与公开发布加固摘要

### `D:\A1\whispering-src`（`feat/hotword-dictionary`，基于 `v7.11.0` `a6b15c2`）
- `6527a56` — 按下录音键 / VAD `onSpeechStart` 异步 `POST {baseUrl}/v1/warmup`（2.5s 超时、2s 去重防抖、静默容错、兼容本机与远端 URL）+ 精简录音管线冗余串行等待。
- `fc072a6` → `e93b246` — 保留 `openai-compatible.ts` 有界 LRU `OpenAI` 客户端缓存与单测钩子，回滚 `reasoning_effort="none"` / `temperature=0.1` 覆盖以保障 DeepSeek 上下文同音纠错精度。
- `6334763` — Rust `cpal` / `wav_writer.rs` 升级为**流式多相 Kaiser-sinc 抗混叠重采样**（`beta=9.0, cutoff=0.97`）输出 **`16kHz 单声道 32-bit IEEE Float WAV`（64 KB/s，缩小 6 倍）**，消除 PCM16 量化噪底损失。
- `a4a886a` — `selectAsrVocabulary(store, 80)` 将个人热词库已启用词条经 `vocabulary` JSON 表单字段送入 Speaches ASR；设置页与标题栏弹层新增单色双语 **1-Click 模型切换芯片**（`Qwen3-ASR 1.7B` / `Cohere 2.0`）。
- `e484194` — GitHub Releases 签名远程自动更新、NSIS `passive` 打包 `resources/asr_server/{server.py,models.json}` 及非 `D:` 盘便携路径回退。
- `a290c16` — 标题栏 `AppTitlebar.svelte` 隐藏到托盘按钮图标调整为 `Minimize2Icon` 并还原无关 `bun.lock` 脏改。
- **公开发布交叉审计加固提交** — 更新 `tauri.conf.json`（独立 `publisher` / `copyright` / `homepage` / 新 Minisign 公钥 `F7CF02A787026373`，移除上游 macOS `signingIdentity`）、`Cargo.toml` 与侧边栏/导航 GitHub 链接指向 `JoshuaChen2008/voice-ime`；热词提取回退模型改为通用 `deepseek-chat` 并清理单测私有地址；统一 4 处默认本地 ASR 模型为 `qwen3-asr-1.7b` / `Qwen3-ASR-1.7B-Q8_0.gguf`（并同步托盘短名显示）；重构 `installUpdateSafely` 为 `download()`（含签名校验）→ `stopManagedAsr()` → `install()`，修复 `UpdateDialog.svelte` 不在 `Finished` 阶段提前报完成，新增 `forceToast` 保证手动检查更新（`Ctrl+K`）在 `errors-only` 下可见反馈；刷新 `apps/whispering/AGENTS.md`。

### `D:\A1\voice-ime`（`main`）
- `fa39991` / `149d40c` / `a38cad0` / `2ce14c0` — v0.8：非阻塞 `/v1/warmup` 与 `/health`、纯 NumPy `wav-mem`、16kHz Float32 管线、`12.0x (+21.6 dB)` 轻声增益、多模型热切换与热词偏置、`asr_server/models.json` 与 `scripts/download-models.ps1`。
- `bc0b818` — v0.9 签名自动更新、`.github/workflows/release-windows.yml`、`scripts/generate-updater-key.ps1` 与 `docs/06-release-guide.md`。
- `44e9f6e` — 收口合并 `JoshuaChen2008/hotword-dict`（`docs/07-hotword-dictionary.md`）、新增根目录 `.gitattributes`（强制 `*.patch` / `*.sh` 为 LF）并同步 `AppTitlebar.svelte`。
- `4535d49` — 新增 `LICENSE`（AGPL-3.0）、`THIRD_PARTY_NOTICES.md`、`SECURITY.md`、`CHANGELOG.md`、`.github/workflows/ci.yml`、Issue/PR 模板与 `scripts/preflight-release.ps1`。
- **公开发布交叉审计加固提交** — 对齐 `asr_server/{server.py,start-asr.ps1,test_server.py}` 默认模型为 `Qwen3-ASR-1.7B-Q8_0.gguf`；加固 `whispering-l10n/apply-and-build.ps1`（去 BOM、`vswhere.exe` 自动探测 VS 2022/18 与 CMake、便携 `$TargetDir`/`$InstallDir` 回退、无签名密钥本地 `-BundleNsis` 自动关闭 `createUpdaterArtifacts`）；同步全部 35 个镜像文件与纯 LF `upstream.patch`；清理文档与 `prompts/deepseek-prompts.md` 中的私有内网地址与个人路径。

---

## 3. 已验证指标与测试结果

### 自动化测试与补丁校验（全部通过）
- **Python ASR（`D:\Whispering\asr-venv\Scripts\python.exe -m unittest asr_server/test_server.py -v`）**：**16/16 pass**（含默认模型 `Qwen3-ASR-1.7B-Q8_0.gguf` 断言、WAV 内存解码/重采样/80Hz HPF、16kHz 零重采样快路径、`-45 dBFS` 轻声对齐、非阻塞 `/health`、`/v1/warmup` 并发复用、多模型热切换、静默门限、300s 空闲卸载）。
- **Whispering JS/TS（`bun test`）**：**37/37 pass**（4 个测试文件，含 `updater.test.ts` 下载验签→停 ASR→安装时序与失败不误停单测、`dictionary.test.ts` 默认模型回退与 `selectAsrVocabulary`、`speaches.test.ts`、`openai-compatible.test.ts`）。
- **类型检查与前端构建（`bun run check` & `bun run build`）**：**0 errors**（15 条上游既有 warning），`vite build` 正常产出静态资源。
- **Rust（`cargo test`，`CARGO_TARGET_DIR=D:\A1\whispering-target`）**：**29/29 pass**（22 lib + 5 main + 2 doc-tests）。
- **补丁与镜像双向校验**：`whispering-l10n/` 35 个新增文件与 `D:\A1\whispering-src` 逐字节一致；`whispering-l10n/upstream.patch` 严格纯 LF（`0` CR 字节，`i/lf w/lf attr/text eol=lf`）；(a) `git -C D:\A1\whispering-src apply --reverse --check` 退出码 `0`（无需 `--ignore-whitespace`）；(b) 基于 `v7.11.0`（`a6b15c2`）临时分离 worktree 正向 `git apply --check` / `git apply` 退出码 `0` 且与 `feat/hotword-dictionary` 差异为 0。

### 本地 ASR 实测对比（RTX 4070 Laptop CUDA0）

| 指标 | `Qwen3-ASR-1.7B (Q8_0)`（默认推荐） | `Cohere Transcribe 2.0 (Q8_0)` |
|---|---:|---:|
| 磁盘体积 | **2.035 GiB** (`2,185,030,624` B) | 2.191 GiB (`2,352,361,856` B) |
| 显存增量（卸载/切换即归零） | **+2,073 – 2,181 MiB** | +2,223 – 2,243 MiB |
| GPU 冷加载（被按下预热隐藏） | **1.96 – 2.83 s** | 3.22 – 3.61 s |
| 11.1s 音频热推理（GPU / HTTP） | **308 – 351 ms** / 424 – 492 ms | 288 – 385 ms |
| 热词偏置（`vocabulary` / `context_prompt`） | **原生支持**（已直连 `/dictionary`） | 不支持（服务端安全忽略） |
| 实测中英混说专词还原 | 优（支持热词偏置准确还原中英术语） | 良（偶发专词同音漂移） |
| 纯静音/底噪片段 | **0 幻觉（`""`）** | 0 幻觉（`""`） |

### 云端后处理思考链建议
- 推荐保持 OpenAI 兼容接口发送精确 `{ model, messages }`（开启模型默认思考链），**不建议**全局注入 `reasoning_effort="none"`：实测对含 ASR 误听的句子会丢失上下文同音修复能力。

### 本机部署与签名密钥快照
- Minisign 签名密钥对 — 存放于 `%USERPROFILE%\.tauri\voice-ime-updater.key`（私钥绝不入库；使用 `@tauri-apps/cli 2.13.1` 生成并通过 `tauri signer sign` 实测，公钥 ID `F7CF02A787026373`；原 `2.9.6` 旧密钥已备份为 `*.2.9.6-broken.bak`）。
- 本地模型目录 — 共存 `Qwen3-ASR-1.7B-Q8_0.gguf` 与 `cohere-transcribe-2.0-Q8_0.gguf`（见 `asr_server/models.json` SHA-256 清单）。
- **安全检查**：仓库无任何 API Key、私钥或凭据。

---

## 4. 待办 / 公开发布前操作

1. **首次 GitHub Releases 签名发版（详见 [docs/06-release-guide.md](./06-release-guide.md)）**：
   - 确认首次公开推送策略（保留完整提交历史或压缩公开历史、以及推送 `git push -u origin main`，切勿 `--all`/`--mirror`）；
   - 在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 安全录入 `TAURI_SIGNING_PRIVATE_KEY`（来自 `%USERPROFILE%\.tauri\voice-ime-updater.key`）；
   - 运行 `.\scripts\preflight-release.ps1 -Tag v7.12.0` 通过后，先用 `workflow_dispatch`（`draft=true`）干跑验证，再打 tag `v7.12.0` 正式发版并附带 AGPLv3 对应源码归档。
2. **本机 `D:\Whispering\whispering.exe` 升级**：待 `v7.12.0` 发布后可直接用 NSIS 安装包更新，或按需运行 `whispering-l10n/apply-and-build.ps1` 本地部署（`D:\Whispering\whispering.exe.orig` 保持不动）。
3. **可选云端流式 ASR 接入**：后续按需评估阿里云百炼 `qwen3-asr-flash-realtime` / 火山引擎 `Seed-ASR 2.0` 等实时流式转写后端。
