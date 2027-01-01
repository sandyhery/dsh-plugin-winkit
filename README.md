# dsh-plugin-winkit

> **Winkit**：DSH（DeepSeek Harness）的 Windows-over-SSH 通用控制套件 —— 经 ssh 远程操控 Windows 主机跑脚本、在交互桌面会话里执行、枚举窗口。零依赖、纯 ESM + PowerShell，装一个插件包即可使用。

[![DSH Plugin](https://img.shields.io/badge/DSH-plugin%20bundle-2f6fe0)](https://github.com/sandyhery/dsh-plugin-winkit)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)

## 截图

![Winkit 的四个工具，以及经 SSH 在远端 Windows 上跑 PowerShell 的实际输出](assets/screenshot-1.png)

![winkit_windows 在已登录的交互桌面会话里枚举顶层窗口](assets/screenshot-2.png)

> 截图在 Windows 11 主机上实拍：上图为 session 0（ssh）里跑脚本的输出与四个工具说明，下图为 session 1 里 `winkit_windows` 的真实返回。

---

## 为什么需要它

让 AI / agent 远程操作一台 Windows 机器时，有几处反复踩坑的地方，Winkit 把这一整套经验固化成了一个 DSH 插件：

1. **ssh 进去是 session 0**：窗口枚举、启动 Steam、点击、截图这类 GUI 操作必须在**已登录的交互桌面会话（session 1）**里跑，直接 ssh 起进程会落在 session 0（看不见、还把 session 1 的进程挤掉）。
2. **ssh 命令行里嵌 PowerShell 引号必炸**：`\"` `'` `$` 在 ssh → cmd → powershell 三层里互相吞。Winkit 用 `powershell -EncodedCommand`（base64 UTF-16LE）跑脚本，**脚本正文走 stdin 的 base64** —— 既没有引号问题，也不受 cmd.exe 8191 字符命令行上限的影响。stdin 用**长度前缀分帧**（`<字节数>\n<base64>`，远端按精确字节数读取），不依赖 ssh 通道的 EOF 时序。
3. **中文输出乱码**：Windows PowerShell 输出默认 GBK/UTF-16。所有脚本统一 `[Console]::OutputEncoding = UTF-8`，交互会话输出用 `Out-File -Encoding UTF8` + `__DONE__` 哨兵回收。
4. **验收别用截图**：图片又慢又费 token。用 HTTP API、日志文件、进程信息、窗口标题这些**文本**验证；`winkit_windows` 就是为此准备的。
5. **一次性、可清理**：交互执行用一次性计划任务 `winkit_run_<tag>`（Interactive + Highest），跑完自动注销任务、删临时文件。

## 功能

| 工具 | 用途 | 执行会话 |
|---|---|---|
| `winkit_run` | 在 Windows 主机跑任意 PowerShell 脚本（文件、进程、服务、注册表、HTTP 探测、构建……） | ssh 会话（session 0） |
| `winkit_interactive` | 在**交互桌面会话（session 1）**跑 PowerShell（窗口枚举、启动桌面程序、点击、截图、Steam/GUI 自动化） | 一次性计划任务 |
| `winkit_windows` | 枚举交互桌面上的可见顶层窗口，返回 `[{pid, title}]` | 一次性计划任务 |
| `winkit_kit` | 把纯 `.ps1` 版 `run.ps1` / `win.ps1` 部署到主机 `%USERPROFILE%\winkit`，供不走插件的 ssh 一行命令使用 | ssh 会话（session 0） |

所有工具的第一个参数都是 `host`：`~/.ssh/config` 里的别名（如 `dianli`）或 `user@host`。本机需能免密（key auth，`BatchMode=yes`）登录 Windows 的 OpenSSH Server。

## 安装

**方式 A：DSH 插件管理器**（设置 → 插件 → 添加插件）输入包名：

```
dsh-plugin-winkit
```

**方式 B：CLI**

```bash
dsh plugin add dsh-plugin-winkit
# 或本地目录
dsh plugin add /absolute/path/to/winkit
```

**方式 C：GitHub Release 预构建包**（不想走 npm 时用，市场也会优先展示它）

```bash
gh release download v1.1.0 --repo sandyhery/dsh-plugin-winkit --pattern '*.tgz'
```

安装后 bundle patch 会插入 Host 行 `winkit`（`dsh-plugin-winkit`），四个工具自动对 Agent 可见。

## 用法

装上之后，直接对 Agent 说就行，例如：

```
ssh 到 dianli，列出它桌面上的窗口
ssh dianli，跑一段 PowerShell 看 D 盘剩余空间
ssh dianli，在交互会话里启动 D:\XDGameRust\Start-XDGameUI.ps1，然后枚举窗口确认标题
```

工具参数示例：

```jsonc
// winkit_run
{ "host": "dianli", "script": "Get-PSDrive D | Select-Object Used,Free" }

// winkit_interactive
{ "host": "dianli", "script": "Start-Process 'D:\\XDGameRust\\Start-XDGameUI.ps1'", "waitSec": 30 }

// winkit_windows
{ "host": "dianli", "waitSec": 25 }

// winkit_kit
{ "host": "dianli" }
```

`winkit_kit` 部署完成后，也可以完全不走插件、直接 ssh：

```bash
# 枚举窗口（run.ps1 会把 win.ps1 放进交互会话执行，UTF-8 取回输出）
ssh dianli "powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/cangku/winkit/run.ps1 -Script C:/Users/cangku/winkit/win.ps1"

# 任意 .ps1 在交互会话跑
ssh dianli "powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/cangku/winkit/run.ps1 -Script C:/Users/cangku/my.ps1 -WaitSec 30"
```

## 工作原理

```
本机 (DSH host / Node)
   │  spawn ssh host powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand <base64 UTF-16LE>
   │  stdin: <字节数>\n<脚本正文的 base64 UTF-8>
   ▼
Windows 主机
   ├─ session 0  → PLAIN_RUNNER：写 %TEMP%\wk_*.ps1 → & 执行 → 删
   └─ session 1  → interactiveRunner(tag, waitSec)
        写 %TEMP%\wk_<tag>.payload.ps1  + .ps1 包装脚本
        Register-ScheduledTask winkit_run_<tag>（当前交互用户，Interactive，Highest）
        Start-ScheduledTask → 轮询 %TEMP%\wk_<tag>.out 里的 __DONE__ 哨兵
        打印 UTF-8 输出 → Unregister-ScheduledTask → 删除临时文件
```

- **`lib/ps.js`**：`sshRun(host, runnerScript, stdinText, { timeoutMs, signal })`、`PLAIN_RUNNER`、`interactiveRunner(tag, waitSec)`、`WINDOWS_PAYLOAD`、`encodePwsh`、`payloadB64`、`newTag`。超时/中止会 kill 本地 ssh 进程并如实返回 `timedOut` / `aborted`。stdin 采用长度前缀分帧，远端按精确字节数读取（见下方「1.1.0 修的是什么」）。
- **`index.js`**：Host 插件（`inject = ['tools']`），在 `ctx.effect(() => ctx.tools.register(...))` 里注册 4 个工具；输出 schema 只用 dsh-tools 支持的 JSON Schema 子集，渲染成紧凑文本（`host=… exit=…` + 正文）。
- **`kit/run.ps1` / `kit/win.ps1`**：同一套机制的纯 `.ps1` 独立版（UTF-8 BOM，UTF-8 输出），给人类 ssh 一行命令用。
- **`cordis.patch.yml`**：`insert` 一行 `id: winkit / name: dsh-plugin-winkit`。

## 目录结构

```
winkit/
├── package.json         # DSH bundle 清单（dsh.bundle.patch / icon / exports / files）
├── cordis.patch.yml     # 插入 Host 行 winkit
├── index.js             # Host 插件：4 个工具
├── lib/ps.js            # ssh + PowerShell 编码/执行核心
├── kit/run.ps1          # 通用交互会话 runner（纯 .ps1）
├── kit/win.ps1          # 通用窗口枚举（纯 .ps1）
├── locale/en.json       # 插件卡片英文标题/描述
├── locale/zh.json       # 插件卡片中文标题/描述
├── icon.svg             # 插件图标
├── assets/              # 市场卡片图标（icon-180.png）与实拍截图
├── screenshots.json     # 市场截图清单（相对路径）
├── README.md
└── LICENSE              # MIT
```

## 环境要求

- **本机**：Node.js 18+，`ssh` 在 PATH 里，能免密登录目标机。
- **目标机**：Windows 10/11，启用 OpenSSH Server，PowerShell 5.1+；登录用户为管理员（交互任务用 `RunLevel Highest`）。
- **npm 依赖**：0。

## 已知边界

- 只支持单交互用户会话（`(Get-CimInstance Win32_ComputerSystem).UserName` 取当前登录用户）；多用户/远程桌面会话不区分。
- 交互会话要求目标机有人处于已登录桌面状态；无人登录时任务无法在 session 1 运行（会等满 `waitSec` 后报超时）。
- 并发调用同一个 tag 不会冲突（任务名带随机 tag），但两次 `winkit_interactive` 在同一台机同时跑时，输出靠各自的 `%TEMP%\wk_<tag>.out` 隔离。
- 仅 Windows 目标；Linux/macOS 直接 ssh 即可，无需本插件。

## 开发与验证

```bash
# 本地链接进 DSH profile（插件管理器 install_bundle 亦可）
plugin_manager install_bundle <绝对路径>/winkit
# 或
dsh plugin add <绝对路径>/winkit

# 直接跑核心函数（不经过 DSH）冒烟
node -e "import('/绝对路径/winkit/lib/ps.js').then(async m=>{const r=await m.sshRun('dianli', m.PLAIN_RUNNER, m.payloadB64('whoami')); console.log(r.stdout)})"

# 打包预检
npm pack --dry-run
```

本轮验证记录：`plugin_manager install_bundle` → `application: applied, enabled: true`；`cordis_inspect_query Tool/listTools` 列出 4 个工具；对 dianli 实测 `winkit_run`（PS 版本 5.1）、`winkit_windows`（8 个窗口）、`winkit_kit`（`C:\Users\cangku\winkit\run.ps1` / `win.ps1`）、`winkit_interactive`（SessionId=1）。

1.1.0 的复测（对 xiaobai，Windows 11 26300）：`winkit_kit` 的完整 payload 连跑 **20/20 通过**（每次约 1.0s，修复前为 100% 超时）；`winkit_windows` 交互通道连跑 **5/5 通过**（每次 6.7–8.3s，各返回 8–9 个窗口）。

## 版本记录

### 1.1.0

- **修：stdin 分帧，不再依赖 ssh 通道的 EOF 时序。** 1.0.0 用 `[Console]::In.ReadToEnd()` 取 payload，也就是「读到 EOF 为止」。在中文 locale 的 Windows 主机上，ssh 通道的 EOF 与数据不一定同步到达，reader 会一直等下去 —— 表现为 `winkit_run` / `winkit_kit` 间歇性挂死到超时（`exit=255`，远端零输出），且同一段 payload 上一秒挂死、下一秒又正常。1.1.0 改为长度前缀分帧：客户端写 `<字节数>\n<base64>`，远端用 `[Console]::OpenStandardInput()` 按精确字节数读取，彻底不依赖 EOF。
- **加：市场截图。** `assets/screenshot-1.png`、`assets/screenshot-2.png`（Windows 主机实拍）+ `screenshots.json`，插件市场卡片直接用这两张，不再从 README 里瞎抓 badge。
- **加：GitHub Release 预构建包。** 每次 release 附带 `dsh-plugin-winkit-<版本>.tgz`，插件市场可直接下载安装，绕开「从源码装」的构建审批步骤。

### 1.0.0

- 首发：4 个工具（`winkit_run` / `winkit_interactive` / `winkit_windows` / `winkit_kit`）、纯 `.ps1` 套件、零 npm 依赖。

## 发布

**npm（首选，装起来最省事）**

```bash
cd winkit
npm login
npm publish
```

**GitHub Release 预构建包（给不想走 npm 的场景）**

```bash
cd winkit
npm pack                       # -> dsh-plugin-winkit-<版本>.tgz
gh release create v<版本> dsh-plugin-winkit-<版本>.tgz --title "v<版本>" --notes "见 README 的版本记录"
```

DSH 的插件市场 = Plugin Manager 从 npm（或 npmmirror）按包名 `inspect → pnpm add`，没有独立审核流程。规范 bundle 包（`dsh.bundle.patch` + locale 元数据 + icon + README + LICENSE）即可发布并被安装。本插件已收录进 [awesome-dsh-plugin 社区插件市场](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（分类 `remote`）。

## License

[MIT](LICENSE)
