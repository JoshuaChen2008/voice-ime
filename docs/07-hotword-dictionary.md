# v0.7+：Whispering 个人热词库

> **状态说明（v0.9 合并后）**：起源于 `JoshuaChen2008/hotword-dict`（镜像）与 `feat/hotword-dictionary`（Whispering `v7.11.0` 定制版），现已与 v0.7 桌面端重构、v0.8 多模型 ASR 与 v0.9 远程自动更新合流至 `main` 并部署上线。
> - **v0.8 增强**：除下文所述的 Transformations `prompt_transform` 两级提示词召回外，新增 `selectAsrVocabulary(store, 80)`（`src/lib/services/isomorphic/dictionary/recall.ts`），在开启自动注入时将最多 80 条已启用主词通过 Speaches `vocabulary` 表单字段直传本地 **`Qwen3-ASR-1.7B`** 做声学/解码热词偏置（`Cohere Transcribe 2.0` 服务端安全忽略）；仍不改录音原文或既有模板文件。
> - **v0.9 路径兼容**：Windows 桌面端默认存储于 `D:\Whispering\data\dictionary\`，若本机无 `D:\Whispering` 则自动回退至 `%LOCALAPPDATA%\com.bradenwong.whispering\data\dictionary\`。
> - **仅编译脚本**：`whispering-l10n/apply-and-build.ps1` 现已支持 `-SkipInstall` 开关（仅编译不停止/覆盖日用程序）。

## 使用与隐私

在「文本后处理」和「设置」之间打开 **热词库**（`/dictionary`）。例如把 `Whispering` 设为热词，易误听写法填 `威斯普林、Whispring`，分类选「产品」，说明填「语音听写客户端」。添加后默认启用。可用英文逗号、中文逗号或顿号分隔别名。系统会忽略首尾空白、空项、大小写重复和与主词相同的别名。需要优先保留的词可以置顶。

快速添加遇到同名词（忽略首尾空白和大小写）会提示「该热词已存在」，原有别名、说明、分类和开关保持不变。请用词条旁的编辑按钮修改。只改大小写后，最近一次提取摘要仍能定位和操作该词条。

- **从历史记录提取**：按时间从早到晚扫描未处理的非空 `DONE` 记录，一轮最多 100 条。**扫描最近 50 条**：复查最新记录，不推进、也不重置增量游标。最近一次结果显示扫描数量和新增、更新的词；点词可筛选，旁边可直接停用或删除并屏蔽。
- **自动添加**：徽标显示来源和模型置信度。默认 ≥ 0.80 直接启用，0.55 至启用阈值以下只保存为停用词，低于 0.55 的丢弃。查看「已禁用」可手动启用。修改、改名、切换开关或置顶都会锁定词条，后续提取只可补充未屏蔽的新别名及最近出现时间。
- **词条说明**由模型按需提供。客户端去掉首尾空白后最多保留 60 个字符。仅新建的自动词和说明为空且未经编辑的自动词可以接收模型说明。手动词、已编辑词和已有说明均受保护。
- **删除和屏蔽**时，手动词直接移除，自动词还会把去首尾空白、转小写的主词加入屏蔽列表。进入「热词库 → 设置」可解除屏蔽，再扫描最近记录。手动重新添加该词或把其他词改成该名称也会解除对应屏蔽，此后提取可继续补充别名。
- **整理热词库**：模型建议合并大小写或空格变体和冗余别名，客户端再逐项检查。不会把手动词或已编辑词作为被合并项；未锁定的手动主词保留自身设置，接收自动变体的别名和命中数。对创建超过 60 天、命中为零、未置顶也未编辑的自动词，仅标记「长期未命中」，不自动删除。

**首次启动也可能发送历史文本。** 默认开启自动提取和注入，两个开关彼此独立。手动提取不受自动提取开关限制。提取发送原文、最近一次成功润色的输出、已有主词和屏蔽词，不发音频；整理发送词条、别名、来源、编辑标志和屏蔽词。自定义网关可能转发给云端。普通后处理会把选中的热词、别名及说明发给该步骤的模型提供商，不限于自定义网关。关闭自动注入后，`{{hotwords}}` 也替换为空，同时不再向本地 ASR 传 `vocabulary`。

提取和整理复用 `services.completions.custom.complete`。模型依次取热词库覆盖值、当前流程的自定义模型、`deepseek-chat`。基础地址依次取热词库覆盖值、全局 `completion.custom.baseUrl`（如 `https://api.deepseek.com/v1` 或用户自配 OpenAI 兼容网关），均先去空白。**覆盖地址仍使用同一自定义 API 密钥**，仅填可信地址；密钥不写入词典、运行摘要或仓库。输入文本和词典文件本身是明文。

## 两级召回与提示词

`src/lib/services/isomorphic/dictionary/{matching,pinyin,recall,prompt}.ts` 按每个提示步骤的当前输入生成候选。一次流程复用同一词库快照，只有启用词进入候选。

1. **≤ 80 条**时全部放入系统提示。按置顶优先、手动优先、命中降序、主词升序排列。固定词库状态下，输入不同不改变前缀。
2. **> 80 条**时系统最多 40 条，依次优先置顶、命中、手动、主词顺序。剩余词按本句匹配程度取最多 25 条。主词和别名均参与直接匹配、拼音匹配及英文词元匹配。英文模糊匹配要求词元至少 4 个字符，编辑距离最多 2。中文音译英文名另比较辅音骨架，例如 `威斯普林` 和 `Whispering`。
   - 直接匹配和输出命中统计都忽略大小写。词首或词尾若为 ASCII 字母或数字，该侧不能紧邻其他 ASCII 字母或数字。`用uv安装`、`开PR` 和 `调UI` 可以匹配，`main` 中的 `ai`、`build` 中的 `ui` 不计。
   - 双字词要求两个相邻音节。允许一个近音替换，差异音节的模糊拼音首字母须相同，拼写编辑距离最多 2。`用花` 能召回 `优化`，`转移` 能召回 `整理`，`看花` 和 `有的话` 不会召回 `优化`。三个及以上音节允许一次插入、删除或替换。
3. 拼音表用 ICU 的拼音排序及 Han-Latin 读音核对，含 413 个分组，运行时用 `Intl.Collator` 二分查找并缓存单字。模糊声韵涵盖平翘舌、鼻边音、前后鼻音等。单字排序无法按上下文消歧多音字，罕见字的 ICU 读音也可能因系统而异；专名建议补充明确别名。召回不是强制替换。
4. **ASR 热词偏置（v0.8+）**：`selectAsrVocabulary(store, 80)` 按同等优先级筛选最多 80 条已启用主词（大小写去重、尊重 `autoInject`），经 `speaches.ts` 以 `vocabulary` JSON 表单字段提交给本地 ASR 服务（`Qwen3-ASR-1.7B` 原生支持，`Cohere Transcribe 2.0` 静默忽略）。

模板可直接保留 `{{input}}`。没有 `{{hotwords}}` 时，客户端将个人词表和「只按语境纠错、仅输出正文」指令附加到系统提示；在系统或用户模板写 `{{hotwords}}` 可指定固定列表位置。存在动态候选时，用户提示变为：

```text
[本句相关候选热词]
- Whispering（易误听：威斯普林、Whispring；说明：语音听写客户端）

[待整理原文]
请打开威斯普林。
```

词库加载失败会记录警告并继续普通后处理。`query/isomorphic/transformer.ts` 在整条流程成功保存后异步统计实际注入且主词出现在最终输出的条目。一个流程同一条最多记一次；只出现别名不计，不等待写盘再粘贴。

## 存储、游标与空闲调度

- `services/isomorphic/dictionary/{schema,storage,index}.ts` 通过 `PATHS.DB.DICTIONARY()` 获取 Windows 的 `D:\Whispering\data\dictionary\`（若无 `D:\Whispering` 则回退至 `%LOCALAPPDATA%\com.bradenwong.whispering\data\dictionary\`）。桌面端用 Tauri `join` 拼接本机路径，临时文件与目标文件在同一目录。`hotwords.json` 保存词条、设置和屏蔽列表，`extractor-state.json` 保存时间游标、最近 500 个已处理 ID、运行时间、新增数量和最近摘要。Web 使用 `whispering.dictionary.` 前缀的 `localStorage` 键。文件缺失返回默认值；损坏时先留带时间戳的 `.corrupt` 副本再恢复默认值。
- 本地读改写共用进程内异步队列。创建目录后写同目录 `.tmp`，再 `rename` 替换。两个文件分别原子写入，不是跨文件事务。网络等待不占锁；模型返回后重新读取词库再合并，防止覆盖期间的用户操作。备份或手动恢复两份文件时请先退出应用。
- `extractor.ts` 按 `recordingId` 选最新 `completed` 的润色结果，缺失则 `polished` 留空。按时间戳 ≥ 游标且 ID 未处理筛选，每批最多 25 条；允许 Markdown 围栏，跳过无效候选。网关失败、整批无效或词典写入失败都不提交该批游标。先前成功批次保留，下次从失败批重试；若时间戳早于游标的旧录音后来才成功，可用最近扫描补提。
- `AppLayout.svelte`、`query/isomorphic/{actions,dictionary}.ts` 监听录音和处理管线。手动录音与 VAD 均空闲、没有未完成管线至少 30 秒后检查一次；新录音或更改设置会重新计时。默认有 20 条符合条件的新记录才读取润色历史并提取。提取和整理互斥。录音恢复时不再开始下一批。后台失败不弹通知。调用模型失败时，运行摘要只保存通用错误提示，本地控制台会记录原始异常。分享调试日志前请检查并隐去网关返回的敏感信息。
- UI 源文案使用英文，`src/lib/i18n/zh-cn.ts` 做运行时中文替换。用户输入的主词、别名和说明保留原文。要切回英文，在对应客户端 DevTools 中执行 `localStorage.setItem('whispering-lang', 'en')` 后刷新。

## 验证与重建

在 Windows 下推荐优先使用 `whispering-l10n/apply-and-build.ps1 -SkipInstall` 做仅编译验证（自动暂存 `src-tauri/resources/asr_server/{server.py,models.json}`，不停止或替换运行中的 `D:\Whispering\whispering.exe`）。如需手动在 `cmd.exe` 下分步验证（先确保 `src-tauri\resources\asr_server\{server.py,models.json}` 已暂存）：

```bat
cd /d D:\A1\whispering-src\apps\whispering
bun test
bun run check
bun run build
call "C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat"
set "PATH=C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin;%PATH%"
set "CARGO_TARGET_DIR=D:\A1\whispering-target"
set "NODE_ENV=production"
call bun x tauri build --no-bundle
dir D:\A1\whispering-target\release\whispering.exe
```

`bun test` 只使用临时目录、内存适配器与合成数据。镜像以 `v7.11.0`（`a6b15c2`）为基准：新文件在 `whispering-l10n/files/`，翻译词典单独在 `whispering-l10n/zh-cn.ts`，其余差异（含共享 UI 类型修复）在 `whispering-l10n/upstream.patch`，不包含 `bun.lock`。补丁受根目录 `.gitattributes`（`*.patch text eol=lf`）保护，始终保持 LF；在 `voice-ime` 工作区用 PowerShell 校验：

```powershell
$patch = (Resolve-Path .\whispering-l10n\upstream.patch).Path
git -C D:\A1\whispering-src apply --quiet --reverse --check $patch
$LASTEXITCODE  # 0
```

历史验证记录：v0.7 阶段通过隔离端口 Web 预览、合成 IndexedDB 记录与本地模拟网关验证了中英文切换、增改、停用、置顶、历史提取、最近扫描、整理、屏蔽与解除屏蔽（覆盖首页「手动录音」、中英文徽标间距、重复添加字段保护、仅改大小写后摘要筛选与停用）；v0.8/v0.9 阶段进一步通过了桌面端与本地 `Qwen3-ASR-1.7B` 热词偏置实测。
