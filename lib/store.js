/**
 * 看板持久化：单个 JSON 文件 + 串行写队列 + 原子替换（tmp + rename）。
 *
 * 数据放在 <ZCODE_PLUGIN_DATA>/todo/board.json（ZCODE_PLUGIN_DATA 默认 ~/.zcode/plugin-data）。
 * 首次读取时若本地没有数据而 DSH 老插件有（~/.dsh/todo/board.json），整文件复制迁移过来
 * （schema 5 兼容，normalizeBoard 会补齐字段、映射旧象限名、降级坏父链）。
 */
const { existsSync } = require('fs')
const { copyFile, mkdir, readFile, rename, writeFile } = require('fs/promises')
const { homedir } = require('os')
const { dirname, join } = require('path')
const {
  BoardError,
  applyOps,
  baseName,
  emptyBoard,
  normalizeBoard,
  summarize,
  syncCurrentProject,
  toWire,
} = require('./board.js')
/** 数据目录：<ZCODE_PLUGIN_DATA>/todo。 */
function dataDir(env = process.env) {
  const root = typeof env.ZCODE_PLUGIN_DATA === 'string' && env.ZCODE_PLUGIN_DATA.trim() !== ''
    ? env.ZCODE_PLUGIN_DATA
    : join(homedir(), '.zcode', 'plugin-data')
  return join(root, 'todo')
}

/** DSH 老插件的看板文件（迁移源）。 */
function dshBoardFile(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'todo', 'board.json')
}

/** 当前工作区：server 的 cwd 就是 ZCODE_PROJECT_DIR，env 没给就用它。 */
function currentWorkspaceFrom(env = process.env) {
  const path = typeof env.ZCODE_WORKSPACE_ROOT === 'string' && env.ZCODE_WORKSPACE_ROOT.trim() !== ''
    ? env.ZCODE_WORKSPACE_ROOT.trim()
    : ''
  if (path === '') return null
  return { path, title: baseName(path) }
}

/** 创建看板存储。 */
function createBoardStore(options = {}) {
  const env = options.env ?? process.env
  const file = options.file ?? join(dataDir(env), 'board.json')
  const dshFile = options.dshFile ?? dshBoardFile(env)
  const workspaceSource = typeof options.currentWorkspace === 'function'
    ? options.currentWorkspace
    : () => currentWorkspaceFrom(env)
  let board = emptyBoard()
  let loaded = false
  let lastMtimeMs = 0
  let loading
  let migrated = false
  let queue = Promise.resolve()
  const listeners = new Set()

  const snapshot = () => toWire(board)

  function emit() {
    const wire = snapshot()
    for (const listener of listeners) {
      try {
        listener(wire)
      } catch {
        /* 订阅方异常不能影响写路径 */
      }
    }
  }

  async function load() {
    // 一次性迁移：本地没有数据、DSH 老插件有 → 整文件复制（不动 DSH 原件）。
    if (!migrated) {
      migrated = true
      if (!existsSync(file) && existsSync(dshFile)) {
        try {
          await mkdir(dirname(file), { recursive: true })
          await copyFile(dshFile, file)
        } catch {
          /* 迁移失败就当没有：从空看板开始 */
        }
      }
    }
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        board = emptyBoard()
        return
      }
      throw new BoardError('STORAGE_FAILED', `读取看板失败：${error.message}`)
    }
    try {
      board = normalizeBoard(JSON.parse(raw))
    } catch (error) {
      if (error instanceof BoardError) throw error
      // 文件损坏：留一份备份，从空看板继续，避免整个插件不可用。
      try {
        await copyFile(file, `${file}.corrupt-${Date.now()}`)
      } catch {
        /* 备份失败不阻塞恢复 */
      }
      board = emptyBoard()
    }
  }

  async function ensureLoaded() {
    // uTools 版差异：桌面端 MCP server 会并发写同一份 board.json，
    // 所以每次操作前都重读（文件很小，开销可忽略），
    // 保证「读-改-写」永远基于磁盘上的最新内容。
    await load()
  }

  async function persist() {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(board, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  }

  /** 串行化所有写操作：读 → 改 → 写 → 广播。 */
  function enqueue(work) {
    const run = queue.then(work, work)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  // ------------------------------------------------------------ 当前目录同步
  let syncInFlight = false

  async function syncWorkspaceProject() {
    const workspace = workspaceSource()
    if (workspace === null || workspace === undefined || syncInFlight) return
    if (workspace === null || typeof workspace !== 'object' || typeof workspace.path !== 'string' || workspace.path.trim() === '') return
    syncInFlight = true
    try {
      await enqueue(async () => {
        const result = syncCurrentProject(board, workspace)
        if (!result.changed) return
        board = { ...result.board, version: board.version + 1, updatedAt: new Date().toISOString() }
        try {
          await persist()
        } catch {
          return
        }
        emit()
      })
    } finally {
      syncInFlight = false
    }
  }

  return {
    file,
    /** 当前看板（线格式）。首次调用会读盘，并顺手把当前目录同步成项目。 */
    async read() {
      await ensureLoaded()
      await syncWorkspaceProject()
      return snapshot()
    },
    /** 版本号，供面板轮询做短路。 */
    async readVersion() {
      await ensureLoaded()
      return board.version
    },
    /** 执行一批操作，返回新看板与每步结果。 */
    async mutate(ops, meta = {}) {
      await ensureLoaded()
      await syncWorkspaceProject()
      return enqueue(async () => {
        const { board: next, results } = applyOps(board, ops, meta)
        board = { ...next, version: board.version + 1, updatedAt: new Date().toISOString() }
        try {
          await persist()
        } catch (error) {
          throw new BoardError('STORAGE_FAILED', `保存看板失败：${error.message}`)
        }
        emit()
        return { board: snapshot(), results, summary: summarize(board) }
      })
    },
    /** 订阅变更；返回退订函数。 */
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** 测试用：直接注入初始数据。 */
    async seed(seedBoard) {
      await ensureLoaded()
      board = normalizeBoard(seedBoard)
      board.version = board.version + 1
      await persist()
      emit()
    },
  }
}

module.exports = {
  dataDir,
  dshBoardFile,
  createBoardStore,
}
