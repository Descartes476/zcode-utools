/**
 * preload.js — uTools preload（Node 环境）。
 *
 * 职责：把 lib/ 里的能力层（看板数据模型 + 额度查询引擎）暴露给渲染层。
 * 数据与 ZCode 桌面插件完全同源：
 *   看板  <ZCODE_PLUGIN_DATA>/todo/board.json      （agent 的 todo_* 工具读写同一份）
 *   额度  <ZCODE_PLUGIN_DATA>/ai-quota/*.json      （快照/覆盖项/台账共享）
 *
 * 注意：额度引擎的每日定时抓取（captureAt）由桌面端 MCP server 负责，
 * uTools 里不重复启动（refresh 时用缓存/直查即可）。
 */
const { pathToFileURL } = require('node:url')
const { join } = require('node:path')

const libCache = new Map()

/** 动态加载 lib/ 下的 ESM 模块（preload 是 CJS，库保持 ESM 与源仓库一致）。 */
async function lib(name) {
  if (!libCache.has(name)) {
    libCache.set(name, import(pathToFileURL(join(__dirname, 'lib', name)).href))
  }
  return libCache.get(name)
}

// ---- 看板存储：单例；currentWorkspace 恒为 null（uTools 里不做目录绑定，那是桌面端的事） ----
let todoStorePromise
async function todoStore() {
  if (todoStorePromise === undefined) {
    todoStorePromise = lib('store.mjs').then((store) =>
      store.createBoardStore({ currentWorkspace: () => null }),
    )
  }
  return todoStorePromise
}

// ---- 「执行」prompt：把任务（含祖先链 + 子树清单）拼成给 agent 的话，复制到剪贴板 ----
async function buildExecutePrompt(wire, taskId) {
  const tasks = wire.tasks
  const task = tasks.find((item) => item.id === taskId)
  if (task === undefined) throw new Error(`找不到任务：${taskId}`)
  const board = await lib('board.mjs')
  const chain = board.ancestorsOf(tasks, taskId)
  const tree = board.subtreeOf(tasks, taskId)
  const descendants = tree.slice(1)
  const project = wire.projects.find((item) => item.id === task.projectId)
  const meta = board.QUADRANT_META[task.quadrant] ?? board.QUADRANT_META.later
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
let quotaEnginePromise
async function quotaEngine() {
  if (quotaEnginePromise === undefined) {
    quotaEnginePromise = lib('engine.mjs').then((engine) => engine.createEngine({}))
  }
  return quotaEnginePromise
}

window.exports = {
  zcode: {
    version: '0.1.0',

    // ---------------- 待办看板（数据与 ZCode 插件同源） ----------------
    async todoRead() {
      const store = await todoStore()
      return store.read()
    },
    async todoMutate(ops) {
      const store = await todoStore()
      return store.mutate(ops, { source: 'ui' })
    },
    /** 「执行」按钮：生成 prompt 文本（前端负责复制到剪贴板）。 */
    async todoExecutePrompt(taskId) {
      const store = await todoStore()
      const wire = await store.read()
      return buildExecutePrompt(wire, taskId)
    },

    // ---------------- AI 额度 ----------------
    async quotaSnapshot() {
      const engine = await quotaEngine()
      return engine.snapshot()
    },
    async quotaReport(terms = [], refresh = false) {
      const engine = await quotaEngine()
      const { ok, text } = await engine.report({ terms, refresh })
      if (!ok) throw new Error(text)
      return text
    },
    async quotaRefreshOne(id) {
      const engine = await quotaEngine()
      return engine.refreshOne(id)
    },
    async quotaRefreshAll() {
      const engine = await quotaEngine()
      return engine.refreshAll()
    },
    async quotaCorrect(id, monthly) {
      const engine = await quotaEngine()
      return engine.correct(id, monthly)
    },
  },
}
