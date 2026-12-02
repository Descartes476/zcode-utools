/**
 * preload.js — uTools preload（Node 环境，纯 CommonJS）。
 *
 * 职责：把 lib/ 里的能力层（看板数据模型 + 额度查询引擎）挂到 window.zcode 供渲染层调用。
 * 数据与 ZCode 桌面插件完全同源：
 *   看板  <ZCODE_PLUGIN_DATA>/todo/board.json      （agent 的 todo_* 工具读写同一份）
 *   额度  <ZCODE_PLUGIN_DATA>/ai-quota/*.json      （快照/覆盖项/台账共享）
 *
 * 注意：
 * - 不使用动态 import()：uTools 7.8 运行在 Electron 22（Node 16.17），渲染进程 preload
 *   的动态 import() 会走 Chromium 模块加载器，无法加载 Node 内置模块。
 * - 不使用 window.exports：自定义界面插件（plugin.json 配置了 main）把接口直接挂到
 *   window.zcode，避免与 uTools 模板插件的 window.exports 保留键冲突。
 * - 额度引擎的每日定时抓取（captureAt）由桌面端 MCP server 负责，这里不重复启动。
 */
const { createBoardStore } = require('./lib/store.js')
const { QUADRANT_META, ancestorsOf, subtreeOf } = require('./lib/board.js')
const { createEngine } = require('./lib/engine.js')

// ---- 看板存储：单例；currentWorkspace 恒为 null（uTools 里不做目录绑定，那是桌面端的事） ----
let todoStoreInstance
function todoStore() {
  if (todoStoreInstance === undefined) {
    todoStoreInstance = createBoardStore({ currentWorkspace: () => null })
  }
  return todoStoreInstance
}

// ---- 「执行」prompt：把任务（含祖先链 + 子树清单）拼成给 agent 的话，复制到剪贴板 ----
function buildExecutePrompt(wire, taskId) {
  const tasks = wire.tasks
  const task = tasks.find((item) => item.id === taskId)
  if (task === undefined) throw new Error(`找不到任务：${taskId}`)
  const chain = ancestorsOf(tasks, taskId)
  const tree = subtreeOf(tasks, taskId)
  const descendants = tree.slice(1)
  const project = wire.projects.find((item) => item.id === task.projectId)
  const meta = QUADRANT_META[task.quadrant] ?? QUADRANT_META.later
  const lines = []
  lines.push('请帮我处理这条待办任务：')
  lines.push('')
  lines.push(
    '项目：' + (project !== undefined ? project.name : '') +
    (project !== undefined && project.workspacePath ? `（目录 ${project.workspacePath}）` : ''),
  )
  lines.push(`任务：${task.title} [${task.id}]`)
  lines.push(`象限：${meta.label}（${meta.action}）`)
  if (task.notes !== '') lines.push(`备注：${task.notes}`)
  if (chain.length > 0) lines.push(`所在分支：${chain.map((item) => item.title).join(' > ')}`)
  if (descendants.length > 0) {
    lines.push('子任务清单：')
    const shown = Math.min(descendants.length, 60)
    for (let index = 0; index < shown; index++) {
      const node = descendants[index]
      lines.push(
        '  '.repeat(node.depth) +
        `- [${node.task.status === 'done' ? 'x' : ' '}] ${node.task.title} [${node.task.id}]`,
      )
    }
    if (descendants.length > 60) lines.push(`…（还有 ${descendants.length - 60} 条未列出）`)
  }
  lines.push('')
  lines.push('做完后用 todo_task 把这条任务标记为完成。')
  return lines.join('\n')
}

// ---- 额度引擎：单例；不启动定时抓取（桌面端负责） ----
let quotaEngineInstance
function quotaEngine() {
  if (quotaEngineInstance === undefined) {
    quotaEngineInstance = createEngine({})
  }
  return quotaEngineInstance
}

const zcodeApi = {
  version: '0.1.1',

  // ---------------- 待办看板（数据与 ZCode 插件同源） ----------------
  async todoRead() {
    return todoStore().read()
  },
  async todoMutate(ops) {
    return todoStore().mutate(ops, { source: 'ui' })
  },
  /** 「执行」按钮：生成 prompt 文本（前端负责复制到剪贴板）。 */
  async todoExecutePrompt(taskId) {
    const wire = await todoStore().read()
    return buildExecutePrompt(wire, taskId)
  },

  // ---------------- AI 额度 ----------------
  async quotaSnapshot() {
    return quotaEngine().snapshot()
  },
  async quotaReport(terms = [], refresh = false) {
    const { ok, text } = await quotaEngine().report({ terms, refresh })
    if (!ok) throw new Error(text)
    return text
  },
  async quotaRefreshOne(id) {
    return quotaEngine().refreshOne(id)
  },
  async quotaRefreshAll() {
    return quotaEngine().refreshAll()
  },
  async quotaCorrect(id, monthly) {
    return quotaEngine().correct(id, monthly)
  },
}

if (typeof window !== 'undefined') {
  window.zcode = zcodeApi
}
module.exports = zcodeApi
