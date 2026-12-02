# ZCode 助手（uTools 插件）

一个 uTools 插件，两个功能：**待办看板** + **AI 额度**。与 [ZCode 桌面插件](https://github.com/Descartes476/zcode-todo) / [AI 额度插件](https://github.com/Descartes476/zcode-ai-quota) **共享同一份数据**——agent 在 ZCode 里用 `todo_task` / `todo_list` / `quota_report` 操作的内容，uTools 里实时可见可改；反过来也一样。

```
┌─────────────┐   todo_task / todo_board (MCP)   ┌──────────────────┐
│ ZCode agent │ ───────────────────────────────▶ │                  │
└─────────────┘                                  │  board.json      │
┌─────────────┐                                  │  ai-quota/*.json │
│ uTools 插件 │ ◀────────── 共享数据 ──────────▶ │  (单一数据源)     │
└─────────────┘                                  └──────────────────┘
```

## 功能

### 待办看板（关键词：待办 / 看板 / todo）

- 总览：统计四格（项目/任务/待办/紧急）+ 项目卡片网格
- 详情：圆形勾选、象限胶囊下拉、子任务「第N层」缩进、展开收起、编辑/分支/删除
- **▶ 执行**：把任务（含祖先链 + 子树清单）拼成 prompt 复制到剪贴板，去 ZCode 粘贴给 agent

### AI 额度（关键词：额度 / quota）

- 与 ZCode 的 `quota_report` 同一套 provider 适配器：DeepSeek（登录态）/ GLM Coding / ChatGPT(Codex) / LiteLLM 网关 / OpenAI
- 订阅制 / 计量模式识别 + 置信度
- 月额度「修正」内联输入框（carryOver 写回共享覆盖项）
- 单卡重试 / 全部查询 / 失败红边

## 安装

### 方式 A：uTools 开发者工具本地加载（推荐，改完即生效）

1. 在 uTools 插件应用市场安装 **「uTools 开发者工具」**
2. 「新建项目」→ 选择本目录下的 `plugin.json` → 开启 **「接入开发」**
3. 回到 uTools 主输入框输入「待办」或「额度」即可进入

### 方式 B：离线 `.upx` 安装

运行打包脚本生成标准 `gzip(asar)` 格式的 `.upx` 后，拖入 uTools 输入框安装：

```powershell
$env:ELECTRON_RUN_AS_NODE=1
& "$env:LOCALAPPDATA\Programs\utools\uTools.exe" tools\pack-upx.cjs
```

无需上架插件商店；本地即可长期使用。

## 数据同源

| 数据 | 位置 | 共享方 |
|---|---|---|
| 看板 | `<ZCODE_PLUGIN_DATA>/todo/board.json`（默认 `~/.zcode/plugin-data/todo/`） | ZCode 插件的 todo_* MCP 工具 |
| 额度快照/覆盖项/台账 | `<ZCODE_PLUGIN_DATA>/ai-quota/` | ZCode 插件的 quota_* MCP 工具 |

两边都是 tmp+rename 原子写；uTools 侧每次操作前重读文件，桌面端 agent 的并发修改不会被覆盖（反之亦然，最后写入者基于最新内容）。

## 与 ZCode 插件的差异

| | ZCode 插件 | uTools 插件 |
|---|---|---|
| agent 控制 | ✅ MCP 工具（本功能的本体） | ➖ uTools 无 MCP 概念 |
| 「▶ 执行」 | `ui/message` 发给会话 | 复制 prompt 到剪贴板 |
| 每日定时抓取 captureAt | ✅ 由桌面端 MCP server 承担 | 不重复启动 |
| 目录绑定 syncCurrentProject | ✅ 按会话 cwd 绑定项目 | 不绑定（数据侧只做看板读写） |

## 开发

```powershell
# 用 uTools 自带的 Node 16.17.1 运行时跑无头验证（本机没装系统 Node 也行）：
$env:ELECTRON_RUN_AS_NODE=1
& "$env:LOCALAPPDATA\Programs\utools\uTools.exe" test\headless.cjs

# 打包 .upx（gzip 压缩的 Electron ASAR）：
& "$env:LOCALAPPDATA\Programs\utools\uTools.exe" tools\pack-upx.cjs
```

能力层（`lib/`、`adapters/`）采用纯 CommonJS（`.js`），与 uTools 7.8（Electron 22.3.27 / Node 16.17.1）的 preload 环境完全兼容；HTTP 请求直接走 Node 原生 `http`/`https` 模块，绕开渲染进程 `window.fetch` 的 CORS 与 Header 限制。

零依赖：uTools preload（Node 环境）+ 原生前端，无 npm install。
