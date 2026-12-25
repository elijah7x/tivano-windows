# Changelog

All notable changes to Tivano Windows are documented here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are the package versions without a leading `v`.

## [Unreleased]

## [3.5.13] - 2026-12-25

### English

### New features

- Tivano Windows now tracks the macOS release version directly (`3.5.13`) and shares the built-in Pi-based Tivano Code runtime, including web search, public page/PDF reading, live checklists, multiple-choice questions, outside-project file gates, and sandboxed multi-step tool scripts.
- Added the Hushwood studio page pinned at the bottom of the Settings sidebar, filterable release notes, and real brand icons across providers, MCP catalog entries, sub-agent avatars, and studio tools.

### Bug fixes

- Fixed context window percentage rounding in the usage panel so percentages no longer read one point low.
- Fixed Windows caption-button overlaps, chat header scroll bleed, floating sub-agent approval card clipping, Quick Chat translucency bleed-through, and timeline minimap sizing.
- Turning sub-agents off mid-chat no longer stalls a turn, and hanging tools after a reply now surface a clear warning instead of looking like a failed turn.

### Refinements

- Simplified the composer model picker with dedicated lead and sub-agent controls, per-chat same-model sub-agent effort, colored effort badges, and a clear readout of the model and effort sub-agents run on.
- Tool screenshots now fold with a turn's steps once the reply lands, detailed sub-agent panels open taller by default, and sub-agents under full access approve routine extension go-aheads automatically with a note in their chat.

### 简体中文

### 新功能

- Windows 版版本号现已直接对齐 macOS 发版版本号（`3.5.13`），并共用内置的 Pi 版 Tivano Code 运行时，支持网页搜索、公开网页与 PDF 读取、实时清单、多选提问、项目外文件读写审批及多步脚本工具。
- 设置侧栏底部新增 Hushwood 工作室页面、可筛选更新日志，并补齐服务商、MCP 目录、子代理头像与工作室系列图标。

### 问题修复

- 修复用量面板里上下文窗口百分比偶尔少显示 1% 的取整误差。
- 修复设置顶栏与 Windows 窗口按钮重叠、对话顶栏滚字穿透、悬浮子代理审批卡裁切、快捷对话透底以及时间轴缩略条尺寸异常。
- 对话中途关闭子代理不再卡在启动状态；代理回复后若有工具挂起未结束，会给出明确提醒而不是显示整轮失败。

### 优化改进

- 模型选择器升级为主代理与子代理分组结构，支持在面板内直接为同模型子代理选择推理强度、输入框彩色强度徽标与灰色子代理实际模型展示。
- 工具执行过程中的截图现在会随步骤折叠，展开详情的子代理浮窗默认更高，完全访问模式下子代理会自动放行常规确认并在其对话中留痕。

## [0.1.0] - 2026-10-23

### English

### New features

- Isolated local data store with exclusive lock protection, corrupt-file preservation, and per-thread turn segments.
- Support for synthetic, synthetic-stdio, and Codex CLI runtimes with approval cards, question prompts, and checkpoints.
- Embedded terminal drawer, read-only Git status and diff panel, branch switching, and commit sheets.
- Full 29-theme palette, Simplified Chinese (`zh-Hans`) localization, custom keyboard shortcuts, and Settings › Version release notes.

### Bug fixes

- Guard untrusted paths, UNC shares, and external links across the sandboxed IPC boundary.

### Refinements

- Keyboard-accessible modals, live theme switching, and adjustable font sizes across UI, content, and code.

### 简体中文

### 新功能

- 独立隔离的本地数据存储，提供独占锁保护、损坏文件保留以及按对话分段的轮次存储。
- 支持模拟、synthetic-stdio 与 Codex CLI 运行时，包含审批卡片、提问交互与检查点恢复。
- 内置终端抽屉、只读 Git 状态与差异面板、分支切换与提交表单。
- 完整 29 款主题配色、简体中文（`zh-Hans`）本地化、自定义快捷键，以及「设置 › 版本」更新内容展示。

### 问题修复

- 在沙箱 IPC 边界拦截不可信路径、UNC 共享路径与外部链接。

### 优化改进

- 弹窗支持键盘无障碍操作、实时主题切换，以及界面、正文和代码字号独立调节。
