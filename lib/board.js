/**
 * zcode-todo — 看板数据模型（纯函数，无 IO；从 dsh-todo 移植）
 *
 * 结构：
 *   board = { schema, version, updatedAt, projects: [Project], tasks: [Task], suppressedWorkspaces }
 *   Project = { id, name, color, status, order, description, workspacePath, workspaceTitle, nameAuto, createdAt, updatedAt }
 *   Task    = { id, projectId, parentId, title, quadrant, status, notes, source, createdAt, updatedAt, doneAt }
 *
 * 任务树：parentId 指向同项目的一条任务，最多 MAX_DEPTH=10 层；
 * 只有顶层任务的 total/待办/紧急计入项目统计，子任务挂在父任务卡片里逐层展开。
 *
 * 任务优先级用四象限（艾森豪威尔矩阵）：
 *   now   紧急·重要     → 立即处理（红）
 *   quick 紧急·不重要   → 快速安排（橙）
 *   plan  重要·不紧急   → 计划推进（蓝）
 *   later 不紧急·不重要 → 可稍后（灰）
 *
 * 与 DSH 版的差异：没有工作区注册表的全量同步，只有 syncCurrentProject——
 * 只保证「当前项目目录」有一个绑定项目，绝不解绑其他项目；
 * 用户手动删掉的目录留墓碑（suppressedWorkspaces），不再自动重建。
 *
 * 所有写操作都是「传入 board，返回新 board」，方便离线单测与幂等重放。
 */

/** 当前数据文件结构版本。 */
const SCHEMA = 5

/** 项目卡片可用的强调色。 */
const COLORS = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan', 'gray']

/** 项目状态：进行中 / 已完成 / 已归档（归档后不计入总览）。 */
const PROJECT_STATUSES = ['active', 'done', 'archived']

/** 任务状态。 */
const TASK_STATUSES = ['pending', 'done']

/** 四象限：键名同时也是 `todo_task` 的枚举值。 */
const QUADRANTS = ['now', 'quick', 'plan', 'later']

/** 每个象限的展示文案与建议动作。 */
const QUADRANT_META = Object.freeze({
  now: { label: '紧急·重要', action: '立即处理', color: 'red' },
  quick: { label: '紧急·不重要', action: '快速安排', color: 'orange' },
  plan: { label: '重要·不紧急', action: '计划推进', color: 'blue' },
  later: { label: '不紧急·不重要', action: '可稍后', color: 'gray' },
})

const LEGACY_PRIORITY = { urgent: 'now', normal: 'later' }

const MAX_NAME = 80
const MAX_TITLE = 200
const MAX_NOTES = 2000

/** 业务错误：带稳定的 code，宿主/工具层统一转成可读文本。 */
class BoardError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'BoardError'
    this.code = code
    this.details = details
  }
}

/** 生成短 id：前缀 + 时间戳 + 随机串。 */
function newId(prefix) {
  const stamp = Date.now().toString(36)
  const random = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${stamp}${random}`
}

/** 空看板。 */
function emptyBoard(now = Date.now()) {
  return {
    schema: SCHEMA,
    version: 0,
    updatedAt: new Date(now).toISOString(),
    projects: [],
    tasks: [],
    // 用户手动删掉的「工作区项目」：记下来，同步时不再自动建回来。
    suppressedWorkspaces: [],
  }
}

/** 清洗文本：去控制字符、折叠空白、限长。 */
function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 四象限是否属于「紧急」轴（now + quick）。 */
function isUrgent(task) {
  return task.quadrant === 'now' || task.quadrant === 'quick'
}

/** 任务树最大层级（根 = 1）。超过就拒绝，避免出现病态深度。 */
const MAX_DEPTH = 10

/** 某任务的直接子任务。 */
function childrenOf(tasks, id) {
  return tasks.filter((task) => task.parentId === id)
}

/** 从根到父任务的祖先链（不含自身，先根后叶）；断链时截断。 */
function ancestorsOf(tasks, id) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const chain = []
  let current = byId.get(id)
  if (current === undefined) return chain
  const seen = new Set([id])
  for (let guard = 0; guard <= MAX_DEPTH + 2; guard++) {
    const parentId = current.parentId
    if (parentId === null || parentId === undefined || seen.has(parentId)) break
    const parent = byId.get(parentId)
    if (parent === undefined) break
    chain.unshift(parent)
    seen.add(parent.id)
    current = parent
  }
  return chain
}

/** 任务层级：根任务 = 1。 */
function depthOf(tasks, id) {
  return ancestorsOf(tasks, id).length + 1
}

/** 子树（含自身）深度优先展开：[{ task, depth }]，自身 depth = 0。 */
function subtreeOf(tasks, id) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const byParent = new Map()
  for (const task of tasks) {
    const key = task.parentId ?? null
    if (!byParent.has(key)) byParent.set(key, [])
    byParent.get(key).push(task)
  }
  const out = []
  const seen = new Set()
  const walk = (task, depth) => {
    if (seen.has(task.id)) return
    seen.add(task.id)
    out.push({ task, depth })
    for (const child of byParent.get(task.id) ?? []) walk(child, depth + 1)
  }
  const root = byId.get(id)
  if (root !== undefined) walk(root, 0)
  return out
}

/** 子树里的任务 id 集合（含自身）。 */
function subtreeIds(tasks, id) {
  return new Set(subtreeOf(tasks, id).map((item) => item.task.id))
}

/** 校验「把 child 挂到 parent 下」是否合法，返回要写入的 parentId。 */
function attachParent(tasks, child, parent) {
  if (parent.id === child.id) throw new BoardError('TASK_CYCLE', '任务不能成为自己的父任务')
  if (parent.projectId !== child.projectId) {
    throw new BoardError('PARENT_PROJECT_MISMATCH', `父任务「${parent.title}」和子任务不在同一个项目里`)
  }
  if (subtreeIds(tasks, child.id).has(parent.id)) {
    throw new BoardError('TASK_CYCLE', `不能把「${child.title}」挪到它自己的子任务「${parent.title}」下面`)
  }
  const height = Math.max(...subtreeOf(tasks, child.id).map((item) => item.depth), 0)
  if (depthOf(tasks, parent.id) + 1 + height > MAX_DEPTH) {
    throw new BoardError('TASK_TOO_DEEP', `层级会超过 ${MAX_DEPTH} 层`)
  }
  return parent.id
}

/** 归一化象限：兼容旧数据的 urgent / normal。 */
function normalizeQuadrant(value, fallback = 'later') {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (QUADRANTS.includes(text)) return text
  if (LEGACY_PRIORITY[text] !== undefined) return LEGACY_PRIORITY[text]
  return fallback
}

/** 象限标签，工具与 UI 共用。 */
function quadrantLabel(value) {
  const meta = QUADRANT_META[normalizeQuadrant(value)]
  return meta === undefined ? QUADRANT_META.later.label : meta.label
}

function requireText(value, code, label, max) {
  const text = cleanText(value)
  if (text === '') throw new BoardError(code, `${label}不能为空`)
  if (text.length > max) throw new BoardError(code, `${label}过长（最多 ${max} 字符）`)
  return text
}

function asEnum(value, allowed, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (!allowed.includes(text)) {
    throw new BoardError('INVALID_VALUE', `${label}只能是 ${allowed.join(' / ')}`)
  }
  return text
}

/** 老数据/手改文件的兜底规范化，保证下游永远拿到完整字段。 */
function normalizeBoard(raw, now = Date.now()) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const iso = new Date(now).toISOString()
  const board = emptyBoard(now)
  board.version = Number.isFinite(Number(source.version)) ? Math.max(0, Math.trunc(Number(source.version))) : 0
  board.updatedAt = typeof source.updatedAt === 'string' ? source.updatedAt : iso
  if (Array.isArray(source.projects)) {
    board.projects = source.projects
      .filter((p) => p !== null && typeof p === 'object')
      .map((p, index) => ({
        id: typeof p.id === 'string' && p.id !== '' ? p.id : newId('p'),
        name: cleanText(p.name) || `项目 ${index + 1}`,
        color: COLORS.includes(p.color) ? p.color : 'blue',
        status: PROJECT_STATUSES.includes(p.status) ? p.status : 'active',
        order: Number.isFinite(Number(p.order)) ? Number(p.order) : index,
        description: cleanText(p.description || ''),
        // DSH 迁移来的数据带 workspaceId，保留字段但 ZCode 版只按路径认绑定。
        workspaceId: typeof p.workspaceId === 'string' && p.workspaceId !== '' ? p.workspaceId : null,
        workspacePath: typeof p.workspacePath === 'string' && p.workspacePath !== '' ? p.workspacePath : null,
        workspaceTitle: typeof p.workspaceTitle === 'string' && p.workspaceTitle !== '' ? p.workspaceTitle : null,
        // 名字是不是自动生成的：自动名会跟着目录改名，用户改过的就不动。
        nameAuto: typeof p.nameAuto === 'boolean'
          ? p.nameAuto
          : (typeof p.workspaceTitle === 'string' && p.workspaceTitle !== ''
            && (cleanText(p.name) === cleanText(p.workspaceTitle) || cleanText(p.name).startsWith(`${cleanText(p.workspaceTitle)}（`))),
        createdAt: typeof p.createdAt === 'string' ? p.createdAt : iso,
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : iso,
      }))
  }
  if (Array.isArray(source.suppressedWorkspaces)) {
    board.suppressedWorkspaces = source.suppressedWorkspaces
      .map((item) => {
        if (typeof item === 'string') return { path: item, key: pathKey(item), at: iso }
        if (item === null || typeof item !== 'object') return null
        const path = cleanText(item.path ?? '')
        const key = typeof item.key === 'string' && item.key !== '' ? item.key : pathKey(path)
        return { path, key, at: typeof item.at === 'string' ? item.at : iso }
      })
      .filter((item) => item !== null && item.key !== '')
  }
  if (Array.isArray(source.tasks)) {
    const projectIds = new Set(board.projects.map((p) => p.id))
    const mapped = source.tasks
      .filter((t) => t !== null && typeof t === 'object' && projectIds.has(t.projectId))
      .map((t) => ({
        id: typeof t.id === 'string' && t.id !== '' ? t.id : newId('t'),
        projectId: t.projectId,
        parentId: typeof t.parentId === 'string' && t.parentId !== '' ? t.parentId : null,
        title: cleanText(t.title) || '未命名任务',
        quadrant: normalizeQuadrant(t.quadrant ?? t.priority),
        status: TASK_STATUSES.includes(t.status) ? t.status : 'pending',
        notes: cleanText(t.notes || ''),
        source: typeof t.source === 'string' && t.source !== '' ? t.source : 'ui',
        createdAt: typeof t.createdAt === 'string' ? t.createdAt : iso,
        updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : iso,
        doneAt: typeof t.doneAt === 'string' && t.doneAt !== '' ? t.doneAt : null,
      }))
    // 父子关系：父任务必须存在、同项目、不成环、不超深；坏链降级为顶层任务。
    const byId = new Map(mapped.map((task) => [task.id, task]))
    for (const task of mapped) {
      if (task.parentId === null) continue
      const parent = byId.get(task.parentId)
      if (parent === undefined || parent.projectId !== task.projectId || parent.id === task.id) {
        task.parentId = null
        continue
      }
      let broken = false
      let cursorTask = parent
      const seen = new Set([task.id])
      for (let guard = 0; guard <= MAX_DEPTH; guard++) {
        if (seen.has(cursorTask.id)) {
          broken = true
          break
        }
        seen.add(cursorTask.id)
        if (cursorTask.parentId === null) break
        const up = byId.get(cursorTask.parentId)
        if (up === undefined) break
        cursorTask = up
      }
      if (broken || seen.size - 1 > MAX_DEPTH) task.parentId = null
    }
    board.tasks = mapped
  }
  return board
}

/** 路径归一化：统一分隔符、去掉尾部分隔符、忽略大小写（Windows 常见）。 */
function pathKey(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/')
  return text.replace(/\/+$/, '').toLowerCase()
}

/** 路径最后一段。 */
function baseName(path) {
  const text = String(path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const index = text.lastIndexOf('/')
  return index < 0 ? text : text.slice(index + 1)
}

/** 项目绑定的目录展示名（没有绑定时返回 null）。 */
function projectWorkspaceLabel(project) {
  if (typeof project?.workspaceTitle === 'string' && project.workspaceTitle !== '') return project.workspaceTitle
  if (typeof project?.workspacePath === 'string' && project.workspacePath !== '') return baseName(project.workspacePath)
  return null
}

/** 同名的目录已经存在项目时，用上级目录（还不够就整条路径）把名字区分开。 */
function uniqueProjectName(projects, title, path) {
  const taken = (name) => projects.some((item) => cleanText(item.name).toLowerCase() === cleanText(name).toLowerCase())
  const segments = String(path).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  const parents = segments.slice(0, -1)
  const candidates = [title]
  for (let depth = 1; depth <= Math.min(parents.length, 3); depth++) {
    candidates.push(`${title}（${parents.slice(-depth).join('/')}）`)
  }
  candidates.push(`${title}（${path}）`)
  for (const candidate of candidates) {
    if (!taken(candidate)) return candidate.slice(0, MAX_NAME)
  }
  let index = 2
  while (taken(`${title} #${index}`)) index++
  return `${title} #${index}`.slice(0, MAX_NAME)
}

/**
 * 只同步「当前项目目录」：保证这个目录有一个绑定项目，别的项目一概不动。
 *
 * - 按 pathKey 归一化匹配（大小写、分隔符差异都算同一路径）；
 * - 找不到绑定项目且没被手动删除 → 新建（重名时用上级目录消歧）；
 * - 用户手动删过（suppressedWorkspaces 墓碑）→ 不再自动重建；
 * - 目录名变了：自动起的名字跟着改（用户自己改过名就不动）。
 *
 * @returns {{board, changed: boolean, project: object|null, created: object|null}}
 */
function syncCurrentProject(board, workspace, meta = {}) {
  const path = workspace !== null && typeof workspace === 'object' ? cleanText(workspace.path) : ''
  if (path === '') return { board, changed: false, project: null, created: null }
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const title = cleanText(workspace.title) || baseName(path) || '工作区'
  const key = pathKey(path)
  const projects = board.projects.map((project) => ({ ...project }))
  const suppressed = new Map(
    (Array.isArray(board.suppressedWorkspaces) ? board.suppressedWorkspaces : []).map((item) => [item.key, item]),
  )

  let project = projects.find((item) => item.workspacePath !== null && pathKey(item.workspacePath) === key)
  if (project === undefined) {
    // 用户手动删过这个目录的项目：不再自动建回来。
    if (suppressed.has(key)) return { board, changed: false, project: null, created: null }
    const nameTaken = projects.some((item) => cleanText(item.name).toLowerCase() === cleanText(title).toLowerCase())
    const fresh = {
      id: newId('p'),
      name: nameTaken ? uniqueProjectName(projects, title, path) : title,
      color: COLORS[projects.length % COLORS.length],
      status: 'active',
      order: projects.reduce((max, item) => Math.max(max, item.order), -1) + 1,
      description: '',
      workspaceId: null,
      workspacePath: path,
      workspaceTitle: title,
      nameAuto: true,
      createdAt: now,
      updatedAt: now,
    }
    projects.push(fresh)
    suppressed.delete(key)
    return {
      board: { ...board, projects, suppressedWorkspaces: [...suppressed.values()], updatedAt: now },
      changed: true,
      project: fresh,
      created: fresh,
    }
  }

  let dirty = false
  // 重新占用这个路径：清掉墓碑。
  if (suppressed.has(key)) {
    suppressed.delete(key)
    dirty = true
  }
  if (project.workspaceTitle !== title) {
    project.workspaceTitle = title
    dirty = true
  }
  // 名字跟随：只有「同步自动起的 Plain 名字」才跟着目录名改；
  // 用户改过的（nameAuto=false）和带消歧后缀的（foo（bar））都不动。
  if (
    project.nameAuto === true
    && cleanText(project.name) !== title
    && !cleanText(project.name).startsWith(`${title}（`)
    && !projects.some((item) => item.id !== project.id && cleanText(item.name).toLowerCase() === title.toLowerCase())
  ) {
    project.name = title.slice(0, MAX_NAME)
    dirty = true
  }
  if (!dirty) return { board, changed: false, project, created: null }
  project.updatedAt = now
  return {
    board: { ...board, projects, suppressedWorkspaces: [...suppressed.values()], updatedAt: now },
    changed: true,
    project,
    created: null,
  }
}

/**
 * 给任务操作找默认项目：不传 project 时按当前目录匹配（最长路径前缀），
 * 其次唯一项目，否则报错列出候选。
 *
 * @returns {object} 项目
 * @throws BoardError PROJECT_REQUIRED / PROJECT_AMBIGUOUS
 */
function resolveDefaultProject(board, cwd) {
  const visible = visibleProjects(board)
  if (visible.length === 1) return visible[0]
  const key = pathKey(cwd)
  if (key !== '') {
    const matches = visible
      .filter((project) => {
        const bound = project.workspacePath !== null && typeof project.workspacePath === 'string'
          ? pathKey(project.workspacePath)
          : null
        return bound !== null && (key === bound || key.startsWith(`${bound}/`))
      })
      .sort((a, b) => pathKey(b.workspacePath).length - pathKey(a.workspacePath).length)
    if (matches.length > 0) return matches[0]
  }
  throw new BoardError(
    'PROJECT_REQUIRED',
    visible.length === 0
      ? '看板还没有项目：先 todo_project create 建一个，或换到绑定了项目的目录里再操作'
      : `当前目录没有绑定项目，且看板有 ${visible.length} 个项目。请指定 project（id 或名称）：${visible
        .slice(0, 8)
        .map((project) => `${project.name}(${project.id})`)
        .join('；')}`,
    { candidates: visible.slice(0, 20).map((project) => ({ id: project.id, label: `${project.name}(${project.id})` })) },
  )
}

/** 参与总览的项目（未归档）。 */
function visibleProjects(board) {
  return board.projects.filter((p) => p.status !== 'archived')
}

/** 某项目的任务。 */
function tasksOf(board, projectId) {
  return board.tasks.filter((t) => t.projectId === projectId)
}

/** 汇总数字：项目 / 总任务 / 待办 / 紧急（紧急 = 紧急轴上的未完成顶层任务）。 */
function summarize(board) {
  const projects = visibleProjects(board)
  const ids = new Set(projects.map((p) => p.id))
  const tasks = board.tasks.filter((t) => ids.has(t.projectId) && t.parentId === null)
  const pending = tasks.filter((t) => t.status !== 'done')
  return {
    projects: projects.length,
    tasks: tasks.length,
    pending: pending.length,
    urgent: pending.filter(isUrgent).length,
  }
}

/** 单项目统计。 */
function projectStats(board, projectId) {
  const tasks = tasksOf(board, projectId).filter((t) => t.parentId === null)
  const pending = tasks.filter((t) => t.status !== 'done')
  return {
    tasks: tasks.length,
    pending: pending.length,
    urgent: pending.filter(isUrgent).length,
    done: tasks.length - pending.length,
  }
}

/** 精确 / 唯一子串匹配通用器。 */
function matchOne(items, query, code, label, describe) {
  const needle = cleanText(query).toLowerCase()
  if (needle === '') throw new BoardError(code, `请提供${label}`)
  const byId = items.find((item) => item.id === query)
  if (byId !== undefined) return byId
  const exact = items.filter((item) => item.name !== undefined
    ? cleanText(item.name).toLowerCase() === needle
    : cleanText(item.title).toLowerCase() === needle)
  if (exact.length === 1) return exact[0]
  const partial = items.filter((item) => (item.name !== undefined ? item.name : item.title).toLowerCase().includes(needle))
  if (partial.length === 1) return partial[0]
  if (partial.length === 0) throw new BoardError(`${code}_NOT_FOUND`, `找不到${label}「${cleanText(query)}」`)
  throw new BoardError(
    `${code}_AMBIGUOUS`,
    `${label}「${cleanText(query)}」匹配到 ${partial.length} 个，请写得更具体或直接用 id：${partial
      .slice(0, 6)
      .map(describe)
      .join('；')}`,
    { candidates: partial.slice(0, 20).map((item) => ({ id: item.id, label: describe(item) })) },
  )
}

const describeProject = (p) => `${p.name}(${p.id})`
const describeTask = (t) => `${t.title}(${t.id})`

/** 按名称或 id 找项目。 */
function resolveProject(board, query) {
  return matchOne(board.projects, query, 'PROJECT', '项目', describeProject)
}

/** 按名称或 id 找任务，可选限定项目。 */
function resolveTask(board, query, projectId) {
  const pool = projectId === undefined ? board.tasks : board.tasks.filter((t) => t.projectId === projectId)
  return matchOne(pool, query, 'TASK', '任务', describeTask)
}

/** 新建项目。同名项目拒绝，避免 Agent 重复建。 */
function createProject(board, input, meta = {}) {
  const name = requireText(input?.name, 'INVALID_PROJECT_NAME', '项目名称', MAX_NAME)
  const existing = board.projects.find((p) => cleanText(p.name).toLowerCase() === name.toLowerCase())
  if (existing !== undefined) throw new BoardError('PROJECT_EXISTS', `项目「${name}」已存在（${existing.id}）`)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const workspacePath = typeof input?.workspacePath === 'string' && cleanText(input.workspacePath) !== ''
    ? cleanText(input.workspacePath)
    : null
  const project = {
    id: newId('p'),
    name,
    color: COLORS.includes(input?.color) ? input.color : COLORS[board.projects.length % COLORS.length],
    status: 'active',
    order: board.projects.reduce((max, p) => Math.max(max, p.order), -1) + 1,
    description: cleanText(input?.description || ''),
    workspaceId: null,
    workspacePath,
    workspaceTitle: typeof input?.workspaceTitle === 'string' && cleanText(input.workspaceTitle) !== ''
      ? cleanText(input.workspaceTitle)
      : null,
    nameAuto: input?.nameAuto === true,
    createdAt: now,
    updatedAt: now,
  }
  return {
    board: { ...board, projects: board.projects.concat(project), updatedAt: now },
    project,
  }
}

/** 改项目字段（name / description / color / status / order / 目录绑定）。 */
function updateProject(board, input, meta = {}) {
  const project = resolveProject(board, input?.project)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const next = { ...project, updatedAt: now }
  if (input.name !== undefined) {
    next.name = requireText(input.name, 'INVALID_PROJECT_NAME', '项目名称', MAX_NAME)
    next.nameAuto = false // 用户自己起的名字，之后同步不再跟着目录改名
  }
  if (input.description !== undefined) next.description = cleanText(input.description).slice(0, MAX_NOTES)
  if (input.color !== undefined) {
    if (!COLORS.includes(input.color)) throw new BoardError('INVALID_VALUE', `颜色只能是 ${COLORS.join(' / ')}`)
    next.color = input.color
  }
  if (input.status !== undefined) next.status = asEnum(input.status, PROJECT_STATUSES, 'active', '项目状态')
  if (input.order !== undefined && Number.isFinite(Number(input.order))) next.order = Math.trunc(Number(input.order))
  if (input.workspacePath !== undefined) {
    next.workspacePath = typeof input.workspacePath === 'string' && cleanText(input.workspacePath) !== ''
      ? cleanText(input.workspacePath)
      : null
  }
  if (input.workspaceTitle !== undefined) {
    next.workspaceTitle = typeof input.workspaceTitle === 'string' && cleanText(input.workspaceTitle) !== ''
      ? cleanText(input.workspaceTitle)
      : null
  }
  // 绑定/改绑目录时顺手清掉这个路径的墓碑（用户显式要回来）。
  const boundPath = typeof next.workspacePath === 'string' && next.workspacePath !== '' ? pathKey(next.workspacePath) : null
  const suppressed = Array.isArray(board.suppressedWorkspaces)
    ? board.suppressedWorkspaces.filter((item) => boundPath === null || item.key !== boundPath)
    : []
  return {
    board: {
      ...board,
      projects: board.projects.map((p) => (p.id === project.id ? next : p)),
      suppressedWorkspaces: suppressed,
      updatedAt: now,
    },
    project: next,
  }
}

/** 删除项目（连带任务）。绑定过目录的项目会留下墓碑，避免下一次同步又建回来。 */
function removeProject(board, input, meta = {}) {
  const project = resolveProject(board, input?.project)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const suppressed = Array.isArray(board.suppressedWorkspaces) ? board.suppressedWorkspaces.slice() : []
  if (typeof project.workspacePath === 'string' && project.workspacePath !== '') {
    const key = pathKey(project.workspacePath)
    if (!suppressed.some((item) => item.key === key)) {
      suppressed.push({ path: project.workspacePath, key, at: now })
    }
  }
  return {
    board: {
      ...board,
      projects: board.projects.filter((p) => p.id !== project.id),
      tasks: board.tasks.filter((t) => t.projectId !== project.id),
      suppressedWorkspaces: suppressed,
      updatedAt: now,
    },
    project,
    removedTasks: tasksOf(board, project.id).length,
  }
}

/** 新建任务。titles 支持一次多条；parentId 可以是任意层级的任务。 */
function createTasks(board, input, meta = {}) {
  let parent = null
  if (input !== null && typeof input === 'object' && input.parentId !== undefined && input.parentId !== null && input.parentId !== '') {
    parent = resolveTask(board, input.parentId)
    if (depthOf(board.tasks, parent.id) + 1 > MAX_DEPTH) {
      throw new BoardError('TASK_TOO_DEEP', `任务层级最多 ${MAX_DEPTH} 层，不能再往「${parent.title}」下面加子任务`)
    }
  }
  const project = parent === null ? resolveProject(board, input?.project) : resolveProject(board, parent.projectId)
  const rawTitles = Array.isArray(input?.titles)
    ? input.titles
    : [input?.title ?? input?.titles]
  const titles = rawTitles
    .map((title) => cleanText(title))
    .filter((title) => title !== '')
  if (titles.length === 0) throw new BoardError('INVALID_TASK_TITLE', '任务内容不能为空')
  if (titles.length > 50) throw new BoardError('TOO_MANY_TASKS', '一次最多新增 50 条任务')

  const quadrant = normalizeQuadrant(input?.quadrant ?? input?.priority)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const created = []
  const tasks = board.tasks.slice()
  for (const title of titles) {
    const task = {
      id: newId('t'),
      projectId: project.id,
      parentId: parent === null ? null : parent.id,
      title: title.slice(0, MAX_TITLE),
      quadrant,
      status: 'pending',
      notes: cleanText(input?.notes || '').slice(0, MAX_NOTES),
      source: meta.source === 'agent' ? 'agent' : 'ui',
      createdAt: now,
      updatedAt: now,
      doneAt: null,
    }
    tasks.push(task)
    created.push(task)
  }
  return {
    board: { ...board, tasks, updatedAt: now },
    project,
    tasks: created,
  }
}

/** 更新任务：标题、象限、备注、状态、父任务、所属项目。 */
function updateTask(board, input, meta = {}) {
  const projectId = input?.project === undefined ? undefined : resolveProject(board, input.project).id
  const task = resolveTask(board, input?.task ?? input?.title, projectId)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const next = { ...task, updatedAt: now }
  if (input.title !== undefined && cleanText(input.title) !== cleanText(task.title)) {
    next.title = requireText(input.title, 'INVALID_TASK_TITLE', '任务内容', MAX_TITLE)
  }
  if (input.quadrant !== undefined || input.priority !== undefined) {
    const quadrant = normalizeQuadrant(input.quadrant ?? input.priority, '')
    if (quadrant === '') throw new BoardError('INVALID_VALUE', `象限只能是 ${QUADRANTS.join(' / ')}`)
    next.quadrant = quadrant
  }
  if (input.notes !== undefined) next.notes = cleanText(input.notes).slice(0, MAX_NOTES)
  if (input.status !== undefined) {
    next.status = asEnum(input.status, TASK_STATUSES, 'pending', '任务状态')
    next.doneAt = next.status === 'done' ? (task.doneAt ?? now) : null
  }

  // 挪项目：整棵子树一起走；父任务不在新项目里时降级为顶层任务。
  let tasks = board.tasks
  if (input.projectId !== undefined || input.targetProject !== undefined) {
    const target = resolveProject(board, input.projectId ?? input.targetProject)
    if (target.id !== task.projectId) {
      const ids = subtreeIds(board.tasks, task.id)
      tasks = board.tasks.map((t) => (ids.has(t.id) ? { ...t, projectId: target.id, updatedAt: now } : t))
      next.projectId = target.id
      if (next.parentId !== null) {
        const parent = board.tasks.find((t) => t.id === next.parentId)
        if (parent === undefined || parent.projectId !== target.id) next.parentId = null
      }
    }
  }

  // 改父任务：'' / null 表示挪回顶层；其余挂到指定任务下（成环、跨项目、超深都拒绝）。
  const rawParent = input.parent !== undefined ? input.parent : input.parentId
  if (rawParent !== undefined) {
    if (rawParent === null || cleanText(rawParent) === '') {
      next.parentId = null
    } else {
      const parent = resolveTask(board, rawParent)
      const projected = tasks.map((t) => (t.id === next.id ? next : t))
      next.parentId = attachParent(projected, next, parent)
    }
  }

  return {
    board: {
      ...board,
      tasks: tasks.map((t) => (t.id === task.id ? next : t)),
      updatedAt: now,
    },
    task: next,
  }
}

/** 删除任务（连带整棵子树）。 */
function removeTask(board, input, meta = {}) {
  const projectId = input?.project === undefined ? undefined : resolveProject(board, input.project).id
  const task = resolveTask(board, input?.task ?? input?.title, projectId)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const doomed = subtreeIds(board.tasks, task.id)
  return {
    board: { ...board, tasks: board.tasks.filter((t) => !doomed.has(t.id)), updatedAt: now },
    task,
    removed: doomed.size,
  }
}

/** 清空某项目（或全部）已完成任务；带走的整棵子树一并删除。 */
function clearDone(board, input, meta = {}) {
  const projectId = input?.project === undefined ? undefined : resolveProject(board, input.project).id
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const doomed = new Set()
  for (const task of board.tasks) {
    if (task.status !== 'done') continue
    if (projectId !== undefined && task.projectId !== projectId) continue
    for (const id of subtreeIds(board.tasks, task.id)) doomed.add(id)
  }
  const tasks = board.tasks.filter((t) => !doomed.has(t.id))
  return {
    board: { ...board, tasks, updatedAt: now },
    removed: board.tasks.length - tasks.length,
  }
}

/** 项目排序：把项目移到最前（Agent 常用「当前主项目」表达）。 */
function focusProject(board, input, meta = {}) {
  const project = resolveProject(board, input?.project)
  const now = new Date(meta.now ?? Date.now()).toISOString()
  const rest = board.projects.filter((p) => p.id !== project.id)
  const next = { ...project, order: -1, updatedAt: now }
  const reordered = [next, ...rest].map((p, index) => ({ ...p, order: index }))
  return { board: { ...board, projects: reordered, updatedAt: now }, project: next }
}

/** 单个操作分发：工具层与测试共用。 */
function applyOp(board, op, meta = {}) {
  const kind = typeof op?.op === 'string' ? op.op : ''
  switch (kind) {
    case 'project.create': return createProject(board, op, meta)
    case 'project.update': return updateProject(board, op, meta)
    case 'project.remove': return removeProject(board, op, meta)
    case 'project.focus': return focusProject(board, op, meta)
    case 'task.create': return createTasks(board, op, meta)
    case 'task.update': return updateTask(board, op, meta)
    case 'task.remove': return removeTask(board, op, meta)
    case 'task.clearDone': return clearDone(board, op, meta)
    default:
      throw new BoardError('UNKNOWN_OP', `未知操作：${kind || '(空)'}`)
  }
}

/** 连续执行多个操作，返回新 board 与每一步的结果。 */
function applyOps(board, ops, meta = {}) {
  if (!Array.isArray(ops) || ops.length === 0) throw new BoardError('INVALID_OPS', '至少需要一个操作')
  if (ops.length > 100) throw new BoardError('TOO_MANY_OPS', '一次最多 100 个操作')
  let next = board
  const results = []
  for (const op of ops) {
    const result = applyOp(next, op, meta)
    next = result.board
    results.push(result)
  }
  return { board: next, results }
}

/** 线格式：给面板与工具的稳定 JSON。 */
function toWire(board) {
  return {
    schema: board.schema,
    version: board.version,
    updatedAt: board.updatedAt,
    summary: summarize(board),
    projects: visibleProjects(board)
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((p) => ({
        ...p,
        stats: projectStats(board, p.id),
      })),
    tasks: board.tasks.map((t) => ({ ...t })),
    archived: board.projects.filter((p) => p.status === 'archived').map((p) => ({ id: p.id, name: p.name })),
  }
}

/** 工具返回的文本视图。 */
function formatBoard(board, options = {}) {
  const filter = options.filter
  const wantProject = options.project
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(1, Math.trunc(Number(options.limit))) : 80
  const summary = summarize(board)
  const lines = []

  const scope = wantProject === undefined ? visibleProjects(board) : [resolveProject(board, wantProject)]
  if (scope.length === 0) {
    lines.push('看板还是空的。用 todo_project 创建一个项目，再用 todo_task 往里加任务。')
    return lines.join('\n')
  }

  lines.push(`待办看板：${summary.projects} 个项目 / ${summary.tasks} 个任务 / ${summary.pending} 条待办 / ${summary.urgent} 条紧急`)
  let printed = 0
  for (const project of scope) {
    const stats = projectStats(board, project.id)
    const flag = project.status === 'done' ? '（已完成）' : ''
    lines.push('')
    const workspaceLabel = projectWorkspaceLabel(project)
    const workspacePath = typeof project.workspacePath === 'string' && project.workspacePath !== '' ? project.workspacePath : null
    const workspaceText = workspaceLabel === null
      ? ''
      : workspacePath === null
        ? `（目录：${workspaceLabel}）`
        : `（目录：${workspaceLabel}，${workspacePath}）`
    lines.push(`## ${project.name}${flag}  [${project.id}] — ${stats.tasks} 任务 / ${stats.pending} 待办 / ${stats.urgent} 紧急${workspaceText}`)
    const all = tasksOf(board, project.id)
    const roots = all.filter((t) => t.parentId === null || !all.some((p) => p.id === t.parentId))
    const tasks = filter === 'pending'
      ? roots.filter((t) => t.status !== 'done')
      : filter === 'done'
        ? roots.filter((t) => t.status === 'done')
        : filter === 'urgent'
          ? roots.filter((t) => isUrgent(t) && t.status !== 'done')
          : QUADRANTS.includes(filter)
            ? roots.filter((t) => normalizeQuadrant(t.quadrant) === filter && t.status !== 'done')
            : roots
    if (tasks.length === 0) {
      lines.push('  （无任务）')
      continue
    }
    for (const task of tasks) {
      const tree = subtreeOf(all, task.id)
      for (const node of tree) {
        if (printed >= limit) {
          lines.push('  …（还有更多任务未显示，可用 project 参数只看一个项目，或提高 limit）')
          return lines.join('\n')
        }
        const box = node.task.status === 'done' ? '[x]' : '[ ]'
        const meta = QUADRANT_META[normalizeQuadrant(node.task.quadrant)]
        const notes = node.task.notes === '' ? '' : `  // ${node.task.notes}`
        const descendants = subtreeOf(all, node.task.id).slice(1)
        const childNote = descendants.length === 0
          ? ''
          : `  (${descendants.filter((item) => item.task.status === 'done').length}/${descendants.length} 子任务)`
        lines.push(`${' '.repeat(2 + node.depth * 4)}${box} ${node.task.title}  [${meta.label}]  [${node.task.id}]${childNote}${notes}`)
        printed++
      }
    }
  }
  return lines.join('\n')
}

module.exports = {
  SCHEMA,
  COLORS,
  PROJECT_STATUSES,
  TASK_STATUSES,
  QUADRANTS,
  QUADRANT_META,
  BoardError,
  newId,
  emptyBoard,
  cleanText,
  isUrgent,
  MAX_DEPTH,
  childrenOf,
  ancestorsOf,
  depthOf,
  subtreeOf,
  subtreeIds,
  normalizeQuadrant,
  quadrantLabel,
  normalizeBoard,
  pathKey,
  baseName,
  projectWorkspaceLabel,
  syncCurrentProject,
  resolveDefaultProject,
  visibleProjects,
  tasksOf,
  summarize,
  projectStats,
  resolveProject,
  resolveTask,
  createProject,
  updateProject,
  removeProject,
  createTasks,
  updateTask,
  removeTask,
  clearDone,
  focusProject,
  applyOp,
  applyOps,
  toWire,
  formatBoard,
}
