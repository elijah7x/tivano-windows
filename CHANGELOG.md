# Changelog

All notable changes to Tivano Windows are documented here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are the package versions without a leading `v`.

## [Unreleased]

### English

### Refinements

- New chats ask what to build in the selected project, can change location before the first message, show localized untitled titles, and no longer open the sub-agent guide over the empty prompt.
- Settings gains the Sub-agent Modes page for same-model helpers, reusable model combinations, adaptive roles, concurrency, working-copy isolation, delegation style, floating progress, and review choices.

### 简体中文

### 优化改进

- 新对话会询问要在所选项目中构建什么，可在发送第一条消息前调整位置，未命名对话标题会随语言显示，且子代理指南不再自动盖住空白提示。
- 设置新增「子代理与组合」页面，可配置同模型助手、可复用模型组合、自适应角色、并发、独立工作副本、委派倾向、悬浮进度与审查选择。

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
