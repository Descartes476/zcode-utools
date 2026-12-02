'use strict'
/* ZCode 助手 — uTools 前端。数据全部经 preload 的 window.zcode.* 读写，
 * 与 ZCode 桌面插件共享同一份 board.json / ai-quota 数据。 */

// ================================================================ 主题/路由
const api = () => window.zcode

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light')
}

const state = {
  view: 'todo', // 'todo' | 'quota'
  // ---- todo ----
  board: null,
  todoView: { type: 'overview' },
  collapsed: new Set(),
  editingTask: null,
  renamingProject: false,
  creatingProject: false,
  addParent: null,
  addQuadrant: 'now',
  // ---- quota ----
  phase: 'loading',
  data: null,
  error: null,
  overrides: {},
  busyAll: false,
  correct: null,
}

// ================================================================ helpers
function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function toast(message) {
  const el = document.getElementById('toast')
  el.textContent = message
  el.classList.add('show')
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => el.classList.remove('show'), 2200)
}

function pad2(value) {
  return value < 10 ? '0' + value : String(value)
}

function formatClock(timestamp) {
  if (timestamp === undefined || timestamp === null || isNaN(Number(timestamp))) return ''
  const date = new Date(Number(timestamp))
  return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds())
}

function formatReset(timestamp, now = Date.now()) {
  if (timestamp === undefined || timestamp === null || isNaN(Number(timestamp))) return ''
  const date = new Date(Number(timestamp))
  const current = new Date(now)
  const sameDay = date.getFullYear() === current.getFullYear() && date.getMonth() === current.getMonth() && date.getDate() === current.getDate()
  const clock = pad2(date.getHours()) + ':' + pad2(date.getMinutes())
  return sameDay ? '重置 ' + clock : '重置 ' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + clock
}

function openExternal(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return
  try {
    if (window.utools !== undefined && typeof window.utools.shellOpenExternal === 'function') {
      window.utools.shellOpenExternal(url)
      return
    }
  } catch (e) { /* 回退 */ }
  try { window.open(url, '_blank', 'noopener,noreferrer') } catch (e) { /* 拦截就算了 */ }
}

function preserveFocus() {
  const el = document.activeElement
  if (el === null || el === document.body || el.id === '') return null
  const saved = { id: el.id, start: null, end: null }
  try {
    if (typeof el.selectionStart === 'number') { saved.start = el.selectionStart; saved.end = el.selectionEnd }
  } catch (e) { /* select 没有 */ }
  return saved
}

function restoreFocus(saved) {
  if (saved === null) return
  const el = document.getElementById(saved.id)
  if (el === null) return
  el.focus()
  try {
    if (saved.start !== null && typeof el.setSelectionRange === 'function') el.setSelectionRange(saved.start, saved.end)
  } catch (e) { /* 非文本输入 */ }
}

const QUADRANTS = [
  { key: 'now', label: '紧急·重要', color: '#e5484d' },
  { key: 'quick', label: '紧急·不重', color: '#f59e0b' },
  { key: 'plan', label: '重要·不紧急', color: '#3b82f6' },
  { key: 'later', label: '不紧急·不重', color: '#8a9099' },
]
const QUADRANT_META = {
  now: { label: '紧急·重要', action: '立即处理' },
  quick: { label: '紧急·不重要', action: '快速安排' },
  plan: { label: '重要·不紧急', action: '计划推进' },
  later: { label: '不紧急·不重要', action: '可稍后' },
}
const COLOR_HEX = { blue: '#3b82f6', green: '#22c55e', purple: '#8b5cf6', orange: '#f97316', pink: '#ec4899', cyan: '#06b6d4', gray: '#8a9099' }
const MODES = { 'coding-plan': { label: '订阅制', color: '#8b5cf6' }, metered: { label: '计量', color: '#3b82f6' }, unknown: { label: '未识别', color: '#9aa0a6' } }
const CURRENCY_SYMBOL = { USD: 'US$', CNY: '¥', EUR: '€', JPY: 'JP¥' }

function quadMeta(key) {
  return QUADRANT_META[key] ?? QUADRANT_META.later
}

// ================================================================ todo 视图
function tasksOf(projectId) {
  return state.board.tasks.filter((t) => t.projectId === projectId)
}

function childrenOf(tasks, id) {
  return tasks.filter((t) => t.parentId === id)
}

function ancestorsOf(tasks, id) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const chain = []
  let current = byId.get(id)
  if (current === undefined) return chain
  const seen = new Set([id])
  for (let guard = 0; guard < 14; guard++) {
    const pid = current.parentId
    if (pid === null || pid === undefined || seen.has(pid)) break
    const parent = byId.get(pid)
    if (parent === undefined) break
    chain.unshift(parent)
    seen.add(parent.id)
    current = parent
  }
  return chain
}

function subtreeOf(tasks, id) {
  const byParent = new Map()
  for (const task of tasks) {
    const key = task.parentId ?? null
    if (!byParent.has(key)) byParent.set(key, [])
    byParent.get(key).push(task)
  }
  const out = []
  const seen = new Set()
  let root = null
  for (const task of tasks) if (task.id === id) { root = task; break }
  const walk = (task, depth) => {
    if (seen.has(task.id)) return
    seen.add(task.id)
    out.push({ task, depth })
    for (const kid of byParent.get(task.id) ?? []) walk(kid, depth + 1)
  }
  if (root !== null) walk(root, 0)
  return out
}

function currentProject() {
  if (state.todoView.type !== 'project' || state.board === null) return null
  return state.board.projects.find((p) => p.id === state.todoView.id) ?? null
}

function rememberProject(id) {
  try { localStorage.setItem('zcode-todo-last-project', id ?? '') } catch (e) { /* 忽略 */ }
}

function restoreProject() {
  let saved = null
  try { saved = localStorage.getItem('zcode-todo-last-project') || null } catch (e) { saved = null }
  if (saved !== null && saved !== '' && state.board !== null) {
    if (state.board.projects.some((p) => p.id === saved)) state.todoView = { type: 'project', id: saved }
  }
}

async function mutate(ops) {
  try {
    const result = await api().todoMutate(ops)
    if (result !== null && typeof result === 'object' && result.board !== undefined) {
      state.board = result.board
      render()
    }
  } catch (error) {
    toast(error.message)
  }
}

function focusEl(id) {
  requestAnimationFrame(() => {
    const el = document.getElementById(id)
    if (el !== null) el.focus()
  })
}

async function addTask() {
  const input = document.getElementById('add-input')
  const title = (input !== null ? input.value : '').trim()
  if (title === '') return
  const project = currentProject()
  if (project === null) return
  await mutate([{ op: 'task.create', project: project.id, title, quadrant: state.addQuadrant, parentId: state.addParent }])
  state.addParent = null
  focusEl('add-input')
}

// ---- 执行：拼 prompt 复制到剪贴板（uTools 没有 ui/message，回退复制） ----
async function executeTask(taskId) {
  try {
    const text = await api().todoExecutePrompt(taskId)
    try {
      if (window.utools !== undefined && typeof window.utools.copyText === 'function') {
        window.utools.copyText(text)
      } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
      } else {
        throw new Error('剪贴板接口不可用')
      }
      toast('任务清单已复制，去 ZCode 里粘贴给 agent')
    } catch (e) {
      toast('复制失败：' + e.message)
    }
  } catch (error) {
    toast(error.message)
  }
}

function iconGlyph() {
  return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7l2 2 4-4"/><path d="M3 17l2 2 4-4"/><path d="M13 7h8"/><path d="M13 17h8"/></svg>'
}

function quadOptions(selected) {
  return QUADRANTS.map((q) => `<option value="${q.key}"${q.key === selected ? ' selected' : ''}>${esc(q.label)}</option>`).join('')
}

function quadSelect(task) {
  let color = '#8a9099'
  for (const q of QUADRANTS) if (q.key === task.quadrant) color = q.color
  return `<select class="quad" style="background-color:${color}" data-change="quadrant" data-id="${esc(task.id)}" title="象限">${quadOptions(task.quadrant)}</select>`
}

function renderStat(label, value, urgent) {
  return `<div class="stat${urgent ? ' u' : ''}"><b>${value}</b><span>${esc(label)}</span></div>`
}

function renderOverview() {
  const s = state.board.summary
  const html = []
  html.push('<div class="stats">')
  html.push(renderStat('项目', s.projects))
  html.push(renderStat('任务', s.tasks))
  html.push(renderStat('待办', s.pending))
  html.push(renderStat('紧急', s.urgent, true))
  html.push('</div>')
  const projects = state.board.projects
  if (projects.length === 0) {
    html.push('<div class="empty">还没有项目。<br>在这里点「＋ 新项目」，或让 agent 用 todo_project 创建。</div>')
  } else {
    html.push('<div class="projects">')
    for (const p of projects) {
      const accent = COLOR_HEX[p.color] ?? COLOR_HEX.blue
      const stats = p.stats
      const doneRatio = stats.tasks > 0 ? Math.round((stats.done / stats.tasks) * 100) : 0
      const pathText = p.workspacePath !== null && p.workspacePath !== undefined && p.workspacePath !== '' ? p.workspacePath : ''
      html.push(`<button class="pcard" style="--td-accent:${accent}" data-action="open-project" data-id="${esc(p.id)}">`)
      html.push(`<div class="pname">${esc(p.name)}</div>`)
      html.push(pathText !== '' ? `<div class="ppath" title="${esc(pathText)}">${esc(pathText)}</div>` : '<div class="ppath">&nbsp;</div>')
      html.push(`<div class="prow"><span>任务 ${stats.tasks}</span><span>待办 ${stats.pending}</span><span class="u">紧急 ${stats.urgent}</span></div>`)
      html.push(`<div class="bar"><i style="width:${doneRatio}%"></i></div>`)
      html.push('</button>')
    }
    html.push('</div>')
  }
  html.push('<div class="hintbar">数据与 ZCode 插件同源：agent 的 todo_task / todo_list 操作的就是这份看板。</div>')
  return html.join('')
}

function renderTaskNode(node, tasks) {
  const task = node.task
  const depth = node.depth
  const kids = childrenOf(tasks, task.id)
  const descendants = subtreeOf(tasks, task.id).slice(1)
  const doneKids = descendants.filter((item) => item.task.status === 'done').length
  const collapsed = state.collapsed.has(task.id)
  const isEditing = state.editingTask === task.id
  const html = []
  html.push(`<div class="task${depth > 0 ? ' child' : ''}${task.status === 'done' ? ' done' : ''}">`)
  html.push(`<button class="check" data-action="check-task" data-id="${esc(task.id)}" title="${task.status === 'done' ? '重新打开' : '完成'}"></button>`)
  if (depth > 0) html.push(`<span class="depthlab">第${depth + 1}层</span>`)
  if (isEditing) {
    html.push(`<input id="edit-${esc(task.id)}" class="edit-input" type="text" value="${esc(task.title)}" data-enter="save-edit" data-id="${esc(task.id)}">`)
    html.push(`<button class="tbtn go" data-action="save-edit" data-id="${esc(task.id)}" title="保存">✓</button>`)
  } else {
    html.push(`<span class="ttitle" title="${esc(task.notes !== '' ? task.title + ' — ' + task.notes : task.title)}">${esc(task.title)}${task.notes !== '' ? ` <span class="tmeta">// ${esc(task.notes)}</span>` : ''}</span>`)
  }
  if (!isEditing) {
    html.push(quadSelect(task))
    if (kids.length > 0) {
      html.push(`<span class="badge" data-action="toggle-task" data-id="${esc(task.id)}" title="${collapsed ? '展开子任务' : '收起子任务'}">${doneKids}/${descendants.length}${collapsed ? ' ▸' : ' ▾'}</span>`)
    }
    html.push(`<button class="tbtn" data-action="edit-task" data-id="${esc(task.id)}" title="编辑">✎</button>`)
    html.push(`<button class="tbtn" data-action="branch-task" data-id="${esc(task.id)}" title="添加子任务">⑂</button>`)
    html.push(`<button class="tbtn go" data-action="execute-task" data-id="${esc(task.id)}" title="复制任务清单给 agent">▶</button>`)
    html.push(`<button class="tbtn" data-action="delete-task" data-id="${esc(task.id)}" title="删除（连带子任务）">✕</button>`)
  }
  html.push('</div>')
  if (kids.length > 0 && !collapsed) {
    for (const kid of kids) html.push(renderTaskNode({ task: kid, depth: depth + 1 }, tasks))
  }
  return html.join('')
}

function renderProject() {
  const project = currentProject()
  if (project === null) { goOverview(); return '' }
  const tasks = tasksOf(project.id)
  const roots = tasks.filter((t) => t.parentId === null || !tasks.some((p) => p.id === t.parentId))
  const stats = project.stats
  const doneRatio = stats.tasks > 0 ? Math.round((stats.done / stats.tasks) * 100) : 0
  const accent = COLOR_HEX[project.color] ?? COLOR_HEX.blue
  const html = []
  html.push('<div class="dhead">')
  html.push('<button class="back" data-action="back" title="返回总览">←</button>')
  html.push(`<span class="dcolor" style="--td-accent:${accent}"></span>`)
  if (state.renamingProject) {
    html.push(`<input id="rename-project" type="text" value="${esc(project.name)}" style="flex:1" data-enter="save-rename">`)
    html.push('<button class="mini" data-action="save-rename">保存</button>')
    html.push('<button class="mini" data-action="cancel-rename">取消</button>')
  } else {
    html.push(`<span class="dtitle" data-action="start-rename" title="点击改名">${esc(project.name)}</span>`)
    html.push(`<span class="dcount">${stats.done}/${stats.tasks} 完成</span>`)
    html.push(`<div class="dprog"><i style="width:${doneRatio}%"></i></div>`)
  }
  html.push('</div>')
  let branchNote = ''
  if (state.addParent !== null) {
    const parent = tasks.find((t) => t.id === state.addParent)
    branchNote = `<span class="branchnote">添加到「${esc(parent !== undefined ? parent.title : '…')}」下<button data-action="cancel-branch" title="取消">×</button></span>`
  }
  html.push('<div class="addbar">')
  html.push(branchNote)
  html.push(`<input id="add-input" type="text" placeholder="${state.addParent !== null ? '子任务内容…' : '添加任务，回车快速创建…'}" data-enter="add">`)
  html.push(`<select id="add-quadrant" data-change="add-quadrant">${quadOptions(state.addQuadrant)}</select>`)
  html.push('<button class="addbtn" data-action="add">添加</button>')
  html.push('</div>')
  if (roots.length === 0) {
    html.push('<div class="empty">还没有任务。在上面输入第一条，或让 agent 帮你拆解。</div>')
  } else {
    html.push('<div class="tasks">')
    for (const root of roots) html.push(renderTaskNode({ task: root, depth: 0 }, tasks))
    html.push('</div>')
  }
  return html.join('')
}

function renderTodo() {
  if (state.board === null) return '<div class="empty">读取看板…</div>'
  if (state.todoView.type === 'project') return renderProject()
  const html = []
  html.push('<div class="head">')
  html.push('<h1>' + iconGlyph() + '待办看板</h1>')
  html.push(state.creatingProject
    ? '<span style="display:inline-flex;gap:6px;align-items:center"><input id="new-project-input" type="text" placeholder="项目名称" style="width:150px"><button class="mini" data-action="create-project">创建</button><button class="mini" data-action="cancel-create-project">取消</button></span>'
    : '<button class="mini" data-action="start-create-project">＋ 新项目</button>')
  html.push('</div>')
  html.push(renderOverview())
  return html.join('')
}

function goOverview() {
  state.todoView = { type: 'overview' }
  state.addParent = null
  state.editingTask = null
  state.renamingProject = false
  rememberProject(null)
  render()
}

// ================================================================ quota 视图
function money(amount, currency, fixedDigits) {
  if (amount === undefined || amount === null || isNaN(Number(amount))) return '—'
  const symbol = CURRENCY_SYMBOL[currency] || (currency ? currency + ' ' : '')
  const value = Math.abs(Number(amount))
  const digits = Number.isFinite(fixedDigits) ? fixedDigits : value > 0 && value < 0.01 ? 6 : value < 1 ? 4 : 2
  return symbol + Number(amount).toFixed(digits)
}

function moneyShort(amount, currency) {
  const value = Number(amount)
  if (!isNaN(value) && value > 0 && value < 0.01) return '<' + money(0.01, currency, 2)
  return money(amount, currency, 2)
}

function count(value) {
  if (value === undefined || value === null || isNaN(Number(value))) return '—'
  return Math.round(Number(value)).toLocaleString('en-US')
}

function percentOf(item) {
  if (item.percent !== undefined && item.percent !== null && !isNaN(Number(item.percent))) {
    return Math.min(100, Math.max(0, Number(item.percent)))
  }
  if (item.used === undefined || item.used === null) return null
  if (item.limit !== undefined && Number(item.limit) > 0) {
    return Math.min(100, Math.max(0, (Number(item.used) / Number(item.limit)) * 100))
  }
  return null
}

function barColor(percent) {
  if (percent === null) return 'var(--track)'
  if (percent >= 90) return 'var(--red)'
  if (percent >= 70) return 'var(--orange)'
  return 'var(--accent)'
}

function isNotQueried(account) {
  return account.error !== null && account.error !== undefined && account.error.code === 'not-queried'
}

async function quotaLoadSnapshot() {
  const data = await api().quotaSnapshot()
  if (data !== null && typeof data === 'object' && (Array.isArray(data.known) || Array.isArray(data.accounts))) {
    state.data = data
    if (state.phase !== 'ready') state.phase = 'ready'
    render()
    return true
  }
  return false
}

async function quotaRefreshOne(id) {
  if (typeof id !== 'string' || id === '') return
  state.overrides[id] = { phase: 'loading' }
  render()
  try {
    const account = await api().quotaRefreshOne(id)
    state.overrides[id] = account !== null && typeof account === 'object' && account.id !== undefined
      ? { phase: 'done', account }
      : { phase: 'error', error: '返回体缺少 account' }
  } catch (error) {
    state.overrides[id] = { phase: 'error', error: error.message }
  }
  render()
}

async function quotaRefreshAll() {
  if (state.busyAll) return
  state.busyAll = true
  render()
  try {
    const payload = await api().quotaRefreshAll()
    if (payload !== null && typeof payload === 'object' && Array.isArray(payload.accounts)) {
      state.data = payload
      state.overrides = {}
      state.busyAll = false
      state.phase = 'ready'
    } else {
      state.busyAll = false
      toast('全部查询失败：返回体不完整')
    }
  } catch (error) {
    state.busyAll = false
    toast('全部查询失败：' + error.message)
  }
  render()
}

async function correctSave() {
  const current = state.correct
  if (current === undefined || current === null || current.saving === true) return
  const monthly = Number(current.value)
  if (!Number.isFinite(monthly) || monthly <= 0) {
    state.correct = Object.assign({}, current, { error: '请输入大于 0 的数字' })
    render()
    return
  }
  state.correct = Object.assign({}, current, { saving: true, error: null })
  render()
  try {
    const result = await api().quotaCorrect(current.id, monthly)
    if (result !== null && typeof result === 'object' && result.account) {
      state.overrides[current.id] = { phase: 'done', account: result.account }
    }
    state.correct = null
    toast('月额度已修正（carryOver ' + (result !== null && result.carryOver !== undefined ? result.carryOver : '?') + '）')
  } catch (error) {
    state.correct = Object.assign({}, state.correct, { saving: false, error: error.message })
  }
  render()
}

function renderBalance(balance) {
  if (balance === null || typeof balance !== 'object') return ''
  if (balance.kind === 'prepaid') {
    const parts = []
    if (balance.granted !== undefined) parts.push('赠金 ' + money(balance.granted, balance.currency))
    if (balance.toppedUp !== undefined) parts.push('充值 ' + money(balance.toppedUp, balance.currency))
    const spent = balance.spent === undefined || balance.spent === 0 ? '' : ' · 累计消费 ' + money(balance.spent, balance.currency)
    return '<div class="balance">余额 ' + money(balance.amount, balance.currency)
      + (parts.length > 0 ? '（' + parts.join(' / ') + '）' : '')
      + (balance.available === false ? ' · 余额不足' : ' · 可用') + spent + '</div>'
  }
  if (balance.kind === 'budget') {
    const native = balance.native === undefined
      ? ''
      : '（' + money(balance.native.amount, balance.native.currency) + ' × ' + balance.rate + '）'
    const used = money(balance.amount, balance.currency) + native
    if (balance.unlimited) return '<div class="balance">已用 ' + used + ' · 上限≈无上限</div>'
    const limitText = balance.limit === undefined ? '未设上限' : money(balance.limit, balance.currency)
    const remaining = balance.remaining === undefined ? '' : ' · 剩余 ' + money(balance.remaining, balance.currency)
    const cycle = balance.budgetDuration ? ' · 周期 ' + balance.budgetDuration : ''
    return '<div class="balance">已用 ' + used + ' / 上限 ' + limitText + cycle + remaining + '</div>'
  }
  if (balance.kind === 'credits') {
    return '<div class="balance">信用额度 ' + money(balance.amount, balance.currency)
      + (balance.remaining === undefined ? '' : ' · 剩余 ' + money(balance.remaining, balance.currency)) + '</div>'
  }
  return ''
}

function correctControl(accountId) {
  const c = state.correct
  if (c === null || c === undefined || c.id !== accountId) {
    return `<button type="button" class="link" data-action="correct-open" data-id="${esc(accountId)}" title="把「本月已用」改成台账外的实际值">修正</button>`
  }
  const saving = c.saving === true
  return '<span class="correct">'
    + `<input id="correct-input" type="number" min="0" step="0.01" value="${esc(c.value)}"${saving ? ' disabled' : ''} placeholder="本月已用" title="会按「目标值 − 台账实测」补 carryOver">`
    + `<button type="button" class="btn btnsm"${saving || c.value === '' ? ' disabled' : ''} data-action="correct-save">保存</button>`
    + `<button type="button" class="btn btnsm"${saving ? ' disabled' : ''} data-action="correct-cancel">取消</button>`
    + (c.error ? `<span class="err">${esc(c.error)}</span>` : '')
    + '</span>'
}

function renderWindow(item, accountId) {
  const percent = percentOf(item)
  const limit = Number(item.limit)
  const counts = (typeof item.summary === 'string' && item.summary !== ''
    ? item.summary
    : count(item.used) + ' / ' + count(item.limit) + ' ' + (item.unitLabel || ''))
    + (item.resetAt ? ' · ' + formatReset(item.resetAt) : '')
  const correctable = item.label === '月额度' && Number.isFinite(limit) && limit > 0
  return '<div class="win">'
    + `<span class="winlabel">${esc(item.label || '额度')}</span>`
    + `<div class="track"><div class="fill" style="width:${percent === null ? 0 : percent}%;background:${barColor(percent)}"></div></div>`
    + `<span class="pct">${percent === null ? '—' : Math.round(percent) + '%'}</span>`
    + `<span class="count">${esc(counts)}${correctable ? correctControl(accountId) : ''}</span>`
    + '</div>'
}

function gaugeGlyph() {
  return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 16.5a8 8 0 1116 0"/><path d="M12 16.5l4.2-6.2"/><circle cx="12" cy="16.6" r="1.5" fill="currentColor" stroke="none"/><path d="M3.2 19.7h17.6"/></svg>'
}

function renderAccountCard(account) {
  const mode = MODES[account.mode] || MODES.unknown
  const failed = account.ok !== true
  const notQueried = failed && account.error !== null && account.error !== undefined && account.error.code === 'not-queried'
  const override = state.overrides[account.id]
  const busy = override !== undefined && override !== null && override.phase === 'loading'
  const badgeStyle = busy
    ? 'background:rgba(59,130,246,.12);color:var(--accent)'
    : notQueried
      ? 'background:rgba(154,160,166,.16);color:var(--fg3)'
      : failed
        ? 'background:rgba(229,72,77,.12);color:var(--red)'
        : 'background:' + mode.color + '1f;color:' + mode.color
  const badgeText = busy ? '查询中…' : notQueried ? '未查询' : failed ? '查询失败' : mode.label
  const html = []
  html.push(`<div class="qcard${failed && !notQueried ? ' fail' : ''}">`)
  html.push('<div class="chead">')
  html.push(`<span class="cname">${esc(account.label || account.id)}</span>`)
  html.push(`<span class="badge2" style="${badgeStyle}">${badgeText}</span>`)
  if (!failed && !busy && account.confidence) {
    html.push(`<span class="conf" title="模式识别置信度：${Math.round(account.confidence * 100)}%">${Math.round(account.confidence * 100)}%</span>`)
  }
  if (account.cached && !failed && !busy) html.push('<span class="conf">缓存</span>')
  html.push('<span class="spacer"></span>')
  if (account.usageUrl) {
    html.push(`<button type="button" class="link" data-action="open-url" data-url="${esc(account.usageUrl)}" title="${esc(account.usageUrl)}">详情 ↗</button>`)
  }
  if (!failed && !busy) {
    html.push(`<button type="button" class="iconbtn" data-action="refresh-one" data-id="${esc(account.id)}" title="重新查询">↻</button>`)
  }
  html.push('</div>')
  html.push(`<div class="meta">${esc(account.type)}${account.owner ? ' · ' + esc(account.owner) : ''}</div>`)
  if (busy) {
    html.push('<div class="plan" style="color:var(--fg3)">正在查询…</div>')
  } else if (failed) {
    const message = override !== undefined && override !== null && override.phase === 'error'
      ? override.error
      : (account.error !== null && account.error !== undefined && account.error.message ? account.error.message : '查询失败')
    html.push(`<div class="failrow"><span>✗ ${esc(message)}</span><button type="button" class="btn btnsm" data-action="refresh-one" data-id="${esc(account.id)}">重试</button></div>`)
  } else {
    const plan = account.plan
    if (plan !== null && plan !== undefined) {
      const detail = [plan.tier, plan.cycle, plan.renewAt ? plan.renewAt + ' 续订' : null].filter((item) => typeof item === 'string' && item !== '').join(' · ')
      html.push(`<div class="plan">套餐 ${esc(plan.name || '未知')}${detail ? '（' + esc(detail) + '）' : ''}</div>`)
    }
    html.push(renderBalance(account.balance))
    for (const win of account.windows || []) html.push(renderWindow(win, account.id))
    const credits = account.credits || []
    if (credits.length > 0) {
      const dates = credits.map((credit) => {
        if (!credit.expiresAt) return '长期'
        const date = new Date(credit.expiresAt)
        return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
      })
      html.push(`<div class="credits">重置卡 ${credits.length} 张 · 到期 ${dates.join(' / ')}</div>`)
    }
  }
  const warnings = account.warnings || []
  for (let i = 0; i < Math.min(warnings.length, 3); i++) html.push(`<div class="warn">⚠ ${esc(warnings[i])}</div>`)
  html.push('</div>')
  return html.join('')
}

function renderQuota() {
  const html = []
  html.push('<div class="head">')
  html.push(`<h1>${gaugeGlyph()}AI 额度</h1>`)
  html.push('<div class="actions" style="display:flex;align-items:center;gap:10px">')
  if (state.data !== null && state.data.generatedAt) {
    html.push(`<span class="lastq">上次查询 ${formatClock(state.data.generatedAt)}</span>`)
  }
  html.push(`<button type="button" class="btn"${state.busyAll ? ' disabled' : ''} data-action="refresh-all">${state.busyAll ? '查询中…' : '全部查询'}</button>`)
  html.push('</div></div>')
  if (state.phase === 'error' && state.data === null) {
    html.push(`<div class="error"><span>${esc(state.error)}</span><button type="button" class="btn btnsm" data-action="refresh-all">重试</button></div>`)
    return html.join('')
  }
  if (state.data === null) {
    html.push('<div class="sub">读取上次结果…</div>')
    return html.join('')
  }
  const known = Array.isArray(state.data.known) ? state.data.known : []
  const savedAccounts = Array.isArray(state.data.accounts) ? state.data.accounts : []
  const savedById = {}
  for (const account of savedAccounts) savedById[account.id] = account
  const accounts = known.length > 0
    ? known.map((item) => {
      const base = savedById[item.id] !== undefined ? savedById[item.id] : {
        id: item.id, label: item.label, type: item.type, ok: false, mode: 'unknown', confidence: 0,
        balance: null, windows: [], plan: null, credits: [], warnings: [],
        error: { code: 'not-queried', message: '还没查询过，点右侧 ↻' },
      }
      const override = state.overrides[item.id]
      if (override === undefined || override === null) return base
      if (override.phase === 'done') return override.account
      if (override.phase === 'error') {
        return Object.assign({}, base, {
          ok: false, mode: 'unknown', balance: null, windows: [], plan: null, cached: false,
          error: { code: 'retry-failed', message: override.error },
        })
      }
      return base
    })
    : savedAccounts
  const okCount = accounts.filter((a) => a.ok).length
  const notQueriedCount = accounts.filter(isNotQueried).length
  const failedCount = accounts.filter((a) => !a.ok && !isNotQueried(a)).length
  html.push('<div class="sub">')
  if (accounts.length === 0) {
    html.push('还没有查询结果，点右上角「全部查询」')
  } else {
    html.push(`${okCount}/${accounts.length} 个 provider 可用`
      + (failedCount > 0 ? ` · ${failedCount} 失败可重试` : '')
      + (notQueriedCount > 0 ? ` · ${notQueriedCount} 需手动查询` : ''))
  }
  html.push('</div>')
  if (accounts.length === 0) {
    html.push('<div class="empty">还没有查询过。点右上角「全部查询」；结果会存下来，下次直接显示。<br>agent 那边说「看看我的额度」也能查，数据互通。</div>')
  }
  for (const account of accounts) html.push(renderAccountCard(account))
  html.push('<div class="hintbar">数据与 ZCode 插件同源：agent 的 quota_report / quota_correct_monthly 操作同一份快照与覆盖项。</div>')
  return html.join('')
}

// ================================================================ render
function render() {
  const saved = preserveFocus()
  document.getElementById('app').innerHTML = state.view === 'quota' ? renderQuota() : renderTodo()
  restoreFocus(saved)
}

// ================================================================ 轮询
async function pollTodo() {
  if (state.view !== 'todo') return
  try {
    const wire = await api().todoRead()
    if (wire !== null && typeof wire === 'object' && Array.isArray(wire.projects)) {
      const changed = state.board === null || wire.version !== state.board.version
      if (changed) {
        const first = state.board === null
        state.board = wire
        if (first) restoreProject()
        render()
      }
    }
  } catch (error) { /* 下个周期再试 */ }
}

async function pollQuota() {
  if (state.view !== 'quota' || state.busyAll) return
  try {
    const data = await api().quotaSnapshot()
    const changed = data !== null && typeof data === 'object' && data.generatedAt !== (state.data !== null ? state.data.generatedAt : undefined)
    if (changed) {
      state.data = data
      if (state.phase !== 'ready') state.phase = 'ready'
      render()
    }
  } catch (error) { /* 下个周期再试 */ }
}

setInterval(() => { pollTodo() }, 2500)
setInterval(() => { pollQuota() }, 30000)

// ================================================================ 事件
document.getElementById('app').addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]')
  if (target === null) return
  const action = target.getAttribute('data-action')
  const id = target.getAttribute('data-id')
  switch (action) {
    case 'open-project':
      state.todoView = { type: 'project', id }
      state.addParent = null
      state.editingTask = null
      state.renamingProject = false
      rememberProject(id)
      render()
      break
    case 'back':
      goOverview()
      break
    case 'start-create-project': state.creatingProject = true; render(); focusEl('new-project-input'); break
    case 'cancel-create-project': state.creatingProject = false; render(); break
    case 'create-project': createProjectFromInput(); break
    case 'start-rename': state.renamingProject = true; render(); break
    case 'save-rename': saveRename(); break
    case 'cancel-rename': state.renamingProject = false; render(); break
    case 'check-task': {
      const task = state.board.tasks.find((t) => t.id === id)
      if (task !== undefined) mutate([{ op: 'task.update', task: id, status: task.status === 'done' ? 'pending' : 'done' }])
      break
    }
    case 'toggle-task':
      if (state.collapsed.has(id)) state.collapsed.delete(id)
      else state.collapsed.add(id)
      render()
      break
    case 'edit-task': state.editingTask = id; render(); break
    case 'save-edit': saveEdit(id); break
    case 'branch-task': state.addParent = id; render(); focusEl('add-input'); break
    case 'cancel-branch': state.addParent = null; render(); break
    case 'add': addTask(); break
    case 'execute-task': executeTask(id); break
    case 'delete-task': {
      if (window.confirm !== undefined && !window.confirm('删除这条任务？它的子任务会一并删除。')) return
      mutate([{ op: 'task.remove', task: id }])
      break
    }
    case 'refresh-all':
      if (state.data === null && state.view === 'quota') { bootQuota(); return }
      quotaRefreshAll()
      break
    case 'refresh-one': quotaRefreshOne(id); break
    case 'open-url': openExternal(target.getAttribute('data-url')); break
    case 'correct-open': state.correct = { id, value: '', saving: false, error: null }; render(); break
    case 'correct-save': correctSave(); break
    case 'correct-cancel':
      if (state.correct !== null && state.correct !== undefined && state.correct.saving === true) return
      state.correct = null
      render()
      break
  }
})

document.getElementById('app').addEventListener('change', (event) => {
  const target = event.target
  const kind = target.getAttribute ? target.getAttribute('data-change') : null
  if (kind === 'quadrant') {
    mutate([{ op: 'task.update', task: target.getAttribute('data-id'), quadrant: target.value }])
  } else if (kind === 'add-quadrant') {
    state.addQuadrant = target.value
  }
})

document.getElementById('app').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return
  const target = event.target
  const action = target.getAttribute ? target.getAttribute('data-enter') : null
  if (action === 'add') addTask()
  else if (action === 'save-edit') saveEdit(target.getAttribute('data-id'))
  else if (action === 'save-rename') saveRename()
  else if (target.id === 'new-project-input') createProjectFromInput()
  else if (target.id === 'correct-input') correctSave()
})

document.getElementById('app').addEventListener('input', (event) => {
  if (event.target.id === 'correct-input' && state.correct !== null && state.correct !== undefined) {
    state.correct.value = event.target.value
    if (state.correct.error !== null && state.correct.error !== undefined) {
      state.correct.error = null
      render()
    }
  }
})

async function createProjectFromInput() {
  const input = document.getElementById('new-project-input')
  const name = (input !== null ? input.value : '').trim()
  if (name === '') return
  state.creatingProject = false
  try {
    const result = await api().todoMutate([{ op: 'project.create', name }])
    if (result !== null && typeof result === 'object' && result.board !== undefined) {
      state.board = result.board
      const step = result.results !== undefined && result.results.length > 0 ? result.results[0] : null
      if (step !== null && step.project !== undefined) {
        state.todoView = { type: 'project', id: step.project.id }
        rememberProject(step.project.id)
      }
      render()
    }
  } catch (error) {
    toast(error.message)
  }
}

async function saveEdit(taskId) {
  const input = document.getElementById('edit-' + taskId)
  const title = (input !== null ? input.value : '').trim()
  state.editingTask = null
  if (title === '') { render(); return }
  await mutate([{ op: 'task.update', task: taskId, title }])
}

async function saveRename() {
  const input = document.getElementById('rename-project')
  const name = (input !== null ? input.value : '').trim()
  const project = currentProject()
  state.renamingProject = false
  if (name === '' || project === null || name === project.name) { render(); return }
  await mutate([{ op: 'project.update', project: project.id, name }])
}

// ================================================================ 启动
function switchView(view) {
  state.view = view
  renderTabs()
  render()
  if (view === 'todo') pollTodo()
  else if (state.data === null) bootQuota()
  else pollQuota()
}

function renderTabs() {
  const tabs = document.getElementById('tabs')
  if (tabs === null) return
  tabs.innerHTML = `<button class="tab${state.view === 'todo' ? ' active' : ''}" data-view="todo">待办看板</button>`
    + `<button class="tab${state.view === 'quota' ? ' active' : ''}" data-view="quota">AI 额度</button>`
}

document.getElementById('tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('[data-view]')
  if (tab !== null) switchView(tab.getAttribute('data-view'))
})

async function bootQuota() {
  state.phase = 'loading'
  state.error = null
  if (state.view === 'quota') render()
  try {
    await quotaLoadSnapshot()
  } catch (error) {
    state.phase = 'error'
    state.error = error.message
    if (state.view === 'quota') render()
  }
}

function syncTheme() {
  try { applyTheme(window.utools !== undefined && window.utools.isDarkColors() ? 'dark' : 'light') } catch (e) { applyTheme('light') }
}

async function boot() {
  syncTheme()
  renderTabs()
  if (!api()) {
    document.getElementById('app').innerHTML = '<div class="error"><span>preload 未注入 window.zcode，请检查 plugin.json 与 preload.js 是否完整打包。</span></div>'
    return
  }
  render()
  if (window.utools !== undefined && typeof window.utools.onPluginEnter === 'function') {
    window.utools.onPluginEnter(({ code }) => {
      syncTheme()
      switchView(code === 'quota' ? 'quota' : 'todo')
    })
  }
  await pollTodo()
  await bootQuota()
}

boot()
