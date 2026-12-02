/**
 * headless.cjs — 无头验证：在纯 Node 环境（uTools 自带 Node 16.17.1）跑一遍完整链路。
 *
 *   ELECTRON_RUN_AS_NODE=1 "%LOCALAPPDATA%\Programs\utools\uTools.exe" test/headless.cjs
 *
 * 数据目录指向临时位置（ZCODE_PLUGIN_DATA / DSH_HOME），不碰真实数据。
 */
const assert = require('assert')
const http = require('http')
const zlib = require('zlib')
const { mkdtempSync, writeFileSync, readFileSync } = require('fs')
const { tmpdir } = require('os')
const { join } = require('path')

const tmp = mkdtempSync(join(tmpdir(), 'zcode-utools-test-'))
process.env.ZCODE_PLUGIN_DATA = tmp
process.env.DSH_HOME = join(tmp, 'no-dsh') // 不迁移真实数据

global.window = {}

require('../preload.js')
const api = global.window.zcode
assert.ok(api !== undefined, 'preload 必须挂载 window.zcode')
assert.strictEqual(global.window.exports, undefined, '自定义界面插件不应污染 window.exports')

const { fetchJson } = require('../lib/http.js')

async function testHttp() {
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Custom-Header': 'ok' })
      res.end(JSON.stringify({ hello: 'world' }))
    } else if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
      res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ compressed: true }))))
    } else if (req.url === '/redir') {
      res.writeHead(302, { Location: '/json' })
      res.end()
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200)
        res.end('{}')
      }, 2500)
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const prevNoProxy = process.env.NO_PROXY
  process.env.NO_PROXY = '127.0.0.1,localhost'
  try {
    const r1 = await fetchJson(`${base}/json`)
    assert.strictEqual(r1.ok, true)
    assert.strictEqual(r1.json.hello, 'world')
    assert.strictEqual(r1.headers['x-custom-header'], 'ok')

    const r2 = await fetchJson(`${base}/gzip`)
    assert.strictEqual(r2.json.compressed, true)

    const r3 = await fetchJson(`${base}/redir`)
    assert.strictEqual(r3.json.hello, 'world')

    let timedOut = false
    try {
      await fetchJson(`${base}/slow`, { timeoutMs: 1000 })
    } catch (err) {
      timedOut = err.code === 'timeout'
    }
    assert.strictEqual(timedOut, true, '慢接口应触发 HttpError timeout')
  } finally {
    if (prevNoProxy === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = prevNoProxy
    server.close()
  }
}

async function main() {
  // ---- plugin.json 基础字段校验 ----
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'plugin.json'), 'utf8'))
  assert.ok(typeof manifest.main === 'string' && manifest.main.length > 0, 'plugin.json 必须配置 main')
  assert.ok(typeof manifest.preload === 'string' && manifest.preload.length > 0, 'plugin.json 必须配置 preload')
  assert.ok(Array.isArray(manifest.features) && manifest.features.some((f) => f.code === 'todo') && manifest.features.some((f) => f.code === 'quota'))

  // ---- HTTP 客户端（JSON / gzip / redirect / timeout） ----
  await testHttp()

  // ---- todo：空 → 建项目 → 建父子任务 → 读回 ----
  const empty = await api.todoRead()
  assert.strictEqual(empty.projects.length, 0, '空数据目录应得到空看板')

  const created = await api.todoMutate([{ op: 'project.create', name: '无头测试' }])
  const projectId = created.results[0].project.id
  const added = await api.todoMutate([{ op: 'task.create', project: projectId, title: '主任务', quadrant: 'now' }])
  const taskId = added.results[0].tasks[0].id
  await api.todoMutate([{ op: 'task.create', parentId: taskId, title: '子任务', quadrant: 'plan' }])

  const wire = await api.todoRead()
  assert.strictEqual(wire.summary.tasks, 1)
  assert.strictEqual(wire.summary.urgent, 1)
  assert.strictEqual(wire.tasks.length, 2)

  const prompt = await api.todoExecutePrompt(taskId)
  assert.match(prompt, /无头测试/)
  assert.match(prompt, /主任务/)
  assert.match(prompt, /子任务清单/)

  // ---- 外部并发写（模拟桌面端 agent）→ 每次重读捕获 ----
  const boardFile = join(tmp, 'todo', 'board.json')
  const board = JSON.parse(readFileSync(boardFile, 'utf8'))
  board.tasks.push({
    id: 't_external', projectId, parentId: null, title: '外部任务', quadrant: 'quick',
    status: 'pending', notes: '', source: 'ui',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), doneAt: null,
  })
  board.version += 1
  writeFileSync(boardFile, JSON.stringify(board, null, 2))
  const after = await api.todoRead()
  assert.strictEqual(after.tasks.length, 3, '外部写入要被重读捕获')
  assert.strictEqual(after.version, board.version)

  // uTools 自己再写一次：不能覆盖掉外部任务
  await api.todoMutate([{ op: 'task.update', task: taskId, status: 'done' }])
  const final = await api.todoRead()
  assert.strictEqual(final.tasks.length, 3, '自己的写入不能抹掉外部任务')
  assert.strictEqual(final.tasks.find((t) => t.id === taskId).status, 'done')

  // ---- quota：快照（无凭证环境 → known 可能为空，但结构必须成立）----
  const snap = await api.quotaSnapshot()
  assert.strictEqual(snap.ok, true)
  assert.ok(Array.isArray(snap.known))
  assert.ok(Array.isArray(snap.accounts))

  console.log(`HEADLESS OK (Node ${process.versions.node})`)
  console.log(`- 看板：${final.summary.projects} 项目 / ${final.summary.tasks} 任务（含外部并发写入 1 条）`)
  console.log(`- 额度快照：${snap.known.length} 个账户（无凭证环境）`)
  console.log('- HTTP：JSON / gzip / 302 重定向 / 超时全部通过')
}

main().catch((error) => {
  console.error('HEADLESS FAIL:', error && error.stack ? error.stack : error)
  process.exit(1)
})
