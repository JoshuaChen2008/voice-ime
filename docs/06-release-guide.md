# voice-ime GitHub Releases 独立上线与自动更新指南

本文档是 `JoshuaChen2008/voice-ime` 作为**独立维护开源产品**从首次上线到日常发版的完整操作手册，覆盖 GitHub 独立仓库创建、Minisign 签名密钥安全上传、预检自查、Draft 预演、首个签名版 `v0.1.0` 发布、本机过渡以及旧 Fork 处置与 AGPLv3 对应源码保障。

- **独立发布仓库**：`https://github.com/JoshuaChen2008/voice-ime`
- **更新清单地址**：`https://github.com/JoshuaChen2008/voice-ime/releases/latest/download/latest.json`
- **安装包格式**：Windows x64 NSIS（`currentUser` + `passive` 静默原地升级，无需管理员权限）
- **应用标识符**：保持 `com.bradenwong.whispering`，确保已有 WebView2 `localStorage`（API Key、快捷键、设置等）零迁移保留；安装包 `publisher` / `homepage` / `copyright` 均归属独立衍生项目 `JoshuaChen2008/voice-ime`
- **签名工具要求**：`@tauri-apps/cli >= 2.10.1`（避开 `2.9.3–2.10.0` 无密码密钥损坏缺陷 `tauri-apps/tauri#14829`；当前公钥 Key ID `F7CF02A787026373`）
- **开源协议与对应源码**：GNU AGPLv3（[`LICENSE`](../LICENSE) · [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)），每次发布均自动随 Release 上传完整的 `voice-ime-<tag>-source.tar.gz` 对应源码归档

---

## 一、独立仓库首次上线完整清单（Launch Checklist，仅需一次）

> **安全红线**：Minisign 私钥文件（`%USERPROFILE%\.tauri\voice-ime-updater.key`）以及任何 API Key **绝对禁止**提交到 Git，也**不要**在终端、截图或日志中明文打印。推送时**仅推送 `main` 分支和版本 Tag**，绝不使用 `git push --all` 或 `--mirror`（避免误推本地工作区/检查点引用）。

### Step 1：确认 Minisign 签名密钥对位于仓库外部（`@tauri-apps/cli >= 2.10.1`）

```powershell
.\scripts\generate-updater-key.ps1
```

- 脚本强制调用 `@tauri-apps/cli@^2.10.1` 并校验证明版本 `>= 2.10.1`；若 `%USERPROFILE%\.tauri\voice-ime-updater.key` 已存在，会安全跳过覆盖并仅输出 `.key.pub` 公钥内容（不读取、不打印私钥）。
- 确认公钥 Key ID（当前 `F7CF02A787026373`）与 `whispering-l10n/upstream.patch` 中 `tauri.conf.json` 的 `plugins.updater.pubkey` 完全一致。

### Step 2：运行本地发版预检

在创建仓库与推送前，先在本地确认干净工作区、LF 补丁、公钥与品牌元数据匹配、脚本/manifest/Python 语法与密钥卫生全部通过：

```powershell
.\scripts\preflight-release.ps1 -Tag v0.1.0
```

> 提交前临时预演可加 `-AllowDirty`；正式发版前务必以干净工作区（不带 `-AllowDirty`）跑出全绿。

### Step 3：创建独立 GitHub 仓库 `JoshuaChen2008/voice-ime` 并推送 `main`

确认 `gh` CLI 已登录账号 `JoshuaChen2008`，然后从 `D:\A1\voice-ime` 创建独立公开仓库并绑定 `origin` 推送 `main`：

```powershell
gh auth status
if ($LASTEXITCODE -ne 0) { throw "Run 'gh auth login' first" }

gh repo create JoshuaChen2008/voice-ime --public --source "D:\A1\voice-ime" --remote origin --push --description "Windows 11 AI voice IME built on customized Whispering v7.11.0 + local Qwen3-ASR 1.7B / Cohere 2.0 + DeepSeek"
if ($LASTEXITCODE -ne 0) { throw "gh repo create failed" }
```

- 如果你已在 GitHub 网页手动创建了空仓库 `JoshuaChen2008/voice-ime`，改为绑定远程并**仅推送 `main`**：
  ```powershell
  git -C D:\A1\voice-ime remote add origin https://github.com/JoshuaChen2008/voice-ime.git
  git -C D:\A1\voice-ime push -u origin main
  ```
- **推荐仓库设置**（GitHub 网页 `Settings`）：
  1. **Security -> Private vulnerability reporting**：开启，使 [`SECURITY.md`](../SECURITY.md) 中的私密漏洞报告链接可用。
  2. **Branches -> Branch protection / Rulesets（`main`）**：要求 `.github/workflows/ci.yml` 的 `ci-windows` 检查通过后再合并 PR。

### Step 4：零泄漏上传 `TAURI_SIGNING_PRIVATE_KEY` Secret

**方式 1（推荐）：使用 `gh secret set` 管道直接上传，不经剪贴板、不在终端打印任何私钥字符：**

```powershell
Get-Content -LiteralPath "$env:USERPROFILE\.tauri\voice-ime-updater.key" -Raw | gh secret set TAURI_SIGNING_PRIVATE_KEY --repo JoshuaChen2008/voice-ime
if ($LASTEXITCODE -ne 0) { throw "Failed to upload TAURI_SIGNING_PRIVATE_KEY" }

# 仅验证 Secret 名称已存在（gh secret list 永不返回 Secret 值）
gh secret list --repo JoshuaChen2008/voice-ime
```

- 若当初使用 `-WithPassword` 生成密钥，请再运行 `gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo JoshuaChen2008/voice-ime` 按交互提示输入密码；无密码生成时无需创建该 Secret（`@tauri-apps/cli >= 2.10.1` 对空密码环境变量已验证完全兼容）。

**方式 2（备选）：GitHub 网页手动录入**
打开 `https://github.com/JoshuaChen2008/voice-ime/settings/secrets/actions` -> **New repository secret**：

```powershell
# 复制私钥到剪贴板（不打印到终端）
Get-Content -LiteralPath "$env:USERPROFILE\.tauri\voice-ime-updater.key" -Raw | Set-Clipboard
# 粘贴保存 Secret 后立即清空剪贴板
Set-Clipboard -Value $null
```

### Step 5：验证 `CI` 绿灯与远端预检

1. 推送 `main` 后，在 `https://github.com/JoshuaChen2008/voice-ime/actions` 确认 **CI (Windows)**（`.github/workflows/ci.yml`）全绿。
2. 运行含 GitHub 检查的完整预检，确认远端仓库、`origin`、`TAURI_SIGNING_PRIVATE_KEY` 与目标 Tag `v0.1.0` 可用：
   ```powershell
   .\scripts\preflight-release.ps1 -CheckGitHub -Tag v0.1.0
   ```

### Step 6：执行 `workflow_dispatch` Draft 预演（Dry-Run）

正式打 Tag 前，先跑一次 Draft 预演，在不打扰用户的前提下完整验证补丁应用、`@tauri-apps/cli >= 2.10.1` 签名、测试门禁、`latest.json` 与 AGPLv3 源码归档生成：

```powershell
gh workflow run release-windows.yml --repo JoshuaChen2008/voice-ime -f tag_name=v0.1.0 -f release_draft=true
if ($LASTEXITCODE -ne 0) { throw "Failed to dispatch draft release" }

# 查看运行进度
gh run list --repo JoshuaChen2008/voice-ime --workflow release-windows.yml --limit 5
```

完成后进入 GitHub **Releases** 检查生成的草稿 `Voice IME v0.1.0`：
1. 资产齐备：
   - `voice-ime_0.1.0_x64-setup.exe`
   - `voice-ime_0.1.0_x64-setup.exe.sig`
   - `latest.json`
   - `voice-ime-v0.1.0-source.tar.gz`（AGPLv3 对应源码归档）
2. 下载查看草稿里的 `latest.json`，核对 `"version": "0.1.0"`、`"platforms"."windows-x86_64"."url"` 指向 `JoshuaChen2008/voice-ime` 且 `"signature"` 非空。
3. 可下载草稿安装包在本地试装验证版本号、安装程序发布者与核心功能。

### Step 7：正式发布首个签名版 `v0.1.0`

**标准路径（推荐）：删除草稿后推送带注释的 Git Tag 触发正式发布**（确保 Tag 提交与线上正式 Release 资产 100% 绑定且无并发重复构建）：

```powershell
# 在 GitHub Releases 网页删除已验收的 Draft，然后打正式 Tag 并推送
git -C D:\A1\voice-ime tag -a v0.1.0 -m "Voice IME v0.1.0"
git -C D:\A1\voice-ime push origin v0.1.0
```

> **备注**：如果你直接在 GitHub Releases 页面对草稿点击 **Publish release**（GitHub 会同步创建 `v0.1.0` Tag 并触发一次 `push: tags` 事件），`.github/workflows/release-windows.yml` 内置的重复发布护栏会检测到该 Tag 已存在包含 `.exe` + `.sig` + `latest.json` 的非草稿 Release 并自动安全跳过，避免删除或覆盖线上资产。

发布完成后验证线上更新清单可访问且版本号正确：

```powershell
(Invoke-RestMethod -Uri "https://github.com/JoshuaChen2008/voice-ime/releases/latest/download/latest.json") | ConvertTo-Json -Depth 5
```

---

## 二、日常发版流程（`v0.1.1` 及后续版本）

版本号采用 `voice-ime` 独立语义化编号（从 `v0.1.0` 起步，严格满足 `vX.Y.Z` 格式且**严格高于当前线上版本**）。

1. 确保 `main` 已包含最新同步的 `whispering-l10n/`（含 LF `upstream.patch`）与 `asr_server/{server.py,live_asr.py,tinyasr_backend.py,models.json,requirements.txt}`。
2. 运行完整预检：
   ```powershell
   .\scripts\preflight-release.ps1 -CheckGitHub -Tag v0.1.1
   ```
3. **方式 A — 打 Tag 自动正式发布（推荐）**：
   ```powershell
   git -C D:\A1\voice-ime tag -a v0.1.1 -m "Voice IME v0.1.1"
   git -C D:\A1\voice-ime push origin main v0.1.1
   ```
4. **方式 B — 手动 Draft 预演**：
   ```powershell
   gh workflow run release-windows.yml --repo JoshuaChen2008/voice-ime -f tag_name=v0.1.1 -f release_draft=true
   ```

`.github/workflows/release-windows.yml` 会自动完成以下门禁与签名发版：
1. 在任何检出前配置 `git config --global core.autocrlf false` 与 `core.eol lf`，杜绝 Windows Runner CRLF 导致补丁失败。
2. 校验 Tag 格式（`vX.Y.Z` 且 `> 0.0.0`）、`TAURI_SIGNING_PRIVATE_KEY` 非空，并检查重复发布护栏（`push: tags` 若检测到该 Tag 已正式发布且资产齐备则安全跳过）。
3. 检出固定上游 `EpicenterHQ/epicenter` `v7.11.0`（`a6b15c28db9076742d7ae7014f8ec9f97aa615d1`），通过共用脚本 `scripts/ci-helpers.ps1` 严格校验 LF `whispering-l10n/upstream.patch` 并应用，将权威 ASR 资源清单（`server.py`、`live_asr.py`、`tinyasr_backend.py`、`models.json`）暂存到 Tauri 资源目录。
4. 使用与上游对齐的 Bun 版本（`bun-version-file: _epicenter/package.json`）安装依赖，并将 `@tauri-apps/cli` 升级至 `>= 2.10.1` 并验证版本。
5. 将版本号写入 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`，并执行严格护栏校验（版本号、合法 Minisign 公钥且绝非上游 `50C15F12E8D7840A` 或损坏 `434EEC8A9F132918`、端点指向 `JoshuaChen2008/voice-ime`、`publisher`/`homepage` 归属正确、`createUpdaterArtifacts` 为 `true` 且所有权威 ASR 资源既已暂存又完整声明在 `bundle.resources` 中）。
6. 执行完整测试与静态检查：`bun run check`、`bun test`、`cargo test`、`models.json` 深度校验、`py_compile` + stubbed Python 全量单测、全部 `.ps1` AST 检查、跟踪文件密钥扫描，以及 `LICENSE` / `THIRD_PARTY_NOTICES.md` / `asr_server/requirements.txt` 检查。
7. 使用 `tauri-apps/tauri-action@v0` 构建并签名 NSIS 安装包，发布 `voice-ime_<version>_x64-setup.exe`、`.sig` 与 `latest.json`。
8. 打包并上传符合 GNU AGPLv3 Section 6(d) 要求的自包含对应源码归档 `voice-ime-<tag>-source.tar.gz`（含完整补丁后的 `_epicenter` 源码与 `asr_server/`、`scripts/`、`whispering-l10n/`、`LICENSE`、`THIRD_PARTY_NOTICES.md`，排除 `.git`/`node_modules`/`target`）。

---

## 三、新用户安装与自动更新行为

### 首次安装（一次性）

1. 前往 `https://github.com/JoshuaChen2008/voice-ime/releases/latest` 下载并运行 `voice-ime_*_x64-setup.exe`（用户级安装，无需管理员权限）。
2. （如需本地 GPU 语音识别，推荐 NVIDIA CUDA 12）创建本地虚拟环境并安装 [`asr_server/requirements.txt`](../asr_server/requirements.txt)（包含 `fastapi`、`uvicorn`、`python-multipart`、`numpy`、`websockets` 与 `transcribe-cpp[cu12]`）：
   ```powershell
   # 非 D: 盘便携默认路径（客户端 asr_manager.rs 自动发现；若使用 D:\Whispering 则替换为 D:\Whispering\asr-venv）
   $venvDir = "$env:LOCALAPPDATA\com.bradenwong.whispering\asr-venv"
   python -m venv $venvDir
   & "$venvDir\Scripts\python.exe" -m pip install -r asr_server\requirements.txt

   # CPU-only 回退：
   # & "$venvDir\Scripts\python.exe" -m pip install fastapi uvicorn python-multipart numpy "websockets>=13.0" "transcribe-cpp>=0.6.0"
   ```
3. 使用仓库脚本下载并校验 Apache-2.0 模型（非 `D:` 盘机器默认自动保存至 `%LOCALAPPDATA%\com.bradenwong.whispering\Model`，与客户端自动发现路径完全一致；若本机存在 `D:\Whispering` 则落盘至 `D:\Whispering\Model`）：
   ```powershell
   # 查看可选模型与本地状态
   .\scripts\download-models.ps1 -List

   # 下载推荐默认模型 Qwen3-ASR 1.7B (Q8_0, ~2.03 GiB)，自动识别系统代理并支持回退 hf-mirror
   .\scripts\download-models.ps1 -Model qwen3-asr-1.7b -Mirror auto

   # 或同时下载 Qwen3-ASR 1.7B 与 Cohere Transcribe 2.0
   .\scripts\download-models.ps1 -Model all -Mirror hf-mirror
   ```

### 后续自动升级

- 客户端启动约 5 秒后静默检查 `latest.json`（可在「设置 -> 通用 -> 启动时自动检查更新」开关，也可点击「检查更新」或在 `Ctrl+K` 命令面板触发；离线时静默忽略，手动检查会明确弹出提示）。
- **代理与回环行为**：更新器 HTTPS 请求通过 Rust `reqwest` / `hyper-util` 的 `system-proxy` 能力自动继承 Windows 系统代理；同时 `windows_proxy.rs` 在 Tokio 启动前将 `127.0.0.0/8` 写入 `NO_PROXY`，确保本地 ASR/网关回环请求直连不被系统代理劫持。
- 检测到新版本后，标题栏显示更新徽标，点击即可打开更新弹窗一键升级。
- **升级安全性**：先下载安装包并完成 Minisign 签名校验（`download`），校验通过后再自动停止托管本地 ASR 进程释放端口与文件锁并执行 `install`（下载或验签失败不会误停本地 ASR）；NSIS 仅覆盖程序与内置 `resources/asr_server/`，不会触碰 `Model/`、`asr-venv/`、`data/` 或本地设置与 API Key。

---

## 四、本机 `D:\Whispering` 从便携覆盖版过渡到签名 NSIS 版（一次性）

本机此前通过 `apply-and-build.ps1` 直接替换 `D:\Whispering\whispering.exe` 运行；过渡到自动更新体系只需执行一次：

1. 完成首版 `v0.1.0` 发布（或本地运行 `.\whispering-l10n\apply-and-build.ps1 -BundleNsis -SkipInstall`）。
2. 完全退出运行中的 `Whispering`（保留 `D:\Whispering\whispering.exe.orig` 作为回滚备份）。
3. 运行一次 `voice-ime_0.1.0_x64-setup.exe`，安装目录选择现有的 `D:\Whispering`（不会触碰 `Model/`、`asr-venv/`、`data/`；由于此前未打标签的本地构建沿用上游 `7.11.0`，手动覆盖一次即可切入独立 `0.1.x` 自动更新通道）。
4. 重启后确认「设置 -> 通用」中显示版本号 `0.1.0`，且点击「检查更新」提示已是最新版本。之后发版只需在 `JoshuaChen2008/voice-ime` 打新 Tag（如 `v0.1.1`），本机与其他客户端都会收到一键升级提示。

---

## 五、AGPLv3 对应源码持久性与旧 `JoshuaChen2008/epicenter` Fork 处置

早期的 `JoshuaChen2008/epicenter` Fork 曾用于承载 `whispering-v7-zh` 与 `feat/hotword-dictionary` 源码分支。现在 `JoshuaChen2008/voice-ime` 已成为独立产品仓库：
- 构建流水线直接检出官方上游 `EpicenterHQ/epicenter` 固定提交 `a6b15c28db9076742d7ae7014f8ec9f97aa615d1` 并叠加 `whispering-l10n/`。
- **AGPLv3 Section 6(d) 对应源码持久性**：由于主仓库采用 Overlay + Patch 方式组织源码，仅靠主仓库本身并不包含未打补丁的上游文件；为此，`.github/workflows/release-windows.yml` 在每次发布时都会自动将**完整的补丁后源码打包上传为 `voice-ime-<tag>-source.tar.gz`** 随 GitHub Release 同址分发，确保即使用户仅访问 `JoshuaChen2008/voice-ime` 的发布页也能永久获取完整可编译的对应源码。

在确认本地 `D:\A1\whispering-src` 所有改动都已同步进 `D:\A1\voice-ime\whispering-l10n/` 且首个 `v0.1.0` Release（含 `voice-ime-v0.1.0-source.tar.gz`）验证通过后，推荐按以下方案之一处置旧远程 Fork：

1. **方案 A — 归档只读（推荐，额外保留上游底座与历史追溯冗余）**：
   - 关闭其 Issues 并在仓库描述中导流至 `https://github.com/JoshuaChen2008/voice-ime`，随后归档为只读：
     ```powershell
     gh repo edit JoshuaChen2008/epicenter --description "Archived development fork; active Windows AI voice IME moved to https://github.com/JoshuaChen2008/voice-ime" --enable-issues=false
     gh repo archive JoshuaChen2008/epicenter --yes
     ```
2. **方案 B — 仅保留作向上游 `EpicenterHQ/epicenter` 提 PR 的通道**：
   - 关闭其 Issues 并在描述注明产品主仓库为 `JoshuaChen2008/voice-ime`；仅在需要向上游提独立干净 PR 时推送临时分支，不再把产品主线发到该 Fork。

> **说明**：本机 `D:\A1\whispering-src` 仍可保留作为 `whispering-l10n/apply-and-build.ps1` 的本地开发源码工作区；GitHub Actions 仅依赖官方 `EpicenterHQ/epicenter` 固定提交 `a6b15c28db9076742d7ae7014f8ec9f97aa615d1`，完全不受旧 Fork 归档影响。请勿在首个含 `voice-ime-<tag>-source.tar.gz` 附件的正式 Release 发布并确认归档完好前删除任何上游源码备份。
