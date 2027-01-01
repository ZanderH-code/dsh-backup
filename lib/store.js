import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const MIB = 1024 * 1024
export const DEFAULT_LIMITS = {
  maxFileBytes: 200 * MIB,
  maxBytes: 2 * 1024 * MIB,
  maxBaselineFiles: 5000,
  maxBaselineBytes: 500 * MIB,
}

const SKIP_DIR_NAMES = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'appdata',
  '$recycle.bin', 'system volume information', 'node_modules', '.git', '.cache',
])
const SKIP_FILE_NAMES = new Set(['pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log.tmp'])

export function defaultWorkspace() {
  return process.env.WORKBENCH_WORKSPACE || process.cwd()
}

export function defaultBackupRoot() {
  return process.env.WORKBENCH_BACKUP_ROOT
    || path.join(process.env.DSH_HOME || os.homedir(), 'dsh-backups')
}

export function resolveRoots(config = {}) {
  return {
    workspace: path.resolve(config.workspaceRoot || defaultWorkspace()),
    backup: path.resolve(config.backupRoot || defaultBackupRoot()),
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function keyOf(file) {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function within(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isInsideOrEqual(child, parent) {
  const normalizedParent = path.resolve(parent)
  return samePath(child, normalizedParent) || within(path.resolve(child), normalizedParent)
}

function forbiddenRestoreDirs(backupRoot) {
  const forbidden = new Set()
  const add = (value) => {
    if (!value) return
    try { forbidden.add(path.resolve(value)) } catch {}
  }
  add(process.env.SystemRoot)
  add(process.env.windir)
  add(process.env.ProgramFiles)
  add(process.env['ProgramFiles(x86)'])
  add(process.env.ProgramData)
  add(backupRoot)
  add(process.env.WORKBENCH_BACKUP_ROOT)
  add(process.env.WORKBENCH_INSTALL_ROOT)
  add(process.env.WORKBENCH_INSTALL_DIR)
  add(process.env.WORKBENCH_CORE_DIR)
  add(process.env.WORKBENCH_APP_DIR)
  add(process.env.WORKBENCH_DATA_DIR)
  if (process.platform === 'win32') {
    add('C:\\Windows')
    add('C:\\Program Files')
    add('C:\\Program Files (x86)')
    add('C:\\ProgramData')
  }
  return forbidden
}

function isInsideForbiddenDir(target, forbidden) {
  const resolved = path.resolve(target)
  for (const dir of forbidden) {
    if (isInsideOrEqual(resolved, dir)) return true
  }
  return false
}

function isForbiddenRestorePath(absPath, backupRoot) {
  const resolved = path.resolve(absPath)
  return resolved === path.parse(resolved).root || isInsideForbiddenDir(resolved, forbiddenRestoreDirs(backupRoot))
}

function resolveForCheck(target, seen = new Set()) {
  const abs = path.resolve(target)
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs)
  } catch {}
  if (seen.has(abs) || seen.size > 40) return abs
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      seen.add(abs)
      let link = fs.readlinkSync(abs)
      if (link.startsWith('\\\\?\\UNC\\')) link = `\\\\${link.slice(8)}`
      else if (link.startsWith('\\\\?\\')) link = link.slice(4)
      const next = path.isAbsolute(link) ? link : path.resolve(path.dirname(abs), link)
      return resolveForCheck(next, seen)
    }
  } catch {}
  const parent = path.dirname(abs)
  if (parent === abs) return abs
  return path.join(resolveForCheck(parent, seen), path.basename(abs))
}

export function assertRestorablePath(absPath, backupRoot) {
  const target = path.resolve(absPath)
  const resolved = resolveForCheck(target)
  if (isForbiddenRestorePath(target, backupRoot) || isForbiddenRestorePath(resolved, backupRoot)) {
    throw new Error('这个位置属于系统目录或客户端程序目录，不能恢复。')
  }
  return target
}

const OBJECT_NAME = /^[0-9a-f]{64}$/

function objectPath(backupRoot, hash) {
  return path.join(backupRoot, 'objects', hash)
}

// 裁剪要删的对象先挪到这里，确认没人用了才真删。名字是「哈希.进程号.随机」，每次裁剪只删自己挪的。
function asideDir(backupRoot) {
  return path.join(backupRoot, 'objects-aside')
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir)
  } catch (error) {
    if (isMissingError(error)) return []
    throw error
  }
}

function objectInPlace(backupRoot, hash) {
  return fs.existsSync(objectPath(backupRoot, hash))
}

function asideNames(backupRoot, hash) {
  return namesIn(asideDir(backupRoot)).filter(name => name.startsWith(`${hash}.`))
}

// 正常位置、裁剪挪开的位置、再看一次正常位置：看的过程中可能正好被放回去。
function objectPlaces(backupRoot, hash) {
  const place = objectPath(backupRoot, hash)
  let aside = []
  try { aside = asideNames(backupRoot, hash) } catch {}
  return [place, ...aside.map(name => path.join(asideDir(backupRoot), name)), place]
}

// 原文在不在：present 确实看到了；missing 每一处都查过、确定不在；unknown 查不清。
// 次序和 objectPlaces 一样。旁边列到了却打不开的，可能刚被放回去或改名，再看一次正常位置，仍没有就算查不清。
function objectState(backupRoot, hash) {
  const look = (file) => {
    try {
      return fs.statSync(file).isFile() ? 'present' : 'missing'
    } catch (error) {
      return error.code === 'ENOENT' ? 'missing' : 'unknown'
    }
  }
  const place = objectPath(backupRoot, hash)
  const first = look(place)
  if (first === 'present') return first
  let aside = null
  try { aside = asideNames(backupRoot, hash) } catch {}
  if (aside?.some(name => look(path.join(asideDir(backupRoot), name)) === 'present') || look(place) === 'present') return 'present'
  return first === 'missing' && aside?.length === 0 ? look(place) : 'unknown'
}

// 临时文件一律独占创建：名字已经有了就换一个随机名，绝不碰原有的那个。返回这次创建的路径。
function createBeside(target, create) {
  while (true) {
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      create(tmp)
      return tmp
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

function writeWhole(target, data) {
  fs.renameSync(createBeside(target, tmp => fs.writeFileSync(tmp, data, { flag: 'wx' })), target)
}

// 把原文复制到目标旁边，返回临时文件；找不到原文时什么都不创建。复制到一半失败的，系统自己会撤掉那一份。
function copyObjectBeside(backupRoot, hash, target) {
  for (const file of objectPlaces(backupRoot, hash)) {
    try {
      return createBeside(target, tmp => fs.copyFileSync(file, tmp, fs.constants.COPYFILE_EXCL))
    } catch (error) {
      if (!isMissingError(error) || !fs.existsSync(path.dirname(target))) throw error
    }
  }
  throw new Error(`备份对象不存在：${hash}`)
}

function storeObject(backupRoot, hash, buffer) {
  if (objectInPlace(backupRoot, hash)) return
  const target = objectPath(backupRoot, hash)
  ensureDir(path.dirname(target))
  writeWhole(target, buffer)
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

// 进行中的调用要用的原文，登记给所有进程看：active/ 下每个 Store 一个文件，每行一个哈希，只追加。
// 文件名是「进程号-写下时已开机秒数-写下的时刻-随机」。
// 用法的次序不能换：先登记，再核对对象在正常位置，不在就补存。裁剪反过来，先挪开对象再读登记，所以总有一方会发现。
// 事件也一样：先登记，再写事件，工具执行完才撤。裁剪先读事件再读登记，所以看得到事件就看得到登记，除非已经执行完。
class Registration {
  constructor(backupRoot) {
    this.dir = path.join(backupRoot, 'active')
    this.hashes = new Set()
    this.unwritten = []
    this.finished = []
    this.file = null
    this.fd = null
  }

  // 返回登记写成了没有；没写成的下次 add 会再试。
  add(hashes) {
    for (const hash of hashes) {
      if (this.hashes.has(hash)) continue
      this.hashes.add(hash)
      this.unwritten.push(hash)
    }
    if (this.unwritten.length === 0) return true
    try {
      if (this.fd === null) {
        ensureDir(this.dir)
        const file = path.join(this.dir, `${process.pid}-${Math.floor(os.uptime())}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        this.fd = fs.openSync(file, 'ax')
        this.file = file
      }
      fs.appendFileSync(this.fd, `\n${this.unwritten.join('\n')}\n`)
      this.unwritten = []
      return true
    } catch {
      return false
    }
  }

  release() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd) } catch {}
      this.finished.push(this.file)
    }
    this.fd = null
    this.hashes = new Set()
    this.unwritten = []
    this.finished = this.finished.filter((file) => {
      try {
        fs.unlinkSync(file)
        return false
      } catch (error) {
        return !isMissingError(error)
      }
    })
  }
}

// 电脑时间可能被调过，所以写下的时刻要比开机早一小时以上才据此认定；已开机秒数变小则一定重启过。
const CLOCK_SLACK_MS = 60 * 60 * 1000

function registrationEnded(name) {
  const [pid, uptime, writtenAt] = name.split('-', 3).map(Number)
  if (![pid, uptime, writtenAt].every(Number.isInteger)) return false
  if (os.uptime() < uptime || Date.now() - os.uptime() * 1000 > writtenAt + CLOCK_SLACK_MS) return true
  return !processAlive(pid)
}

// 读不了某份登记就抛错：不知道有没有人用，就不能删。
function registeredHashes(backupRoot) {
  const dir = path.join(backupRoot, 'active')
  const hashes = new Set()
  for (const name of namesIn(dir)) {
    const file = path.join(dir, name)
    if (registrationEnded(name)) {
      try { fs.unlinkSync(file) } catch {}
      continue
    }
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (OBJECT_NAME.test(line)) hashes.add(line)
    } catch (error) {
      if (!isMissingError(error)) throw error
    }
  }
  return hashes
}

function hasSkippedDir(absPath, workspace) {
  let rel
  try { rel = path.relative(workspace, absPath) } catch { return false }
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  return rel.split(/[\\/]/).some(part => SKIP_DIR_NAMES.has(part.toLowerCase()))
}

// 唯一的跳过判断：扫描按文件夹算好 place 传进来，单个文件用 placeOf 现算。
function skipReason(absPath, size, maxFileBytes, place) {
  const name = path.basename(absPath).toLowerCase()
  if (SKIP_FILE_NAMES.has(name)) return 'system-file'
  if (place.skippedDir || SKIP_DIR_NAMES.has(name)) return 'skipped-dir'
  if (size > maxFileBytes) return `too-large:${size}`
  if (place.forbidden) return 'program-or-system-dir'
  return ''
}

function placeOf(absPath, roots) {
  return {
    skippedDir: hasSkippedDir(absPath, roots.workspace),
    forbidden: isInsideForbiddenDir(absPath, forbiddenRestoreDirs(roots.backup)),
  }
}

function normalizeCacheEntry(entry) {
  if (!entry || entry.skipped) return entry
  if (entry.sha256) return entry
  return { path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs, sha256: null, unavailable: true }
}

function readIndex(backupRoot) {
  const file = path.join(backupRoot, 'index.json')
  let data = null
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
  }
  if (!data || data.version !== 1 || !data.files || typeof data.files !== 'object') {
    data = { version: 1, initialized: false, files: {} }
  }
  for (const key of Object.keys(data.files)) {
    data.files[key] = normalizeCacheEntry(data.files[key])
  }
  const log = path.join(backupRoot, 'index.log')
  let lines = 0
  try {
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      if (!line.trim()) continue
      lines += 1
      try {
        const row = JSON.parse(line)
        if (!row.k) continue
        if (row.del) delete data.files[row.k]
        else if (row.sk) data.files[row.k] = { path: row.p, size: row.s, mtimeMs: row.m, skipped: row.sk }
        else data.files[row.k] = normalizeCacheEntry({ path: row.p, size: row.s, mtimeMs: row.m, ...(row.h ? { sha256: row.h } : {}) })
      } catch {}
    }
  } catch {}
  data.journalLines = lines
  return data
}

const YIELD_MS = 20

function isMissingError(error) {
  return Boolean(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

// 出错以后再确认一次：系统明确说不存在才算不在。
function isGone(file) {
  try {
    fs.statSync(file)
    return false
  } catch (error) {
    return isMissingError(error)
  }
}

function addOnce(list, message) {
  if (!Array.isArray(list)) return
  if (!list.includes(message)) list.push(message)
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function eventsPath(backupRoot) {
  return path.join(backupRoot, 'events.jsonl')
}

// 事件文件只追加、从不重写。前后各带一个换行并一次写完，残缺的末行不会和新的一行粘在一起。
function appendLine(backupRoot, row) {
  ensureDir(backupRoot)
  const line = JSON.stringify(row)
  fs.appendFileSync(eventsPath(backupRoot), `\n${line}\n`, 'utf8')
  return line
}

function readEventBytes(backupRoot) {
  try {
    return fs.readFileSync(eventsPath(backupRoot))
  } catch (error) {
    if (isMissingError(error)) return Buffer.alloc(0)
    throw error
  }
}

function numberedId(id, occurrence) {
  return occurrence > 1 ? `${id}-${occurrence}` : id
}

// 追加时直接在字节里找编号，不解析整份历史：历史很长时也要快。
function nextEventId(backupRoot) {
  const bytes = readEventBytes(backupRoot)
  const needle = Buffer.from('"id":"ev-')
  let max = 0
  for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + needle.length)) {
    let value = 0
    for (let i = at + needle.length; bytes[i] >= 48 && bytes[i] <= 57; i += 1) value = value * 10 + bytes[i] - 48
    if (value > max) max = value
  }
  return `ev-${String(max + 1).padStart(6, '0')}`
}

// 两个进程同时写可能同号；按 readEvents 的规则算出这一行读回来是第几个。
function idAsRead(backupRoot, id, ownLine) {
  const bytes = readEventBytes(backupRoot)
  const own = bytes.lastIndexOf(`\n${ownLine}\n`)
  const needle = `"id":${JSON.stringify(id)}`
  let occurrence = 1
  for (let at = bytes.indexOf(needle); at !== -1 && at < own; at = bytes.indexOf(needle, at + 1)) {
    try {
      if (JSON.parse(bytes.toString('utf8', bytes.lastIndexOf(10, at) + 1, bytes.indexOf(10, at))).id === id) occurrence += 1
    } catch {}
  }
  return numberedId(id, occurrence)
}

function appendEventRecord(backupRoot, partial) {
  const event = { id: nextEventId(backupRoot), ts: new Date().toISOString(), ...partial }
  const line = appendLine(backupRoot, event)
  return { ...event, id: idAsRead(backupRoot, event.id, line) }
}

function newYieldState() {
  return { last: Date.now() }
}

function yieldNow(state) {
  if (Date.now() - state.last < YIELD_MS) return null
  state.last = Date.now()
  return new Promise(resolve => setImmediate(resolve))
}

// errors 是列到了、却读不到或查不到状态的路径；转眼不见的也算，不能当成本来就没有。
async function walkWorkspaceStats(roots, yieldState, options = {}) {
  const files = new Map()
  const errors = new Map()
  const backupRoot = roots.backup
  const forbiddenDirs = forbiddenRestoreDirs(backupRoot)
  const stack = [{
    dir: roots.workspace,
    forbidden: isInsideForbiddenDir(roots.workspace, forbiddenDirs),
  }]
  const mode = options.statMode === 'async' ? 'async' : 'sync'
  const concurrency = Math.max(1, Number(options.statConcurrency) || 64)
  const pending = mode === 'async' ? [] : null
  const statSyncFile = (full, key, forbidden) => {
    try {
      const stat = fs.statSync(full)
      if (stat.isFile()) files.set(key, { path: full, size: stat.size, mtimeMs: stat.mtimeMs, forbidden })
    } catch (error) {
      errors.set(key, { path: full, error })
    }
  }
  while (stack.length > 0) {
    const { dir, forbidden } = stack.pop()
    if (backupRoot && (dir === backupRoot || within(dir, backupRoot))) continue
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (error) {
      errors.set(process.platform === 'win32' ? dir.toLowerCase() : dir, { path: dir, error, folder: true })
      const wait = yieldNow(yieldState)
      if (wait) await wait
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (backupRoot && full === backupRoot) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue
        const dirForbidden = forbidden || isInsideForbiddenDir(full, forbiddenDirs)
        stack.push({ dir: full, forbidden: dirForbidden })
        continue
      }
      if (!entry.isFile()) continue
      const key = process.platform === 'win32' ? full.toLowerCase() : full
      if (mode === 'async') {
        pending.push({ path: full, key, forbidden })
      } else {
        statSyncFile(full, key, forbidden)
        const wait = yieldNow(yieldState)
        if (wait) await wait
      }
    }
    const wait = yieldNow(yieldState)
    if (wait) await wait
  }
  if (mode === 'async') {
    const results = new Array(pending.length)
    let cursor = 0
    const worker = async () => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= pending.length) return
        const item = pending[index]
        const wait = yieldNow(yieldState)
        if (wait) await wait
        try {
          const stat = await fs.promises.stat(item.path)
          if (stat.isFile()) {
            results[index] = {
              key: item.key,
              path: item.path,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              forbidden: item.forbidden,
            }
          }
        } catch (error) {
          results[index] = { error, path: item.path, key: item.key }
        }
      }
    }
    const workers = Math.min(concurrency, pending.length || 1)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    for (const result of results) {
      const wait = yieldNow(yieldState)
      if (wait) await wait
      if (!result) continue
      if (result.error) errors.set(result.key, { path: result.path, error: result.error })
      else files.set(result.key, {
        path: result.path, size: result.size, mtimeMs: result.mtimeMs, forbidden: result.forbidden,
      })
    }
  }
  return { files, errors }
}

// 一次扫描看到的工作区。
//   entries  路径 → 大小、修改时间、哈希；确定在的文件，哈希可以没有
//   unknown  读不到、查不到状态的路径；是文件夹就连同下面所有路径
//   cached   unknown 下面的文件在缓存里最后一次的记录
//   unread   查不到状态或读不出内容的文件 → 路径和原因
function newTable() {
  return { entries: new Map(), unknown: new Set(), cached: new Map(), unread: new Map() }
}

function isUnknown(table, key) {
  if (table.unknown.size === 0) return false
  for (let at = key; ; at = path.dirname(at)) {
    if (table.unknown.has(at)) return true
    if (path.dirname(at) === at) return false
  }
}

function sameStat(left, right) {
  return left.size !== null && left.size === right.size && left.mtimeMs === right.mtimeMs
}

function sameContent(left, right) {
  return Boolean(left?.sha256) && left.sha256 === right?.sha256
}

// 动手前是什么样，只在这里判断。now 是现在的样子，null 为现在不在。返回 null 表示动手前不在。
// 不确定的绝不说成不在：现在还在的，记成在、没有原文；现在不在的，缓存里有原文才算删掉的。
function startOf(table, key, now) {
  const entry = table.entries.get(key)
  if (entry) return entry
  if (!isUnknown(table, key)) return null
  const cached = table.cached.get(key)
  if (now) return cached && sameStat(cached, now) ? cached : { path: now.path, size: null, mtimeMs: null, sha256: null, unavailable: true }
  return cached?.sha256 ? cached : null
}

function unsure(target, what, reason) {
  return `没能确认 ${target} 现在的${what}（${reason}）`
}

// 一处变化记的是哪个版本：某个哈希、没有原文、原来不在，或只记了跳过原因。
function versionKey({ key, x, y }) {
  if (x ? x.skipped && (!y || y.skipped) : y?.skipped) return `skipped\n${key}`
  if (!x) return `absent\n${key}`
  return `${x.sha256 || 'none'}\n${key}`
}

const UNPROTECTED = '这次的留底没能受到保护，别的程序清理留底时可能把它删掉，不保证能撤回这次改动'

class Store {
  constructor(roots, limits = {}, options = {}) {
    this.roots = roots
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    this.index = readIndex(roots.backup)
    this.activeCalls = new Map()
    this.running = new Set()
    this.direct = new Set() // 正在执行的写文件工具
    this.registration = new Registration(roots.backup)
    this.observed = 0
    this.unprotected = false // 有登记没写成过：别的进程可能裁掉了事件
    this.observedAt = new Map()
    this.statMode = options.statMode === 'sync' || options.statMode === 'async' ? options.statMode : 'async'
    this.statConcurrency = Math.max(1, Number(options.statConcurrency) || 64)
  }

  close() {}

  saveIndex() {
    ensureDir(this.roots.backup)
    const file = path.join(this.roots.backup, 'index.json')
    const body = { version: this.index.version, initialized: this.index.initialized, files: this.index.files }
    writeWhole(file, JSON.stringify(body))
    const log = path.join(this.roots.backup, 'index.log')
    try { fs.writeFileSync(log, '', 'utf8') } catch {}
    this.index.journalLines = 0
  }

  commitCacheRows(rows) {
    if (!rows.length) return
    ensureDir(this.roots.backup)
    fs.appendFileSync(path.join(this.roots.backup, 'index.log'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`, 'utf8')
    this.index.journalLines = (this.index.journalLines || 0) + rows.length
    if (this.index.journalLines >= 2000) this.saveIndex()
  }

  // 起点表唯一会补的地方：开始时没读出内容、或整个没读到的文件，现在读到了，而且大小和时间与开始时（或缓存里）的一样，
  // 那就是开始时的那一版。只会从「不确定」补成「在、内容是这个」，不会补成「不在」。
  confirmStart(key, entry) {
    if (!entry?.sha256) return
    for (const { start } of this.running) {
      const known = start.entries.get(key) || (isUnknown(start, key) ? start.cached.get(key) : null)
      if (known && !known.skipped && sameStat(known, entry) && !start.entries.get(key)?.sha256) start.entries.set(key, entry)
    }
  }

  // 缓存的唯一写入口，返回要落盘的行。进行中的调用开始之后才看到、现在又被换掉的版本，记到那些调用名下，结算时补事件。
  putCache(key, entry) {
    const previous = this.index.files[key]
    if (previous?.sha256 && !sameContent(previous, entry)) {
      const seenAt = this.observedAt.get(key) || 0
      for (const call of this.running) if (seenAt > call.startedAt) call.replaced.push({ key, entry: previous })
    }
    this.confirmStart(key, entry)
    if (!entry) {
      delete this.index.files[key]
      this.observedAt.delete(key)
      return { k: key, del: true }
    }
    this.index.files[key] = entry
    this.observed += 1
    this.observedAt.set(key, this.observed)
    return { k: key, p: entry.path, s: entry.size, m: entry.mtimeMs, h: entry.sha256, sk: entry.skipped }
  }

  saveCache(key, entry) {
    const row = this.putCache(key, entry)
    try { this.commitCacheRows([row]) } catch {}
  }

  get busy() {
    return this.running.size + this.direct.size > 0
  }

  // 登记的唯一入口。没写成就当场提醒正在执行的每个调用；之后又写成了，提醒也不撤。
  register(hashes) {
    if (this.registration.add(hashes)) return
    this.unprotected = true
    for (const call of [...this.running, ...this.direct]) this.report(call, [], [UNPROTECTED])
  }

  storeObjectBuffer(hash, buffer) {
    if (this.busy) this.register([hash])
    storeObject(this.roots.backup, hash, buffer)
  }

  // 单个文件现在的样子，不用读内容就能确定时返回条目：该跳过，或缓存对得上且对象还在。
  entryWithoutReading(absPath, stat) {
    const key = keyOf(absPath)
    const cached = this.index.files[key]
    const reason = skipReason(absPath, stat.size, this.limits.maxFileBytes, placeOf(absPath, this.roots))
    if (reason) {
      const entry = { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, skipped: reason }
      if (cached?.skipped !== reason || !sameStat(cached, stat)) this.saveCache(key, entry)
      return entry
    }
    const usable = cached && !cached.skipped && sameStat(cached, stat) && cached.sha256 && objectInPlace(this.roots.backup, cached.sha256)
    if (!usable) return null
    this.confirmStart(key, cached)
    return cached
  }

  entryFromBuffer(absPath, stat, buffer) {
    const sha256 = sha256Buffer(buffer)
    this.storeObjectBuffer(sha256, buffer)
    const entry = { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256 }
    this.saveCache(keyOf(absPath), entry)
    return entry
  }

  // 一个路径现在的样子：在的返回条目，确实不在返回 null，看不清返回 undefined。
  // 这里只说没能确认：原文到底存没存到，由负责保存的地方说。
  async look(absPath, notices) {
    let stat
    try {
      stat = fs.statSync(absPath)
      if (!stat.isFile() || this.isAlias(absPath)) return null
    } catch (error) {
      if (isMissingError(error) && isGone(absPath)) return null
      addOnce(notices, unsure(absPath, '状态', error.message))
      return undefined
    }
    const known = this.entryWithoutReading(absPath, stat)
    if (known) return known
    try {
      return this.entryFromBuffer(absPath, stat, await fs.promises.readFile(absPath))
    } catch (error) {
      if (isMissingError(error) && isGone(absPath)) return null
      addOnce(notices, unsure(absPath, '内容', error.message))
      return { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null, unavailable: true }
    }
  }

  async scanWorkspace(notices) {
    const table = newTable()
    const { entries, unknown, cached } = table
    const initialScan = !this.index.initialized
    const startedAt = this.observed
    const yieldState = newYieldState()
    const { files, errors } = await walkWorkspaceStats(this.roots, yieldState, {
      statMode: this.statMode,
      statConcurrency: this.statConcurrency,
    })
    const rows = []
    const setCache = (key, entry) => {
      const previous = this.index.files[key]
      if (previous && sameStat(previous, entry)
        && (previous.sha256 || null) === (entry.sha256 || null)
        && (previous.skipped || null) === (entry.skipped || null)) return
      rows.push(this.putCache(key, entry))
    }
    const uncertain = [...this.running].some(call => call.start.unknown.size > 0)
    const maxFileBytes = this.limits.maxFileBytes
    let storedCount = 0
    let storedBytes = 0
    for (const [key, stat] of files) {
      const wait = yieldNow(yieldState)
      if (wait) await wait
      const previous = this.index.files[key]
      if (previous && sameStat(previous, stat) && !previous.skipped && stat.size <= maxFileBytes && !stat.forbidden) {
        entries.set(key, previous)
        if (uncertain) this.confirmStart(key, previous)
        continue
      }
      const base = { path: stat.path, size: stat.size, mtimeMs: stat.mtimeMs }
      const reason = skipReason(stat.path, stat.size, maxFileBytes, stat)
      if (reason) {
        const entry = { ...base, skipped: reason }
        entries.set(key, entry)
        setCache(key, entry)
        continue
      }
      if (initialScan
        && (storedCount >= this.limits.maxBaselineFiles || storedBytes + stat.size > this.limits.maxBaselineBytes)) {
        const entry = { ...base, sha256: null, unavailable: true }
        entries.set(key, entry)
        setCache(key, entry)
        continue
      }
      try {
        const buffer = await fs.promises.readFile(stat.path)
        const sha256 = sha256Buffer(buffer)
        this.storeObjectBuffer(sha256, buffer)
        const entry = { ...base, sha256 }
        entries.set(key, entry)
        setCache(key, entry)
        if (initialScan) {
          storedCount += 1
          storedBytes += stat.size
        }
      } catch (error) {
        if (isMissingError(error) && isGone(stat.path)) {
          unknown.add(key)
          continue
        }
        table.unread.set(key, { path: stat.path, reason: error.message })
        entries.set(key, { ...base, sha256: null, unavailable: true })
      }
    }
    for (const [key, { path: target, error, folder }] of errors) {
      unknown.add(key)
      if (isMissingError(error)) continue
      addOnce(notices, unsure(target, '状态', error.message))
      if (!folder) table.unread.set(key, { path: target, reason: error.message })
    }
    for (const key of Object.keys(this.index.files)) {
      const wait = yieldNow(yieldState)
      if (wait) await wait
      if (entries.has(key)) continue
      const entry = this.index.files[key]
      if (!entry) continue
      if (isUnknown(table, key)) cached.set(key, entry)
      else if ((this.observedAt.get(key) || 0) <= startedAt && within(entry.path, this.roots.workspace)) rows.push(this.putCache(key, null))
    }
    try {
      if (initialScan) {
        this.index.initialized = true
        this.saveIndex()
      } else {
        this.commitCacheRows(rows)
      }
    } catch (error) {
      addOnce(notices, `留底的索引没有写成（${error.message}）`)
    }
    return table
  }

  // 登记表里的原文，再核对对象都在；不在的（别的进程刚裁掉）当场重新读文件补存。工具执行前调用，这时文件还是原来的。
  async protect(call, table) {
    const notices = []
    const { backup } = this.roots
    const yieldState = newYieldState()
    this.register(this.hashesOf(table.cached.values()))
    let pending = [...table.entries].filter(([, entry]) => entry.sha256)
    while (pending.length > 0) {
      this.register(this.hashesOf(pending.map(([, entry]) => entry)))
      const present = pending.length > 100 ? await fs.promises.readdir(path.join(backup, 'objects')).then(names => new Set(names), () => null) : null
      const missing = pending.filter(([, entry]) => !(present ? present.has(entry.sha256) : objectInPlace(backup, entry.sha256)))
      pending = []
      for (const [key, entry] of missing) {
        const wait = yieldNow(yieldState)
        if (wait) await wait
        const now = await this.look(entry.path, notices)
        if (now !== null && !now?.sha256) table.unread.set(key, { path: entry.path, reason: '原文没有补存成' })
        if (now) table.entries.set(key, now)
        else {
          table.entries.delete(key)
          table.unknown.add(key)
        }
        if (now?.sha256) pending.push([key, now])
      }
    }
    this.report(call, [], notices)
  }

  * hashesOf(entries) {
    for (const entry of entries) if (entry.sha256) yield entry.sha256
  }

  // 起点表和现状逐个比，返回 { key, x, y }：x 是动手前，y 是现在，null 为不在；unseen 是现在看不清。
  // now.only 有值时只看过这几个路径。
  async compareTables(start, now, notices) {
    const yieldState = newYieldState()
    const changes = []
    const compare = (key, y) => {
      const x = startOf(start, key, y)
      if (!x || !sameStat(x, y)) changes.push({ key, x, y })
    }
    for (const [key, y] of now.entries) {
      const wait = yieldNow(yieldState)
      if (wait) await wait
      compare(key, y)
    }
    const missing = new Map()
    for (const table of [start.cached, start.entries]) {
      for (const [key, entry] of table) {
        const wait = yieldNow(yieldState)
        if (wait) await wait
        if (!now.entries.has(key) && (!now.only || now.only.has(key))) missing.set(key, entry.path)
      }
    }
    for (const [key, target] of missing) {
      const wait = yieldNow(yieldState)
      if (wait) await wait
      const y = now.only ? (isUnknown(now, key) ? undefined : null) : await this.look(target, notices)
      if (y) {
        now.entries.set(key, y)
        compare(key, y)
        continue
      }
      const x = y === null ? startOf(start, key, null) : start.entries.get(key)
      if (x) changes.push({ key, x, y: null, unseen: y === undefined })
    }
    return changes
  }

  // 经目录联接或短文件名到达的文件，扫描时不会以这个写法出现，不能因为起点表里没有就当成新建；它由工具自己的留底负责。
  // 真实路径解析不出来就抛错：不知道是不是，不能说成不是。
  isAlias(absPath) {
    const { workspace } = this.roots
    const real = path.relative(fs.realpathSync.native(workspace), fs.realpathSync.native(absPath))
    return keyOf(path.join(workspace, real)) !== keyOf(absPath)
  }

  // 一处变化写进事件的样子。item 可恢复或可撤回；skipped 只记原因。留没留下由 reportKept 说。
  describeChange({ x, y, unseen }) {
    const target = (y || x).path
    const row = { path: target, rel: path.relative(this.roots.workspace, target) }
    const skipped = y?.skipped ? { path: target, reason: y.skipped, size: y.size } : null
    if (!x) {
      if (skipped) return { skipped }
      return { item: { ...row, existed: false, sha256: null, change: 'created', ...(y.sha256 ? { after_sha256: y.sha256 } : { unavailable: true }) } }
    }
    if (x.skipped && (!y || skipped)) return { skipped }
    const sha256 = x.sha256 || null
    const item = { ...row, existed: true, sha256, change: y || unseen ? 'modified' : 'deleted', ...(sha256 ? {} : { unavailable: true }) }
    if (y?.sha256) item.after_sha256 = y.sha256
    else if (item.change === 'deleted') item.after_sha256 = null
    return { item, skipped }
  }

  // 把一批变化写成一条事件，写成了才算记过。subject 是这些变化归哪个调用，who 是事件写谁的名字，call 收提醒。
  recordChanges({ subject, who, call }, changes) {
    const described = changes.map(change => this.describeChange(change))
    const items = described.map(row => row.item).filter(Boolean)
    const skipped = described.map(row => row.skipped).filter(Boolean)
    let event = null
    if (items.length > 0 || skipped.length > 0) {
      try {
        event = this.appendEvent({ kind: who.kind, tool: who.tool, sessionId: who.sessionId || null, items, skipped }, subject)
        this.markRecorded(subject, changes)
      } catch (error) {
        this.report(call, [`写入留底事件失败（${error?.message || error}）`])
      }
    }
    return event
  }

  // recorded：版本 → 是不是这个调用自己或它的嵌套调用记的（别的会话记的为 false）。
  // saved：路径 → 这个调用自己或它的嵌套调用依次记下的、有原文的版本；null 是记成原来不在的。
  markRecorded(subject, changes) {
    const versions = changes.map(versionKey)
    for (let call = subject; call; call = call.parent) {
      for (const version of versions) call.recorded.set(version, true)
      for (const { key, x } of changes) if (!x || x.sha256) call.saved.set(key, [...(call.saved.get(key) || []), x])
    }
    for (const call of this.running) {
      for (const version of versions) if (!call.recorded.has(version)) call.recorded.set(version, false)
    }
  }

  // 提醒写到这次调用和它的各层外层。
  report(call, warnings, notices = []) {
    for (let current = call; current; current = current.parent) {
      for (const message of warnings) addOnce(current.warnings, message)
      for (const message of notices) addOnce(current.notices, message)
    }
  }

  stateOf(version) {
    return version ? objectState(this.roots.backup, version.sha256) : 'present'
  }

  // 这条调用链里记过能恢复的版本没有，查不清在不在的也算。记成原来不在的，只在 absentAt 认可的那一层算。
  hasSaved(call, key, absentAt) {
    if (!call) return false
    return (call.saved.get(key) || []).some(version => (version ? this.stateOf(version) !== 'missing' : absentAt(call.start)))
      || this.hasSaved(call.parent, key, absentAt)
  }

  // 动手前的内容留下了没有，只在这里判断。只认这条调用链自己记的，别的会话的、历史里的都不认。
  //   kept    文件没变；或那一版的事件写成了、原文确认在、能从恢复列表恢复。这时什么都不说，等于告诉律师能撤回，所以条件最严
  //   none    确定没有任何能恢复的版本
  //   unsure  其他
  // listed 有值时，事件还要真的在恢复列表里。
  keptFor(call, key, row, now, listed) {
    // undefined 是动手前没确认过：缓存里以前的版本不算，之后律师可能又改过。两边都确认过内容、而且相同，才算没变。
    const x = call.start.entries.get(key) || (isUnknown(call.start, key) ? undefined : null)
    const y = now.entries.get(key)
    if (sameContent(x, y)) return 'kept'
    const saved = call.saved.get(key) || []
    // 写文件工具动手前那一版就是它自己留的；经联接写的、工作区外的，扫描看不到，也以第一次留的为准，有一次没留成就说不准了。
    const own = saved.length > 0 && (call.kind === 'file' || (x === null && !y))
    const before = own ? (row.reason || row.unsure ? undefined : saved[0]) : x
    const version = before === null || before?.sha256 ? versionKey({ key, x: before }) : ''
    let recorded = false
    for (let at = call; at; at = at.parent) recorded ||= at.recorded.get(version) === true
    // 原文在不在放在最后看，看完就下结论。
    if (recorded && (!listed || listed.has(version)) && (y || !this.refusesRestore(row.path))
      && saved.every(each => this.stateOf(each) !== 'unknown') && this.stateOf(before) === 'present') return 'kept'
    // 外层还没结束的，它结算时可能补上，嵌套调用不能说确定没有。
    const later = call.parent && (y || isUnknown(now, key))
    return row.unsure || later || this.hasSaved(call, key, start => !start.entries.has(key)) ? 'unsure' : 'none'
  }

  refusesRestore(target) {
    return [target, resolveForCheck(target)].some(each => isForbiddenRestorePath(each, this.roots.backup))
  }

  // 这个调用碰过的路径，结束时逐个判断。reason 是没留成的原因，unsure 是事件没写成。
  touch(call, key, row) {
    for (let at = call; at; at = at.parent) at.touched.set(key, { ...row, ...at.touched.get(key), ...(row.reason ? row : {}) })
  }

  // 一个调用结束时，留没留下只在这里说，每个路径最多一句。now 是结束时看到的样子。
  // 登记要等所有调用都结束才撤，说的时候在的事件和原文，在那之前别的进程裁剪不掉；登记没写成过，就重新读一次事件核对。
  reportKept(call, now) {
    let listed = null
    if (this.unprotected && call.touched.size > 0) {
      listed = new Set()
      try {
        for (const { item } of allItems(readEvents(this.roots.backup))) listed.add(versionKey({ key: keyOf(item.path), x: item.existed === false ? null : item }))
      } catch {}
    }
    for (const [key, row] of call.touched) {
      const kept = this.keptFor(call, key, row, now, listed)
      if (kept === 'unsure') addOnce(call.notices, `没能确认 ${row.path} 动手前的内容有没有留下，撤回前请先看恢复列表里的版本`)
      if (kept === 'none') addOnce(call.warnings, `${row.path}（${row.reason || '改动前的内容没有留底'}）`)
    }
  }

  // 唯一的结算：subject 开始时的版本、和它执行期间看到过又被换掉的版本，凡是现在已经不是了、又还没有事件能恢复的，都记下来。
  // 起点表从不改成后来的样子：一个调用开始时就在的文件，这个调用名下永远不会出现能移走它的记录，哪怕没有它的原文。
  // 补的事件写在前、起点写在后：不指定编号时恢复到这次命令动手前的样子。
  async settle({ subject, who, call }, now) {
    const notices = []
    const changes = await this.compareTables(subject.start, now, notices)
    this.report(call, [], notices)
    for (const batch of this.replacedVersions(subject, now)) this.recordChanges({ subject, who, call }, batch)
    return this.recordChanges({ subject, who, call }, changes.filter((change) => {
      const { key, x, y, unseen } = change
      // 替外层结算时，现在看不清的留到外层自己结束时再说。
      if (unseen && subject !== call) return false
      if (!versionKey(change).startsWith('skipped') && !subject.touched.has(key)) subject.touched.set(key, { path: (x || y).path })
      // 原文确定不在的，按没有原文记；以后又找到了，会再记一次有原文的。
      if (x?.sha256 && this.stateOf(x) === 'missing') change.x = { ...x, sha256: null, unavailable: true }
      // 这条调用链自己留过原文的，不再写一条没有原文的盖住它。
      if (x && !change.x.sha256 && !x.skipped && subject.recorded.get(versionKey(change)) !== true
        && this.hasSaved(subject, key, start => startOf(start, key, {}) === null)) return false
      return subject.recorded.get(versionKey(change)) !== true
    }))
  }

  // 执行期间看到过、又被换掉、还没有事件能恢复的版本。同一事件里一个路径只放一项，所以可能要分几批。
  replacedVersions(subject, now) {
    const batches = []
    const taken = new Set()
    const counts = new Map()
    subject.replaced = subject.replaced.filter(({ key, entry }) => !subject.recorded.has(versionKey({ key, x: entry })))
    for (const { key, entry } of subject.replaced) {
      if (now.only && !now.only.has(key)) continue
      const version = versionKey({ key, x: entry })
      const y = now.entries.get(key) || null
      if (taken.has(version) || sameContent(subject.start.entries.get(key), entry) || sameContent(y, entry)) continue
      if (this.stateOf(entry) === 'missing') continue
      taken.add(version)
      const change = { key, x: entry, y, unseen: !y && isUnknown(now, key) }
      const count = counts.get(key) || 0
      counts.set(key, count + 1)
      if (!batches[count]) batches[count] = []
      batches[count].push(change)
    }
    return batches
  }

  async runExclusive(call, fn) {
    const previous = call.chain || Promise.resolve()
    let release
    call.chain = new Promise(resolve => { release = resolve })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async beginShell(tool, command, sessionId, findTargets = commandTargets, options = {}) {
    const call = {
      kind: 'shell',
      tool,
      sessionId: sessionId || null,
      token: options.token,
      parent: this.callFor(options.parentToken),
      warnings: Array.isArray(options.warnings) ? options.warnings : [],
      notices: Array.isArray(options.notices) ? options.notices : [],
      start: newTable(),
      recorded: new Map(),
      saved: new Map(),
      touched: new Map(),
      replaced: [],
      startedAt: this.observed,
      chain: null,
    }
    const { parent } = call
    const start = async () => {
      call.startedAt = this.observed
      this.running.add(call)
      const notices = []
      call.start = await this.scanWorkspace(notices)
      this.report(call, [], notices)
      if (parent) await this.settle({ subject: parent, who: parent, call }, call.start)
      await this.protect(call, call.start)
    }
    try {
      if (parent) await this.runExclusive(parent, start)
      else await start()
      const explicit = typeof findTargets === 'function' ? findTargets(command, this.roots.workspace) : []
      const outside = explicit.filter(absPath => !within(absPath, this.roots.workspace))
      if (outside.length > 0) {
        const warnings = []
        try {
          this.backupList(outside, tool, sessionId, warnings, call)
        } catch (error) {
          warnings.push(`留底失败（${error?.message || error}），本次修改继续执行`)
        }
        this.report(call, warnings)
      }
    } catch (error) {
      this.finishCall(call)
      throw error
    }
    if (call.token !== undefined && call.token !== null) this.activeCalls.set(call.token, call)
    return call
  }

  finishCall(call) {
    this.running.delete(call)
    if (this.activeCalls.get(call.token) === call) this.activeCalls.delete(call.token)
    this.releaseIdle()
  }

  // 登记是整个实例共用的，还有别的调用在执行就不撤。
  releaseIdle() {
    if (this.busy) return
    this.registration.release()
    this.unprotected = false
  }

  async afterShell(call) {
    try {
      const finish = () => this.runExclusive(call, () => this.settleShell(call))
      const event = call.parent ? await this.runExclusive(call.parent, finish) : await finish()
      return { event, warnings: call.warnings }
    } finally {
      this.finishCall(call)
    }
  }

  async settleShell(call) {
    const notices = []
    let after
    try {
      after = await this.scanWorkspace(notices)
    } catch (error) {
      this.report(call, [`扫描工作区失败（${error?.message || error}）`])
      this.noteUnread(call, newTable())
      return null
    }
    for (const [key, { path: target, reason }] of after.unread) if (after.entries.has(key)) addOnce(notices, unsure(target, '内容', reason))
    this.report(call, [], notices)
    const event = await this.settle({ subject: call, who: call, call }, after)
    if (call.parent) await this.settle({ subject: call.parent, who: call, call }, after)
    // 别的调用还在执行：现在这版以后可能被它换掉，也要登记。
    if (this.running.size > 1) await this.protect(call, after)
    this.noteUnread(call, after)
    return event
  }

  // 动手前没读到、到结束也没补到原文的文件。当时连状态都查不到的，现在看得到的已经由结算判断过。
  noteUnread(call, now) {
    const { start, touched } = call
    for (const [key, row] of start.unread) {
      const entry = start.entries.get(key)
      if (touched.has(key) || (entry ? !entry.sha256 : !now.entries.has(key))) touched.set(key, { ...touched.get(key), ...row })
    }
    // 动手前没有、现在有了却看不清的，还没记成新建。
    for (const [key, { path: target }] of now.unread) if (!start.entries.has(key) && !touched.has(key)) touched.set(key, { path: target, unsure: true })
    this.reportKept(call, now)
  }

  callFor(token) {
    return token === undefined || token === null ? null : this.activeCalls.get(token) || null
  }

  // 嵌套的写文件工具只看它的目标文件。
  async lookAtTargets(tool, args, notices) {
    const now = { ...newTable(), only: new Set() }
    for (const absPath of targetPaths(tool, args, this.roots.workspace)) {
      if (!within(absPath, this.roots.workspace) || hasSkippedDir(absPath, this.roots.workspace)) continue
      const key = keyOf(absPath)
      const entry = await this.look(absPath, notices)
      now.only.add(key)
      if (entry) now.entries.set(key, entry)
      else if (entry === undefined) now.unknown.add(key)
      else if (this.index.files[key]) this.saveCache(key, null)
    }
    return now
  }

  async runNestedFileTool(exec, tool, args, sessionId, next, warnings = [], notices = []) {
    const parent = this.callFor(exec?.parent?.token)
    const call = { kind: 'file', tool, sessionId: sessionId || null, parent, warnings, notices, start: newTable(), recorded: new Map(), saved: new Map(), touched: new Map() }
    let after = newTable()
    const settleParent = async (who) => {
      const found = []
      try {
        const now = await this.lookAtTargets(tool, args, found)
        this.report(call, [], found)
        await this.protect(call, now)
        await this.settle({ subject: parent, who, call }, now)
        return now
      } catch (error) {
        this.report(call, [], [`没能确认这次写文件前后的变化（${error instanceof Error ? error.message : String(error)}）`])
        return newTable()
      }
    }
    const backup = () => {
      const found = []
      try {
        this.backupTargets(tool, args, sessionId, found, call)
      } catch (error) {
        found.push(`留底失败（${error instanceof Error ? error.message : String(error)}），本次修改继续执行`)
      }
      this.report(call, found)
    }
    this.direct.add(call)
    try {
      if (!parent) {
        backup()
        return await next()
      }
      await this.runExclusive(parent, async () => {
        call.start = await settleParent(parent)
        backup()
      })
      try {
        return await next()
      } finally {
        await this.runExclusive(parent, async () => { after = await settleParent(call) })
      }
    } finally {
      this.reportKept(call, after)
      this.direct.delete(call)
      this.releaseIdle()
    }
  }

  backupTargets(tool, args, sessionId, warnings = [], call = null) {
    const paths = targetPaths(tool, args, this.roots.workspace)
    if (paths.length === 0) return { event: null, warnings }
    return this.backupList(paths, tool, sessionId, warnings, call)
  }

  // 没存成的记在 call 名下，结束时再说；没有 call 就直接写进 warnings。
  backupList(paths, tool, sessionId, warnings = [], call = null) {
    const onUnsaved = (key, row) => (call ? this.touch(call, key, row) : addOnce(warnings, `${row.path}（${row.reason}）`))
    const items = []
    const skipped = []
    const seen = []
    for (const absPath of paths) {
      const row = { path: absPath, rel: path.relative(this.roots.workspace, absPath) }
      const key = keyOf(absPath)
      try {
        let stat = null
        try {
          stat = fs.statSync(absPath)
        } catch (error) {
          if (!isMissingError(error)) throw error
        }
        if (!stat?.isFile()) {
          items.push({ ...row, existed: false })
          seen.push({ key, x: null, y: null })
          continue
        }
        const entry = this.entryWithoutReading(absPath, stat) || this.entryFromBuffer(absPath, stat, fs.readFileSync(absPath))
        if (entry.skipped) skipped.push({ path: absPath, reason: entry.skipped, size: stat.size })
        else items.push({ ...row, existed: true, sha256: entry.sha256 })
        seen.push({ key, x: entry, y: null })
      } catch (error) {
        onUnsaved(key, { path: absPath, reason: error.message })
      }
    }
    if (items.length === 0 && skipped.length === 0) return { event: null, warnings }
    for (const { path: target } of items) this.touch(call, keyOf(target), { path: target })
    const event = this.appendEvent({
      kind: 'file', tool, sessionId: sessionId || null, items, skipped,
    }, call)
    // 事件写成之后裁剪才看得到这些原文有人用；写成之前刚好被别的进程挪走的，趁文件还没改补存。
    for (const { path: absPath, sha256 } of items) {
      if (!sha256 || objectInPlace(this.roots.backup, sha256)) continue
      try {
        const buffer = fs.readFileSync(absPath)
        if (sha256Buffer(buffer) !== sha256) throw new Error('留底时文件又变了')
        storeObject(this.roots.backup, sha256, buffer)
      } catch (error) {
        onUnsaved(keyOf(absPath), { path: absPath, reason: error.message })
      }
    }
    this.markRecorded(call, seen.filter(({ x }) => !x?.sha256 || this.stateOf(x) !== 'missing'))
    return { event, warnings }
  }

  // 有调用在执行时，事件引用的先登记再写，执行完之前裁剪不会丢掉这条事件。没写成的，这些路径结束时要说没能确认。
  appendEvent(partial, call = null) {
    if (this.busy) this.register(eventMarks(partial))
    let event
    try {
      event = appendEventRecord(this.roots.backup, partial)
    } catch (error) {
      for (const { path: target } of partial.items || []) this.touch(call, keyOf(target), { path: target, unsure: true })
      throw error
    }
    try {
      this.prune()
    } catch (error) {
      event.prune_error = error.message
    }
    return event
  }

  listObjects() {
    const dir = path.join(this.roots.backup, 'objects')
    const objects = new Map()
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    for (const name of names) {
      try { objects.set(name, fs.statSync(path.join(dir, name)).size) } catch {}
    }
    return objects
  }

  // 正在使用的原文：各进程登记的，加上这个 Store 自己登记的（可能没写成）和缓存里的。
  protectedHashes() {
    const hashes = registeredHashes(this.roots.backup)
    for (const hash of this.registration.hashes) hashes.add(hash)
    for (const hash of this.hashesOf(Object.values(this.index.files))) hashes.add(hash)
    return hashes
  }

  // 次序不能换：先读事件、再读登记，只在读到的这些事件里挑；然后追加裁剪行，最后删没人用的对象。
  // 调用是先登记、后写事件、执行完才撤登记：读到了它的事件却没读到登记，说明它已经执行完，这条就是普通历史。
  prune() {
    const { backup } = this.roots
    if (namesIn(asideDir(backup)).length > 0) this.discardObjects([]) // 上次裁剪中断留下的
    const objects = this.listObjects()
    let total = 0
    for (const size of objects.values()) total += size
    if (total <= this.limits.maxBytes) return
    const events = readEvents(backup)
    const inUse = this.protectedHashes()
    const drop = eventsToDrop(events, objects, inUse, this.limits.maxBytes)
    if (drop.length > 0) appendLine(backup, { ts: new Date().toISOString(), kind: 'prune', drop })
    const dropped = new Set(drop)
    for (const event of events) if (!dropped.has(event.id)) for (const hash of eventHashes(event)) inUse.add(hash)
    const unused = []
    for (const name of objects.keys()) {
      if (OBJECT_NAME.test(name)) {
        if (!inUse.has(name)) unused.push(name)
        continue
      }
      // 没写完的临时文件：写它的进程还在就不动。
      const writer = /^[0-9a-f]{64}\.(\d+)\..*\.tmp$/.exec(name)
      if (writer && !processAlive(Number(writer[1]))) {
        try { fs.unlinkSync(objectPath(backup, name)) } catch {}
      }
    }
    this.discardObjects(unused)
  }

  // 删对象的唯一入口：先挪开，再重新读一次登记和事件，还有人用的放回去，没人用的才删。
  // 先读登记、后读事件：调用是先写事件、后撤登记，这个次序不会两边都漏看。
  discardObjects(hashes) {
    const { backup } = this.roots
    const dir = asideDir(backup)
    const mine = `${process.pid}.${Math.random().toString(36).slice(2)}`
    const moved = []
    const move = (from, hash) => {
      const file = path.join(dir, `${hash}.${mine}`)
      try {
        fs.renameSync(from, file)
        moved.push({ hash, file })
      } catch {}
    }
    ensureDir(dir)
    for (const name of namesIn(dir)) move(path.join(dir, name), name.split('.', 1)[0])
    for (const hash of hashes) move(objectPath(backup, hash), hash)
    if (moved.length === 0) return
    let inUse = null
    try {
      const found = this.protectedHashes()
      for (const event of readEvents(backup)) for (const hash of eventHashes(event)) found.add(hash)
      inUse = found
    } finally {
      for (const { hash, file } of moved) {
        try {
          if ((!inUse || inUse.has(hash)) && !objectInPlace(backup, hash)) fs.renameSync(file, objectPath(backup, hash))
          else fs.unlinkSync(file)
        } catch {}
      }
    }
  }
}

function eventHashes(event) {
  return new Set([...(event.items || []), ...(event.files || [])].map(item => item.sha256).filter(Boolean))
}

// 一条事件要登记的，任何一个在用，整条都不丢。登记里因此有两种哈希：有原文的是原文的哈希；
// 没有原文的（新建、没读到、跳过）是路径的哈希，只用来判断事件不能丢，不对应任何对象，前缀让它不会和文件内容的哈希相同。
function eventMarks(event) {
  return [...(event.items || []), ...(event.files || []), ...(event.skipped || [])]
    .map(item => item.sha256 || sha256Buffer(`path\0${keyOf(String(item.path))}`))
}

// 从最老的开始试算丢哪些事件，丢到装得下为止。登记着的、和最新一条，都不丢。
// 丢完能丢的仍装不下时，只丢到最后一条确实腾出了空间的为止；一点都腾不出就什么都不丢。
export function eventsToDrop(events, objects, inUse, maxBytes) {
  const references = new Map()
  for (const event of events) for (const hash of eventHashes(event)) references.set(hash, (references.get(hash) || 0) + 1)
  let needed = 0
  for (const [hash, size] of objects) if (inUse.has(hash) || references.has(hash)) needed += size
  const tried = []
  let useful = 0
  for (const event of events.slice(0, -1)) {
    if (needed <= maxBytes) break
    if (eventMarks(event).some(mark => inUse.has(mark))) continue
    tried.push(event.id)
    let freed = 0
    for (const hash of eventHashes(event)) {
      const left = references.get(hash) - 1
      references.set(hash, left)
      if (left === 0) freed += objects.get(hash) || 0
    }
    needed -= freed
    if (freed > 0) useful = tried.length
  }
  return tried.slice(0, useful)
}

export function openStore(roots, limits = {}, options = {}) {
  return new Store(roots, limits, options)
}

function walkFiles(root, skipDir, cb) {
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (skipDir && (full === skipDir || within(full, skipDir))) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      let stat
      try { stat = fs.statSync(full) } catch { continue }
      if (stat.isFile()) cb(full, stat)
    }
  }
}

export function readEvents(backupRoot) {
  const events = []
  const occurrences = new Map()
  const dropped = new Set()
  for (const line of readEventBytes(backupRoot).toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'prune') {
      for (const id of row.drop || []) dropped.add(id)
      continue
    }
    if (typeof row.id === 'string') {
      const occurrence = (occurrences.get(row.id) || 0) + 1
      occurrences.set(row.id, occurrence)
      row.id = numberedId(row.id, occurrence)
    }
    events.push(row)
  }
  return dropped.size > 0 ? events.filter(event => !dropped.has(event.id)) : events
}

function targetPaths(tool, args, workspace) {
  const out = []
  const add = (p) => {
    if (typeof p === 'string' && p.trim()) {
      const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(workspace, p)
      if (!out.includes(abs)) out.push(abs)
    }
  }
  if (tool === 'mcp__docx__save') {
    add(args?.file_path)
    add(args?.save_to_local_path)
    add(args?.tracked_save_to_local_path)
    return out
  }
  if (tool === 'apply_patch') {
    const text = String(args?.input ?? args?.patch ?? '')
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/)
      if (m) add(m[1])
      const mv = line.match(/^\*\*\* Move to:\s*(.+?)\s*$/)
      if (mv) add(mv[1])
    }
    return out
  }
  add(args?.file_path)
  add(args?.path)
  add(args?.notebook_path)
  return out
}

const PATH_TOKEN = /(?:[A-Za-z]:[\\/]|(?:^|[\s"'=(])(?:\.{1,2}[\\/]|[\\/]))[^"'|<>;\r\n]*/g

export function commandTargets(command, workspace) {
  const text = String(command || '')
  const out = []
  const add = (value) => {
    const cleaned = value.trim().replace(/^["']|["',)]$/g, '').replace(/[,;]$/, '')
    if (!cleaned || cleaned.length > 500) return
    const abs = path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(workspace, cleaned)
    if (!out.includes(abs)) out.push(abs)
  }
  for (const match of text.matchAll(PATH_TOKEN)) {
    const token = match[0].replace(/^[\s"'=(]+/, '')
    if (!token || token.startsWith('-')) continue
    try {
      if (fs.existsSync(token) || fs.existsSync(path.resolve(workspace, token))) add(token)
    } catch {}
  }
  return out
}

const SIMPLE_ESCAPES = {
  n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0',
}

function readEscape(text, index) {
  const ch = text[index + 1]
  if (ch === undefined) return { value: '', next: index + 1, valid: false }
  if (ch === '\\' || ch === "'" || ch === '"' || ch === '`' || ch === '/') return { value: ch, next: index + 2, valid: true }
  if (ch === 'x') {
    const hex = text.slice(index + 2, index + 4)
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 4, valid: true }
    return { value: '', next: Math.min(text.length, index + 4), valid: false }
  }
  if (ch === 'u') {
    if (text[index + 2] === '{') {
      let end = index + 3
      while (/[0-9a-fA-F]/.test(text[end] ?? '')) end += 1
      const codePoint = parseInt(text.slice(index + 3, end), 16)
      if (text[end] === '}' && codePoint <= 0x10FFFF) return { value: String.fromCodePoint(codePoint), next: end + 1, valid: true }
      return { value: '', next: end, valid: false }
    }
    const hex = text.slice(index + 2, index + 6)
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 6, valid: true }
    return { value: '', next: Math.min(text.length, index + 6), valid: false }
  }
  if (ch === '\r' && text[index + 2] === '\n') return { value: '', next: index + 3, valid: true }
  if (ch === '\n' || ch === '\r') return { value: '', next: index + 2, valid: true }
  if (Object.hasOwn(SIMPLE_ESCAPES, ch)) return { value: SIMPLE_ESCAPES[ch], next: index + 2, valid: true }
  return { value: ch, next: index + 2, valid: true }
}

function looksLikePathStart(text, index) {
  const ch = text[index]
  if (ch === undefined) return false
  if (ch === '/') return true
  if (ch === '\\' && text[index + 1] === '\\') return true
  return /[A-Za-z]/.test(ch) && text[index + 1] === ':' && (text[index + 2] === '\\' || text[index + 2] === '/')
}

// 从 from 起，找这种引号的候选会停在哪：没转义的同种引号为 closed；换行（单双引号）或 ${（反引号）为放弃。
function findStop(text, quote, from) {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 2 : 1
    else if (ch === quote) return { at: i, closed: true }
    else if (quote === '`' ? ch === '$' && text[i + 1] === '{' : ch === '\n' || ch === '\r') return { at: i, closed: false }
  }
  return { at: text.length, closed: false }
}

function isSeparatorCode(code) {
  return code === 47 || (code === 92 && path.sep === '\\')
}

function isSeparator(ch) {
  return ch === '/' || (ch === '\\' && path.sep === '\\')
}

// 整段程序只解码一次。每个引号后面都是一个新的开始，和从哪个引号读起无关，所以各候选共用这一份结果。
//   value   解码后的文字
//   at      原文位置 → 解码后的位置
//   broken  不合法转义在原文里的位置；包含它的候选作废
function decodeSource(text) {
  const units = new Uint16Array(text.length)
  const broken = []
  const at = new Int32Array(text.length + 1)
  let size = 0
  for (let i = 0; i < text.length;) {
    const unit = text.charCodeAt(i)
    at[i] = size
    if (unit !== 92) {
      units[size] = unit
      size += 1
      i += 1
      continue
    }
    const escape = readEscape(text, i)
    if (!escape.valid) broken.push(i)
    const next = escape.valid ? escape.next : Math.min(text.length, i + 2)
    for (i += 1; i < next; i += 1) at[i] = size
    for (let k = 0; k < escape.value.length; k += 1) {
      units[size] = escape.value.charCodeAt(k)
      size += 1
    }
  }
  at[text.length] = size
  return { value: Buffer.from(units.buffer, 0, size * 2).toString('utf16le'), at, broken }
}

// 路径段归一化后连成的链：第 n 段是 [starts[n], ends[n])，后面接第 nexts[n] 段，0 为没有了。
class PathTails {
  constructor(value) {
    this.value = value
    this.starts = [0]
    this.ends = [0]
    this.nexts = [0]
    this.heads = {}
  }

  // 从后往前把 [low, high) 里的路径段归一化：「..」抵消它前面最近的一段。
  // 返回的 heads[p] 是从段首 p 读到 high 归一化后的第一段；停在同一处的候选共用后半截，不用各自重读。
  read(quote, low, high) {
    const { value } = this
    this.heads[quote] ||= new Int32Array(value.length + 1)
    const heads = this.heads[quote]
    let parents = 0
    let head = 0
    let end = high
    for (let i = high - 1; i >= low - 1; i -= 1) {
      if (i >= low && !isSeparatorCode(value.charCodeAt(i))) continue
      const start = i + 1
      const length = end - start
      if (length === 2 && value.startsWith('..', start)) parents += 1
      else if (length > 0 && !(length === 1 && value[start] === '.')) {
        if (parents > 0) parents -= 1
        else {
          this.nexts.push(head)
          this.ends.push(end)
          head = this.starts.push(start) - 1
        }
      }
      heads[start] = head
      end = i
    }
    return heads
  }
}

// 绝对路径的根，和根后面第一段从哪里开始；不是绝对路径返回 null。
function rootAt(value, from, end) {
  if (isSeparator(value[from])) {
    if (path.sep === '\\' && isSeparator(value[from + 1]) && !isSeparator(value[from + 2])) {
      let at = from + 2
      for (let part = 0; part < 2; part += 1) {
        while (at < end && !isSeparator(value[at])) at += 1
        at += 1
      }
      return at <= end ? { root: path.normalize(value.slice(from, at)), first: at } : null
    }
    return { root: path.sep, first: from + 1 }
  }
  if (path.sep === '\\' && /^[A-Za-z]:$/.test(value.slice(from, from + 2)) && isSeparator(value[from + 2])) {
    return { root: `${value.slice(from, from + 2)}\\`, first: from + 3 }
  }
  return null
}

function cannotExist(error) {
  return isMissingError(error) || ['ENAMETOOLONG', 'EINVAL', 'ERR_INVALID_ARG_VALUE'].includes(error.code)
}

// 每个引号都单独当候选开头，试完只前进一个字符：前面的引号有没有闭合，不影响后面的路径。
// 停止位置只看反斜杠奇偶，和从哪个引号开始无关，所以每种引号记住下一个停止位置就够了，不用重复往后读。
// 返回归一化后的绝对路径；上级文件夹不在的提前放弃，这时「..」已经抵消完，不会漏。
function* codePathCandidates(code) {
  const text = String(code || '')
  const { value, at, broken } = decodeSource(text)
  const tails = new PathTails(value)
  const { starts, ends, nexts } = tails
  const stops = {}
  const tried = new Set()
  const folders = new Map()
  const folderExists = (folder) => {
    if (!folders.has(folder)) {
      let exists = true
      try {
        fs.statSync(folder)
      } catch (error) {
        exists = !cannotExist(error)
      }
      folders.set(folder, exists)
    }
    return folders.get(folder)
  }
  let nextBroken = 0
  for (let i = 0; i < text.length; i += 1) {
    const quote = text[i]
    if (quote !== "'" && quote !== '"' && quote !== '`') continue
    if (!looksLikePathStart(text, i + 1)) continue
    if (!stops[quote] || stops[quote].at <= i) stops[quote] = { ...findStop(text, quote, i + 1), heads: null }
    const stop = stops[quote]
    if (!stop.closed) continue
    if (quote === '`' && /(?:^|[^\w$])String\s*\.\s*raw\s*$/.test(text.slice(Math.max(0, i - 64), i))) {
      const raw = text.slice(i + 1, stop.at)
      if (path.isAbsolute(raw)) yield path.normalize(raw)
      continue
    }
    while (broken[nextBroken] <= i) nextBroken += 1
    if (broken[nextBroken] < stop.at) continue
    const end = at[stop.at]
    const start = rootAt(value, at[i + 1], end)
    if (!start) continue
    stop.heads ||= tails.read(quote, at[i + 1], end)
    let segment = start.first <= end ? stop.heads[start.first] : 0
    const same = `${start.root}${segment}`
    if (segment === 0 || tried.has(same)) continue
    tried.add(same)
    let target = start.root + value.slice(starts[segment], ends[segment])
    while (nexts[segment] !== 0 && folderExists(target)) {
      segment = nexts[segment]
      target += path.sep + value.slice(starts[segment], ends[segment])
    }
    if (nexts[segment] === 0) yield target
  }
}

export function codeTargets(code, workspace) {
  const root = path.resolve(workspace)
  const out = []
  const taken = new Set()
  for (const abs of codePathCandidates(code)) {
    if (isInsideOrEqual(abs, root) || taken.has(keyOf(abs))) continue
    taken.add(keyOf(abs))
    try {
      if (!fs.statSync(abs).isFile()) continue
    } catch (error) {
      if (cannotExist(error)) continue // 查不清的照样交出去，留底时再查一次，还不行就提醒
    }
    out.push(abs)
  }
  return out
}

function* allItems(events) {
  for (const event of events) {
    for (const item of event.items || []) yield { event, item }
    for (const file of event.files || []) yield { event, item: { ...file, existed: true } }
  }
}

export function historyFor(backupRoot, absPath) {
  const wanted = keyOf(absPath)
  const out = []
  for (const { event, item } of allItems(readEvents(backupRoot))) {
    if (keyOf(item.path) === wanted) out.push({ event, item })
  }
  return out
}

// 恢复一个文件的固定次序：先把原文放到目标旁边，再给当前文件留底，最后才动它。前两步任何一处失败都抛错，当前文件不动。
// hash 为 null 表示移走当前文件。返回当前文件原来在不在。
// 当前内容从写事件之前登记到替换完：这段时间里「恢复前的内容已留底」一直成立。登记不成就停在这里，不写事件。
function replaceFile(target, hash, backupRoot, workspace) {
  const registration = new Registration(backupRoot)
  let tmp = null // 只有这次创建成功的才会改名或清理
  try {
    if (hash !== null) {
      ensureDir(path.dirname(target))
      tmp = copyObjectBeside(backupRoot, hash, target)
    }
    const backedUp = backupCurrent(target, backupRoot, workspace, registration)
    if (tmp !== null) fs.renameSync(tmp, target)
    else if (backedUp) fs.unlinkSync(target)
    return backedUp
  } catch (error) {
    if (tmp !== null) {
      try { fs.unlinkSync(tmp) } catch {}
    }
    throw error
  } finally {
    registration.release()
  }
}

function statCurrent(target) {
  try {
    const stat = fs.lstatSync(target)
    if (!stat.isFile()) throw new Error('目标不是普通文件，不能恢复。')
    return stat
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
}

function backupCurrent(target, backupRoot, workspace, registration) {
  if (!statCurrent(target)) return false
  const buffer = fs.readFileSync(target)
  const sha256 = sha256Buffer(buffer)
  if (!registration.add([sha256])) throw new Error('没能保护当前内容，恢复没有进行，当前文件没有改动。可以稍后再试。')
  storeObject(backupRoot, sha256, buffer)
  const item = { path: target, rel: path.relative(workspace, target), existed: true, sha256 }
  appendEventRecord(backupRoot, { kind: 'file', tool: 'restore', sessionId: null, items: [item] })
  storeObject(backupRoot, sha256, buffer) // 登记之前刚好被别的进程裁掉的，这里补上
  return true
}

// 第三个参数已不用：恢复前总是先给当前文件留底。
export function restoreItem(item, backupRoot, _current, workspace) {
  ensureDir(backupRoot)
  if (!item || typeof item.path !== 'string' || !item.path.trim()) throw new Error('恢复记录缺少路径')
  const target = assertRestorablePath(item.path, backupRoot)
  if (historyFor(backupRoot, target).length === 0) throw new Error('这个文件不在留底记录里，不能恢复。')
  const removed = item.existed === false
  if (!removed && !item.sha256) throw new Error('这条记录没有可恢复的原文，不能恢复，也不会删除当前文件。')
  const backedUp = replaceFile(target, removed ? null : item.sha256, backupRoot, workspace || path.dirname(target))
  return { removed, backedUp }
}

export function snapshotWorkspace(tool, sessionId, roots) {
  const store = new Store(roots)
  const files = []
  walkFiles(roots.workspace, roots.backup, (absPath, stat) => {
    if (skipReason(absPath, stat.size, store.limits.maxFileBytes, placeOf(absPath, roots))) return
    const buffer = fs.readFileSync(absPath)
    const hash = sha256Buffer(buffer)
    store.storeObjectBuffer(hash, buffer)
    files.push({ path: absPath, rel: path.relative(roots.workspace, absPath), sha256: hash })
  })
  return store.appendEvent({ kind: 'snapshot', tool, sessionId: sessionId || null, files, skipped: [] })
}

export function restoreSnapshot(event, backupRoot, workspace) {
  if (!event || event.kind !== 'snapshot') throw new Error('只能按快照事件恢复')
  const wanted = new Map(event.files.map(file => [path.resolve(file.path), file]))
  for (const [absPath, file] of wanted) {
    if (objectState(backupRoot, file.sha256) === 'missing') throw new Error(`备份对象不存在：${file.sha256}`)
    if (statCurrent(absPath) && sha256Buffer(fs.readFileSync(absPath)) === file.sha256) continue
    replaceFile(absPath, file.sha256, backupRoot, workspace)
  }
  walkFiles(workspace, backupRoot, (absPath) => {
    if (!wanted.has(path.resolve(absPath))) replaceFile(absPath, null, backupRoot, workspace)
  })
}

export function summarize(events) {
  return events.map(e => ({
    id: e.id,
    ts: e.ts,
    kind: e.kind,
    tool: e.tool,
    sessionId: e.sessionId,
    paths: (e.items || e.files || []).map(i => i.path),
    skipped: e.skipped || [],
  }))
}
