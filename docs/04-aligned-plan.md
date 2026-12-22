# 意图对齐与阶段演进方案（Whispering v7.11.0 体验、定制与模型评估）

> **历史快照说明**：本文档第 1–4 节记录的是项目早期（v0.5 试用评估阶段）围绕纯本机自用所做的初始约束与调研；自 v0.9 起项目已转为独立维护的开源 AGPL-3.0 产品（`JoshuaChen2008/voice-ime`，支持签名自动更新与非 `D:` 盘便携安装），最新现状请以 [README.md](../README.md)、[05-handoff.md](./05-handoff.md) 与 [06-release-guide.md](./06-release-guide.md) 为准。

- **状态**：Active v0.9+ — 已完成 v0.7（[个人热词库](./07-hotword-dictionary.md) + 桌面端窗体/托盘/本地 ASR 托管重构）、v0.8（异步预热、16kHz Float32 6x 瘦身流式 WAV、`Qwen3-ASR-1.7B` / `Cohere 2.0` 多模型热切与 ASR 热词偏置）与 v0.9（[GitHub Releases 签名远程自动更新](./06-release-guide.md)与便携路径）并统一收口至 `main`。
- **定位**：本文档沉淀项目从初始评估到深度定制的演进决策与实测基准（早期调研与草案已归档清理）。
- **核心原则**：继续定制 **Whispering `v7.11.0`**，沿用内置 Transformations 与 OpenAI 兼容补全接口；不另造后处理代理。以第 5 节迭代记录为准，第 1–4 节留作初始评估基线。

---

## 1. 已对齐的核心意图与约束

| 维度 | 已确认结论 |
| :--- | :--- |
| **定位与受众** | 纯自用日常主力，优先快速、稳定用上；不考虑打包分发或开源给他人（`AGPL-3.0-or-later` 仅本机自用不受影响） |
| **选型原则** | 结果导向，不锁死 `Cohere Transcribe 2`；以本人真实语料上的准确率与速度为准 |
| **语言占比** | 中英混说、**中文为主**（夹杂代码、技术术语、英文产品名） |
| **GPU 并发负载** | 语音输入时显卡基本空闲（很少同时打游戏/剪辑/跑其他本地模型）；**优先准确率**，配合空闲卸载 |
| **云端隐私边界** | 可接受将转写文本发给 DeepSeek 云端 API 润色（API Key 仅存本地，支持按需直出原文） |
| **底座产品** | **Whispering `v7.11.0`**，与本机已安装版本一致（`D:\Whispering\whispering.exe`） |
| **后处理管线** | 直接使用 Whispering `v7.11.0` 内置 **Transformations**（`prompt_transform` + `find_replace`）接 DeepSeek；**暂不额外自建后处理代理/harness** |
| **交互硬底线** | 必须支持 **Hold-to-talk（按住说、松开停）**；剪贴板恢复、悬浮条细节等为加分项、非硬伤 |
| **触发快捷键** | 第一阶段先用标准组合键跑通（如 `Ctrl+Alt+Space` / `Alt+Space` / `F9`）；目标手感 `右 Alt / 右 Ctrl / 右 Alt + 右 Ctrl` 留待后续阶段按需处理 |
| **高频目标窗口** | IDE / AI 客户端 / 终端、日常聊天软件、浏览器 / 文档写作（**不含**管理员权限窗口、远程桌面、游戏内 → 暂无需处理 UIPI 提权） |
| **模型存放目录** | `D:\Whispering\Model\`（与 Whispering 同目录统一管理，不占 C 盘） |
| **首测候选模型** | 聚焦验证 **`Cohere Transcribe 2.0 (Q8_0)`** + **DeepSeek 本地网关**（`Qwen3-ASR-1.7B`、`SenseVoiceSmall` 暂不接入，后续按需再测） |

---

## 2. 本机现状与 Whispering v7.11.0 源码核实

### 2.1 本机安装与部署快照
- **客户端路径**：`D:\Whispering\whispering.exe`（已替换为汉化重编版，原版备份在 `D:\Whispering\whispering.exe.orig`；在 DevTools 执行 `localStorage.setItem('whispering-lang', 'en')` 刷新可切回英文）
- **注册表版本**：`Whispering 7.11.0`（Publisher: `Braden Wong`；Tauri identifier: `com.bradenwong.whispering`）
- **模型文件**：`D:\Whispering\Model\cohere-transcribe-2.0-Q8_0.gguf`（`2,352,361,856` 字节，SHA-256 `5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca` 校验通过）
- **本地 ASR 服务**：`D:\Whispering\asr_server\`（源码同步在仓库 `asr_server/`），使用 `D:\Whispering\asr-venv`（Python 3.12 + `transcribe-cpp 0.6.0` CUDA 12 wheel，无需 PyTorch 与 `nvcc`），监听 `http://127.0.0.1:8178`，支持 5 分钟空闲自动卸载；双击 `D:\Whispering\start-cohere-asr.bat` 可随时启动。
- **DeepSeek 后处理接口**：使用 OpenAI 兼容地址（如官方 `https://api.deepseek.com/v1` + `deepseek-chat`，或任意兼容网关；API Key 仅保存在 Whispering 客户端本地，不提交到 Git）。
- **汉化源码与脚本**：浅克隆 `EpicenterHQ/epicenter` `v7.11.0` 于 `D:\A1\whispering-src`（Rust 构建缓存 `D:\A1\whispering-target`）；翻译词典与一键重编脚本留档在仓库 `whispering-l10n/`。

### 2.2 直接满足的能力（`v7.11.0` 源码已核实）
- **原生 Hold-to-talk**：`commands.ts` 内置 `pushToTalk`（监听 `['Pressed', 'Released']`），同时提供 `toggleManualRecording`、`cancelManualRecording`、`openTransformationPicker` 等。
- **内置 AI 后处理管线（Transformations）**：
  - `prompt_transform`：支持 `Custom`（OpenAI 兼容）Provider，底层 `openai-compatible.ts` 直接调用 `client.chat.completions.create({ model, messages: [system, user] })`，**不注入 `reasoning_effort`**，可直接对接 DeepSeek（`baseUrl: https://api.deepseek.com/v1`，`model: deepseek-chat`）。
  - `find_replace`：支持纯文本与正则替换（`useRegex`），可直接做本地确定性热词/口癖替换，并可与 `prompt_transform` 串联。
  - **无 `v8.0` 中文跳过 Bug**：不会像 `main` 分支 `v8.0` 的 `cleanup.rs` 那样因按空格分词 `< 4` 而跳过纯中文句子。
- **自托管转写接口（`Speaches`）**：
  - `speaches.ts` 以 `multipart/form-data`（`file`、`model`、可选 `language` / `prompt` / `temperature`）向 **`${baseUrl}/v1/audio/transcriptions`** 发请求，解析 `{ "text": "..." }`。
  - 配置注意：`baseUrl` 填写 `http://127.0.0.1:<port>`（**不要**带尾部 `/v1`，代码会自动拼接 `/v1/audio/transcriptions`）。

### 2.3 必须提前知晓的客观限制
1. **Windows 内置本地模型仅剩 `Parakeet`（无法直接选入 3 个中文候选模型）**
   - `v7.11.0` 在 Windows 下因 MSVC CRT 冲突禁用了 `whispercpp` 与 `moonshine`，`Cargo.toml` 仅启用 `transcribe-rs = 0.2.1` 的 `parakeet`（主攻英文/欧洲语种，不适合作为中文主力）。
   - **因此**：不能把 `Cohere 2.0` / `Qwen3-ASR-1.7B` / `SenseVoiceSmall` 的模型文件直接丢进 Whispering 的本地模型选择器。
   - **不二开的唯一桥接方式**：利用 Whispering 内置的 **`Speaches`** 选项，在本地起一个**仅负责 ASR 推理的极简 OpenAI 兼容服务**（暴露 `POST /v1/audio/transcriptions`，从 `D:\Whispering\Model\` 加载权重并负责空闲卸载）。后处理仍完全留在 Whispering 内置 `Transformations` 中，不额外写后处理代理。
2. **`右 Alt / 右 Ctrl` 无法直接注册**
   - `v7.11.0` 使用 `tauri-plugin-global-shortcut`（Electron accelerator 格式，底层为 Win32 `RegisterHotKey`），要求至少包含一个非修饰主键且不区分左右 Alt/Ctrl。第一阶段先用标准组合键体验；后续若确定离不开 `右 Alt / 右 Ctrl`，再评估外置轻量键盘钩子（Python / AHK）或二开。
3. **版本演进备注（`v7.11.0` vs `v8.0`）**
   - `v7.11.0` 发布于 2025-12-27；上游 `main` 已在开发 `v8.0`（尚未发正式 Release，改用 `transcribe-cpp` 与纯文件化配置，但目前无原生 Hold-to-talk、内置仅 3 个模型，且 `cleanup.rs` 的 `is_space` 按空白分词会跳过纯中文）。
   - 等当前阶段体验完 `v7.11.0` 并收齐真实痛点后，再决定是否升级 `v8` 或做定向二开。
4. **备选记录修正（`cjpais/Handy`）**
   - 核实 `Handy v0.10.3`（2026-12-07）已迁移至 `transcribe-cpp`（GGUF），内置 `cohere-transcribe-2.0` / `2.0-nano`、`Qwen3-ASR-0.6B/1.7B`、`SenseVoiceSmall`、`Fun-ASR-Nano-2512`，且已修复 DeepSeek `#1342`（自动发 `thinking: { "type": "disabled" }`）。此处仅作备选方案留档修正早期文档，当前路线仍以 **Whispering `v7.11.0`** 为准。

---

## 3. 范围边界（Scope & Non-Goals）

### 本阶段要做的事
1. 跑通 `D:\Whispering\whispering.exe` 的基本听写 + DeepSeek `Transformations` 闭环（标准组合键 `Push to talk`）。
2. 在 `D:\Whispering\Model\` 下统一管理 3 款候选模型，并通过极简本地 OpenAI 兼容 ASR 服务接入 Whispering 的 `Speaches`（如确认直接测中文模型）。
3. 用同一套真实语音样本横向对比 3 款模型的**中英混说准确率、专词/代码词表现、推理延迟与显存峰值**。
4. 在 3 类高频场景下日常体验 Whispering 与 `Transformations` Prompt，记录真实摩擦点，再决定下一阶段动作。

### 明确暂不做（Non-Goals）
- **不 Fork / 不编译 Whispering 源码**（不安装 Vulkan SDK 与 `vcpkg`）。
- **不自建运行时后处理代理 / harness**（先用 Whispering 内置 `Transformations` 的 `prompt_transform` + `find_replace`）。
- **不编写 `右 Alt / 右 Ctrl` 低级键盘钩子**（先用标准组合键）。
- **不处理管理员窗口 UIPI 提权**、不做安装打包、不做云端同步、不做会议纪要/说话人分离。

---

## 4. 分步执行计划（待确认后启动）

### 架构示意（不二开 Whispering）
```text
标准组合键（Push to talk） → Whispering v7.11.0（录音/历史/上屏）
   │
   ├─[POST http://127.0.0.1:<port>/v1/audio/transcriptions]
   │    └─ 极简本地 ASR 服务（仅转写 + 空闲卸载，权重位于 D:\Whispering\Model\）
   │
   └─[内置 Transformations: prompt_transform + find_replace]
        └─ DeepSeek API (https://api.deepseek.com/v1, deepseek-chat) → 自动粘贴
```

### Phase 1：底座冒烟体验
- 创建 `D:\Whispering\Model\`。
- 首次启动 `D:\Whispering\whispering.exe`，完成基础项：
  - **麦克风**：显式指定主力物理麦克风（或 NVIDIA Broadcast），避免本机 10+ 虚拟设备串扰。
  - **快捷键**：为 `Push to talk` 绑定一个顺手的标准组合键（如 `Ctrl+Alt+Space`、`Alt+Space` 或 `F9`）。
  - **Transformations（DeepSeek）**：新建一条 Transformation，添加 `prompt_transform`（Provider 选 `Custom`，`baseUrl` 填 `https://api.deepseek.com/v1`，`model` 填 `deepseek-chat`，API Key 仅在应用内本地填写，不写入仓库），按需串联 `find_replace` 规则。
  - **提示词起步**：准备 2–3 套可直接粘贴到 `systemPromptTemplate` 的初版 Prompt（默认聊天、编程/AI 对话、书面文档），先通过 Whispering 自带的 Transformation 选择器手动切换体验。

### Phase 2：最小本地 ASR 服务与 3 款模型对比
- 在 `D:\Whispering\Model\` 存放并对比以下 3 款候选模型（具体推理后端在启动 Phase 2 时按最省事原则敲定，如 `transcribe-cpp` / `sherpa-onnx` / `transformers`，统一通过 `uv` + Python 3.12 封装 `/v1/audio/transcriptions` 并支持空闲自动卸载显存）：
  1. `Cohere Transcribe 2.0`（`Q8_0`，约 2.35 GB，日常兼顾精度与显存余量）
  2. `Qwen3-ASR-1.7B`
  3. `SenseVoiceSmall`
- 用同一组 **5–10 条真实录音**覆盖以下维度并填表对比：
  - 纯中文日常口语（带“嗯/啊/就是说”等口癖）
  - 中英混说技术需求（夹杂库名、文件名、英文缩写，如 `Whispering`、`FastConformer`、`pyproject.toml`、`git rebase`）
  - 中途改口/自我纠正（如“周四发……不对，改到周五下午三点”）
  - 较长口述（20–30 秒，观察标点、断句与延迟）

| 模型 | 磁盘占用 | 峰值显存增量 | 平均延迟（短句 / 长句） | 纯中文表现 | 中英混说 / 代码词 | 备注 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `Cohere Transcribe 2.0 (Q8_0)` | `2.19 GiB` | **~1.94 GiB**（加载后余 ~2.6 GiB） | 冷启动 `5.1s` / 热推理 **`275–332 ms`** | 优（待真人录音继续检验） | 优（实测 `Whispering`、`DeepSeek`、`Python` 大小写全对） | `transcribe-cpp 0.6.0` CUDA0，已验证 5 分钟空闲自动卸载释放显存 |
| `Qwen3-ASR-1.7B` | 暂未接入 | — | — | — | — | 后续按需直接放入 `D:\Whispering\Model\` |
| `SenseVoiceSmall` | 暂未接入 | — | — | — | — | 后续按需直接放入 `D:\Whispering\Model\` |

### Phase 3：日常试用与痛点记录（决定是否二开）
在三类高频场景（IDE/AI/终端、聊天软件、浏览器/文档）实际使用数日，重点记录以下观察项，作为下一阶段决策依据：
- **模型选型**：3 款中哪一款最贴合你的声音与中英混说习惯？是否需要补测 `Cohere 2.0 BF16`（约 4.34 GB，注意本机空闲显存约 5 GB）或 `Fun-ASR`？
- **Prompt 效果**：DeepSeek 的去口癖、中英术语保真与延迟（是否偶发慢/过度改写）是否满意？
- **壳的真实痛点**：哪些问题真的影响日常使用？（例如：标准组合键不顺手想换 `右 Alt / 右 Ctrl`、希望自动恢复剪贴板、希望按前台窗口自动切 Prompt、希望短句自动跳过 LLM、希望超时更快降级原文、或是否考虑切到 `v8.0` / 备选方案。）

---

## 5. 已完成的客户端配置摘要与日常使用

- **转写设置**：`Speaches`，`Base URL = http://127.0.0.1:8178`（不带 `/v1`），默认`模型 ID = qwen3-asr-1.7b`（可一键切换 `cohere-transcribe-2.0`），`识别/输出语言 = 自动`，关闭音频压缩。
- **API 密钥（自定义）**：OpenAI 兼容 `Base URL`（如 `https://api.deepseek.com/v1` 或自配网关）与 API 密钥仅在客户端本地填入（不写入仓库）。
- **文本后处理（Transformations）**：3 套参考模板备份在 `prompts/deepseek-prompts.md`，默认启用 **`DeepSeek 中英润色（默认/聊天）`**（`ds-default-chat.md`），模型如 `deepseek-chat`。
- **输出开关（通用设置）**：已关闭「在光标处粘贴转写文本」（保留复制到剪贴板作兜底），已开启「在光标处粘贴后处理文本」，避免润色前把原文和润色文粘贴两遍。
- **全局快捷键（默认）**：`Alt + Shift + D` 按住说话（松开停止）；`Ctrl + Shift + ;` 开始/停止；`Ctrl + Shift + '` 取消；`Ctrl + Shift + X` 切换后处理流程。
- **v0.4 迭代记录（反馈性与语言一致性）**：
  - **悬浮状态条（可点击胶囊）**：在 Whispering `v7.11.0` 中内置预创建透明无边框 `overlay` 窗口（`276×52` 逻辑像素，Win32 主线程直接管理 `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` 与 `WS_EX_TRANSPARENT | WS_EX_LAYERED`，去掉 `WS_EX_APPWINDOW`，绕开 `tao` `set_ignore_cursor_events` 覆盖标志位/隐藏窗口的行为），支持多屏底部居中、点击「停止」后 `write_text` 前自动恢复外部前景窗口焦点；`cpal` 回调无锁 `AtomicU32` 约 30 FPS 推送 RMS 驱动 11 根对称波形条、计时器与低音量提示（`声音很小`）；覆盖 `preparing` / `recording` / `transcribing`（>1.2s 自动切 `加载模型中`）/ `transforming` / `done` / `empty` / `error` 全链路状态；顺手在 `actions.ts` 中修复快按快松丢弃 `stop`（`pendingStopAfterStart`）与 OS 按键重复触发 `start`，并跳过空转写的 DeepSeek 调用。
  - **语言一致性治理**：定位此前偶发翻成韩语（`오케이, 저 소리 쉬어.`）来自 `Cohere 2.0` 在 `language=auto`（`<|unklang|>` 开放 14 语种）下处理偏轻/短促中英混说音频（DGM20 当前 RMS 约 `-38 ~ -41 dBFS`，信噪比约 `10–15 dB`）。已在 `asr_server/server.py` 默认锁定 `ASR_DEFAULT_LANGUAGE=zh`、新增非中英脚本（韩/日/俄/阿/希/重音拉丁等）自动回退 `zh` 重跑护栏（`ASR_LANGUAGE_GUARD=1`）、默认开启保守低切+低音量增益（`ASR_AUDIO_PREPROCESS=gentle`，`highpass=f=80`，仅在 `0.004 < p95 < 0.08` 时抬升，静音与健康音量保持 `+0.0 dB`）并记录 `rms/peak/gain` 日志；3 套 DeepSeek 提示词已补充禁止输出/保留韩日等非中英字符的约束。
  - **v0.5 迭代记录（快捷键专项 + 通知降噪）**：
    - **通知分级降噪**：在 `settings.ts` 新增 `notifications.os.level` 与 `notifications.toast.level`（均默认 `'errors-only'`，可选 `'all'` / `'off'`）；`notify.ts` 始终全量写入应用内 `NotificationLog` 历史，按开关分别过滤 Windows 系统通知与页面 Toast；在「设置 → 提示音与通知」（`settings/sound/+page.svelte`）提供可视化开关与汉化。
    - **全局快捷键 5 项修复**：移除 `global-shortcut-manager.ts` 对注册失败的静默吞错；录制器取消 300ms 截断，改为实时预览最大按键集合并在松手后提交，且按引用计数（`pauseCount`）自动暂停/恢复双后端快捷键；支持中文输入法 `Process`/`Dead` 与 `Shift` 标点物理键回退；注册采用“查重 → 先挂新键 → 成功后解绑旧键 / 失败回滚”；修复手动输入别名（`ctrl`/`ralt`/`rctrl` 等）与重置默认后立即重新注册；桌面端侧边栏「快捷键」默认直达全局快捷键页。
    - **Windows 低级键盘钩子（`WH_KEYBOARD_LL`）**：新增 `src-tauri/src/hotkey_hook.rs`（同步于 `whispering-l10n/files/src-tauri/src/hotkey_hook.rs`），支持 `RightAlt`、`RightControl`、`RightAlt+RightControl`、`RightAlt+Space` 等左右修饰键及单独修饰键，并在 `按住说话` / `开始/停止录音` 弹窗提供一键预设（`右 Alt`、`右 Ctrl`、`右 Alt + 右 Ctrl`、`Alt + Shift + D`）；已实现按下态 `VK_NONAME` 抑制菜单栏、激活精确匹配防 `Shift+RightAlt` 误触、`GetAsyncKeyState` 跨锁屏/UAC 卡键校正与无 `.unwrap()` 安全退出（6 项 Rust 单测通过）。
  - **v0.6 迭代记录（D 盘数据收口、音频清理与代理/HTTP 容错）**：
    - **数据目录迁移与音频自动清理**：Windows 桌面端数据根目录统一迁至 `D:\Whispering\data\{recordings,transformations,transformation-runs,dictionary}\`；新增 `database.deleteAudioAfterTranscription` 独立开关（默认关闭），开启后转写 `DONE` 自动删除音频、仅保留 `.md` 文本记录（`FAILED` 保留音频供重试），并修复取消录音时的 `WavWriter` 文件句柄释放问题。
    - **Windows 代理回环直连与空体 HTTP 容错**：针对 `hyper-util` 忽略 WinINET `ProxyOverride` 中 `127.*` 导致本地 `127.0.0.1:8178` 等回环请求被系统 HTTP 代理劫持并在 ASR 未启动时返回 0 字节 `502` 触发 WebView2 `ReadableStreamDefaultController` JSON 异常的问题，新增 `src-tauri/src/windows_proxy.rs`（在 `main.rs` 启动 Tokio 前将 `127.*` 等转换为 CIDR 写入 `NO_PROXY`），并将 `http/{types,desktop,web}.ts` 统一改为先 `response.text()` 再安全解析 JSON，配合 `transcription.ts` 异常兜底确保失败录音必落 `FAILED`。
  - **v0.7 迭代记录（个人热词库与桌面端工程化重构）**：
    - **个人热词库与历史提取**：`/dictionary` 管理手工与自动词条。启用词不超过 80 条时全部进入系统提示，超过时固定核心 40 条，另按原文最多召回 25 条。使用 `{{hotwords}}` 可指定位置，旧模板无需迁移；后处理成功后异步统计命中，不修改 ASR 原文。历史提取默认在空闲 30 秒且积累 20 条新转写后，将原文、最新润色文本、已有词和屏蔽词发往自定义补全网关（置信度 ≥ 0.80 自动启用，0.55 至阈值以下默认停用，更低丢弃；手动修改受保护；设置中可独立关闭提取或注入）。详见 [07-hotword-dictionary.md](./07-hotword-dictionary.md)。
    - **桌面端重构与托管本地 ASR**：新增无边框 Win11 标题栏（`AppTitlebar.svelte`、`window_chrome.rs`、`window_state.rs`）、系统托盘关闭隐藏与左键唤起修复、`asr_manager.rs`（无黑窗 + Windows Job Object 托管 `8178` 本地 ASR 与外部实例收编）、`Ctrl+K` 命令面板及去 Emoji 极简视觉统一。
  - **v0.8 迭代记录（低延迟管线、多模型本地 ASR 与热词偏置）**：
    - **隐藏冷加载与 6x 音频瘦身**：按下录音键 / VAD 启动即非阻塞 `POST {baseUrl}/v1/warmup`（保留 `IDLE_UNLOAD_SECONDS=300` 零闲置显存）；`wav_writer.rs` 升级为工作线程多相 Kaiser-sinc 重采样输出 `16kHz 单声道 32-bit IEEE Float WAV`（64 KB/s，比 48kHz 立体声缩小 6 倍，同时保留轻声动态范围）；服务端采用纯 NumPy `wav-mem` 内存解码与 `12.0x (+21.6 dB)` 轻声增益上限；DeepSeek 保留完整思考链确保上下文同音纠错精度。
    - **多模型热切换与 ASR 热词注入**：`asr_server/server.py` 支持 `Qwen3-ASR-1.7B (Q8_0)`（中英混说推荐）与 `Cohere Transcribe 2.0 (Q8_0)` 共存、自动卸载旧模型热切换、静默防 `'嗯。'` 幻觉门限及 `vocabulary`/`context_prompt` 偏置；客户端 `selectAsrVocabulary(store, 80)` 直传热词并在设置页与标题栏提供 1-Click 模型切换；新增 `asr_server/models.json` 与 `scripts/download-models.ps1`。
  - **v0.9 迭代记录（GitHub Releases 签名远程自动更新与便携路径）**：
    - **签名自动更新与便携部署**：`tauri.conf.json` 指向 `JoshuaChen2008/voice-ime/releases/latest/download/latest.json`（独立 Minisign 公钥 `F7CF02A787026373`、NSIS `passive` 安装模式、打包 `resources/asr_server/{server.py,models.json}`）；下载并完成签名校验后再自动停止托管本地 ASR 释放文件锁并安装；`windows-data-dir.ts` 与 `asr_manager.rs` 在保留 `D:\Whispering` 布局的同时支持非 `D:` 盘机器回退至 `%LOCALAPPDATA%\com.bradenwong.whispering`。详见 [06-release-guide.md](./06-release-guide.md)。
