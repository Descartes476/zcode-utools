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

## 安装（uTools 开发者模式）

1. 打开 uTools → **设置 → 开发者工具**（需在 uTools 官网开启开发者权限）
2. 「新建项目」→ 选择本目录（含 `plugin.json`）→ 启动
3. 回到 uTools 主输入框输入「待办」或「额度」即可进入

无需上架插件商店；本地开发者模式即可长期使用。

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
# 用 ZCode 桌面自带的 Node 运行时跑无头验证（本机没装系统 Node 也行）：
ELECTRON_RUN_AS_NODE=1 "D:\IDE\zcode\ZCode Preview\ZCode Preview.exe" test/headless.cjs
```

能力层（`lib/`、`adapters/`）从两个 ZCode 插件仓库同步而来（改后缀 `.js` → `.mjs`）；
更新方式：从源仓库重拷后再执行一次把 `from './xxx.js'` 换成 `.mjs` 的全局替换。

零依赖：uTools preload（Node 环境）+ 原生前端，无 npm install。
