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

function isForbiddenRestorePath(absPath, backupRoot) {
  const target = path.resolve(absPath)
  if (target === path.parse(target).root) return true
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
  for (const dir of forbidden) {
    if (isInsideOrEqual(target, dir)) return true
  }
  return false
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

function objectPath(backupRoot, hash) {
  return path.join(backupRoot, 'objects', hash)
}

function statOf(file) {
  try {
    const st = fs.statSync(file)
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null
  } catch {
    return null
  }
}

function hasSkippedDir(absPath, workspace) {
  let rel
  try { rel = path.relative(workspace, absPath) } catch { return false }
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  return rel.split(/[\\/]/).some(part => SKIP_DIR_NAMES.has(part.toLowerCase()))
}

function skipReason(absPath, stat, backupRoot, maxFileBytes, workspace) {
  const name = path.basename(absPath).toLowerCase()
  if (SKIP_FILE_NAMES.has(name)) return 'system-file'
  if (workspace && hasSkippedDir(absPath, workspace)) return 'skipped-dir'
  if (stat.size > maxFileBytes) return `too-large:${stat.size}`
  if (isForbiddenRestorePath(absPath, backupRoot)) return 'program-or-system-dir'
  return ''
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
        else data.files[row.k] = { path: row.p, size: row.s, mtimeMs: row.m, ...(row.h ? { sha256: row.h } : {}), ...(row.sk ? { skipped: row.sk } : {}) }
      } catch {}
    }
  } catch {}
  data.journalLines = lines
  return data
}

class Store {
  constructor(roots, limits = {}) {
    this.roots = roots
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    this.index = readIndex(roots.backup)
    this.objectBytes = null
    this.seq = 0
    this.pending = new Set()
    this.watchOverflow = false
    this.watcher = null
  }

  startWatch() {
    if (this.watcher || process.env.WORKBENCH_BACKUP_NO_WATCH === '1') return
    try {
      this.watcher = fs.watch(this.roots.workspace, { recursive: true }, (_event, filename) => {
        if (!filename) { this.watchOverflow = true; return }
        const full = path.resolve(this.roots.workspace, String(filename))
        if (within(full, this.roots.backup)) return
        this.pending.add(full)
        if (this.pending.size > 5000) this.watchOverflow = true
      })
      this.watcher.on('error', () => { this.watchOverflow = true })
    } catch {
      this.watcher = null
    }
  }

  close() {
    try { this.watcher?.close() } catch {}
    this.watcher = null
  }

  saveIndex() {
    ensureDir(this.roots.backup)
    const file = path.join(this.roots.backup, 'index.json')
    const tmp = `${file}.${process.pid}.tmp`
    const body = { version: this.index.version, initialized: this.index.initialized, files: this.index.files }
    fs.writeFileSync(tmp, JSON.stringify(body), 'utf8')
    fs.renameSync(tmp, file)
    const log = path.join(this.roots.backup, 'index.log')
    try { fs.writeFileSync(log, '', 'utf8') } catch {}
    this.index.journalLines = 0
  }

  journalLine(row) {
    ensureDir(this.roots.backup)
    fs.appendFileSync(path.join(this.roots.backup, 'index.log'), `${JSON.stringify(row)}\n`, 'utf8')
    this.index.journalLines = (this.index.journalLines || 0) + 1
    if (this.index.journalLines >= 2000) this.saveIndex()
  }

  setEntry(key, entry) {
    this.index.files[key] = entry
    this.journalLine({ k: key, p: entry.path, s: entry.size, m: entry.mtimeMs, h: entry.sha256, sk: entry.skipped })
  }

  deleteEntry(key) {
    delete this.index.files[key]
    this.journalLine({ k: key, del: true })
  }

  eventCount() {
    return readEvents(this.roots.backup).length
  }

  nextId() {
    this.seq += 1
    return `ev-${String(this.eventCount() + this.seq).padStart(6, '0')}`
  }

  storeObject(file, hash) {
    const target = objectPath(this.roots.backup, hash)
    if (fs.existsSync(target)) return
    ensureDir(path.dirname(target))
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.copyFileSync(file, tmp)
    fs.renameSync(tmp, target)
    this.objectBytes = null
  }

  snapshotFile(absPath, prev, stat) {
    if (prev && !prev.skipped && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs && prev.sha256) {
      this.storeObject(absPath, prev.sha256)
      return { sha256: prev.sha256, reused: true }
    }
    const hash = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex')
    this.storeObject(absPath, hash)
    return { sha256: hash, reused: false }
  }

  baseline() {
    if (this.index.initialized) return { scanned: 0, skipped: 0 }
    let scanned = 0
    let skipped = 0
    let indexedOnly = 0
    let contentBytes = 0
    const failures = []
    walkFiles(this.roots.workspace, this.roots.backup, (absPath, stat) => {
      const reason = skipReason(absPath, stat, this.roots.backup, this.limits.maxFileBytes, this.roots.workspace)
      const key = keyOf(absPath)
      if (reason) {
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, skipped: reason })
        skipped += 1
        return
      }
      const canCopy = scanned < this.limits.maxBaselineFiles && contentBytes + stat.size <= this.limits.maxBaselineBytes
      if (!canCopy) {
        this.index.files[key] = { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs }
        indexedOnly += 1
        return
      }
      try {
        const snap = this.snapshotFile(absPath, null, stat)
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: snap.sha256 })
        contentBytes += stat.size
        scanned += 1
      } catch (error) {
        failures.push({ path: absPath, reason: error.message })
      }
    })
    this.index.initialized = true
    this.saveIndex()
    this.startWatch()
    return { scanned, indexedOnly, skipped, failures }
  }

  backupTargets(tool, args, sessionId) {
    const paths = targetPaths(tool, args, this.roots.workspace)
    if (paths.length === 0) return { event: null, warnings: [] }
    return this.backupList(paths, tool, sessionId)
  }

  backupList(paths, tool, sessionId) {
    const items = []
    const warnings = []
    const skipped = []
    for (const absPath of paths) {
      const stat = statOf(absPath)
      if (!stat) {
        items.push({ path: absPath, rel: path.relative(this.roots.workspace, absPath), existed: false })
        continue
      }
      const reason = skipReason(absPath, stat, this.roots.backup, this.limits.maxFileBytes, this.roots.workspace)
      if (reason) {
        skipped.push({ path: absPath, reason, size: stat.size })
        continue
      }
      try {
        const key = keyOf(absPath)
        const snap = this.snapshotFile(absPath, this.index.files[key], stat)
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: snap.sha256 })
        items.push({
          path: absPath, rel: path.relative(this.roots.workspace, absPath), existed: true, sha256: snap.sha256,
        })
      } catch (error) {
        warnings.push(`${absPath}（${error.message}）`)
      }
    }
    if (items.length === 0 && skipped.length === 0) return { event: null, warnings }
    const event = this.appendEvent({
      kind: 'file', tool, sessionId: sessionId || null, items, skipped,
    })
    return { event, warnings }
  }

  beforeShell(tool, command, sessionId) {
    const warnings = []
    try {
      const base = this.baseline()
      for (const failure of base.failures || []) warnings.push(`${failure.path}（${failure.reason}）`)
    } catch (error) {
      warnings.push(`建立工作区索引失败（${error.message}）`)
    }
    const explicit = commandTargets(command, this.roots.workspace)
    if (explicit.length > 0) {
      const result = this.backupList(explicit, tool, sessionId)
      warnings.push(...result.warnings)
    }
    return { warnings }
  }

  async afterShell(tool, sessionId) {
    this.startWatch()
    if (this.watcher) {
      await new Promise(resolve => setTimeout(resolve, 80))
      if (!this.watchOverflow) {
        const paths = [...this.pending]
        this.pending.clear()
        return this.recordPaths(paths, tool, sessionId)
      }
      this.watchOverflow = false
      this.pending.clear()
    }
    return this.scanAllChanges(tool, sessionId)
  }

  recordPaths(paths, tool, sessionId) {
    const items = []
    const warnings = []
    const skipped = []
    for (const absPath of paths) {
      if (!within(absPath, this.roots.workspace)) continue
      if (hasSkippedDir(absPath, this.roots.workspace)) continue
      const key = keyOf(absPath)
      const prev = this.index.files[key]
      const stat = statOf(absPath)
      if (!stat) {
        if (!prev || prev.skipped) continue
        items.push({
          path: prev.path,
          rel: path.relative(this.roots.workspace, prev.path),
          existed: true,
          sha256: prev.sha256 || null,
          after_sha256: null,
          change: 'deleted',
        })
        this.deleteEntry(key)
        continue
      }
      if (prev && !prev.skipped && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) continue
      const reason = skipReason(absPath, stat, this.roots.backup, this.limits.maxFileBytes, this.roots.workspace)
      if (reason) {
        skipped.push({ path: absPath, reason, size: stat.size })
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, skipped: reason })
        continue
      }
      try {
        const snap = this.snapshotFile(absPath, prev, stat)
        const before = prev && !prev.skipped ? prev : null
        if (before && !before.sha256) warnings.push(`${absPath}（改动前的内容没有留底）`)
        items.push({
          path: absPath,
          rel: path.relative(this.roots.workspace, absPath),
          existed: !!before,
          sha256: before?.sha256 || null,
          after_sha256: snap.sha256,
          change: before ? 'modified' : 'created',
          ...(before && !before.sha256 ? { unavailable: true } : {}),
        })
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: snap.sha256 })
      } catch (error) {
        warnings.push(`${absPath}（${error.message}）`)
      }
    }
    if (items.length === 0 && skipped.length === 0 && warnings.length === 0) return { event: null, warnings }
    return { event: this.appendEvent({ kind: 'shell', tool, sessionId: sessionId || null, items, skipped }), warnings }
  }

  scanAllChanges(tool, sessionId) {
    const items = []
    const warnings = []
    const skipped = []
    const seen = new Set()
    walkFiles(this.roots.workspace, this.roots.backup, (absPath, stat) => {
      const key = keyOf(absPath)
      seen.add(key)
      const prev = this.index.files[key]
      const changed = !prev || prev.skipped || prev.size !== stat.size || prev.mtimeMs !== stat.mtimeMs
      if (!changed) return
      const reason = skipReason(absPath, stat, this.roots.backup, this.limits.maxFileBytes, this.roots.workspace)
      if (reason) {
        skipped.push({ path: absPath, reason, size: stat.size })
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, skipped: reason })
        return
      }
      try {
        const snap = this.snapshotFile(absPath, prev, stat)
        const before = prev && !prev.skipped ? prev : null
        if (before && !before.sha256) warnings.push(`${absPath}（改动前的内容没有留底）`)
        items.push({
          path: absPath,
          rel: path.relative(this.roots.workspace, absPath),
          existed: !!before,
          sha256: before?.sha256 || null,
          after_sha256: snap.sha256,
          change: before ? 'modified' : 'created',
          ...(before && !before.sha256 ? { unavailable: true } : {}),
        })
        this.setEntry(key, { path: absPath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: snap.sha256 })
      } catch (error) {
        warnings.push(`${absPath}（${error.message}）`)
      }
    })
    for (const [key, prev] of Object.entries(this.index.files)) {
      if (seen.has(key) || prev.skipped) continue
      items.push({
        path: prev.path,
        rel: path.relative(this.roots.workspace, prev.path),
        existed: true,
        sha256: prev.sha256 || null,
        after_sha256: null,
        change: 'deleted',
      })
      this.deleteEntry(key)
    }
    if (items.length === 0 && skipped.length === 0 && warnings.length === 0) return { event: null, warnings }
    return { event: this.appendEvent({ kind: 'shell', tool, sessionId: sessionId || null, items, skipped }), warnings }
  }

  appendEvent(partial) {
    ensureDir(this.roots.backup)
    const event = {
      id: this.nextId(),
      ts: new Date().toISOString(),
      ...partial,
    }
    fs.appendFileSync(path.join(this.roots.backup, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
    try {
      this.prune()
    } catch (error) {
      event.prune_error = error.message
    }
    return event
  }

  totalObjectBytes() {
    if (this.objectBytes !== null) return this.objectBytes
    let total = 0
    const dir = path.join(this.roots.backup, 'objects')
    let names = []
    try { names = fs.readdirSync(dir) } catch { this.objectBytes = 0; return 0 }
    for (const name of names) {
      try { total += fs.statSync(path.join(dir, name)).size } catch {}
    }
    this.objectBytes = total
    return total
  }

  prune() {
    if (this.totalObjectBytes() <= this.limits.maxBytes) return
    const eventsFile = path.join(this.roots.backup, 'events.jsonl')
    let events = readEvents(this.roots.backup)
    while (events.length > 1 && this.totalObjectBytes() > this.limits.maxBytes) {
      events.shift()
      this.writeEvents(eventsFile, events)
      const referenced = new Set()
      for (const event of events) {
        for (const item of event.items || []) if (item.sha256) referenced.add(item.sha256)
        for (const file of event.files || []) if (file.sha256) referenced.add(file.sha256)
      }
      for (const file of Object.values(this.index.files)) if (file.sha256) referenced.add(file.sha256)
      this.dropUnreferencedObjects(referenced)
    }
  }

  writeEvents(file, events) {
    ensureDir(path.dirname(file))
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, events.map(e => `${JSON.stringify(e)}\n`).join(''), 'utf8')
    fs.renameSync(tmp, file)
  }

  dropUnreferencedObjects(referenced) {
    const dir = path.join(this.roots.backup, 'objects')
    let names = []
    try { names = fs.readdirSync(dir) } catch { return }
    for (const name of names) {
      if (referenced.has(name)) continue
      try { fs.unlinkSync(path.join(dir, name)) } catch {}
    }
    this.objectBytes = null
  }
}

export function openStore(roots, limits = {}) {
  return new Store(roots, limits)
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
      const stat = statOf(full)
      if (stat) cb(full, stat)
    }
  }
}

export function readEvents(backupRoot) {
  const file = path.join(backupRoot, 'events.jsonl')
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
    }
  }
  return out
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

function storeObjectAt(file, backupRoot, hash) {
  const target = objectPath(backupRoot, hash)
  if (fs.existsSync(target)) return
  ensureDir(path.dirname(target))
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.copyFileSync(file, tmp)
  fs.renameSync(tmp, target)
}

export function restoreItem(item, backupRoot, current, workspace) {
  ensureDir(backupRoot)
  if (!item || typeof item.path !== 'string' || !item.path.trim()) throw new Error('恢复记录缺少路径')
  const target = assertRestorablePath(item.path, backupRoot)
  const recorded = historyFor(backupRoot, target)
  if (recorded.length === 0) throw new Error('这个文件不在留底记录里，不能恢复。')
  if (current) {
    let stat = null
    try { stat = fs.lstatSync(target) } catch {}
    if (stat && !stat.isFile()) throw new Error('目标不是普通文件，不能恢复。')
    if (stat) {
      const existing = fileItem(target, backupRoot, workspace || path.dirname(target))
      appendRestoreEvent(backupRoot, existing)
    }
  }
  if (item.existed === false) {
    if (fs.existsSync(target)) fs.unlinkSync(target)
    return { removed: true }
  }
  if (!item.sha256) throw new Error('这条记录没有可恢复的内容')
  const source = objectPath(backupRoot, item.sha256)
  if (!fs.existsSync(source)) throw new Error(`备份对象不存在：${item.sha256}`)
  ensureDir(path.dirname(target))
  const tmp = `${target}.${process.pid}.restore.tmp`
  fs.copyFileSync(source, tmp)
  fs.renameSync(tmp, target)
  return { removed: false }
}

function fileItem(absPath, backupRoot, workspace) {
  const rel = path.relative(workspace, absPath)
  const stat = statOf(absPath)
  if (stat) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex')
    storeObjectAt(absPath, backupRoot, hash)
    return { path: absPath, rel, existed: true, sha256: hash }
  }
  return { path: absPath, rel, existed: false }
}

function appendRestoreEvent(backupRoot, item) {
  const events = readEvents(backupRoot)
  const id = `ev-${String(events.length + 1).padStart(6, '0')}`
  fs.appendFileSync(path.join(backupRoot, 'events.jsonl'), `${JSON.stringify({
    id, ts: new Date().toISOString(), kind: 'file', tool: 'restore', sessionId: null, items: [item],
  })}\n`, 'utf8')
}

export function snapshotWorkspace(tool, sessionId, roots) {
  const store = new Store(roots)
  const files = []
  walkFiles(roots.workspace, roots.backup, (absPath, stat) => {
    const reason = skipReason(absPath, stat, roots.backup, store.limits.maxFileBytes, roots.workspace)
    if (reason) return
    const hash = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex')
    store.storeObject(absPath, hash)
    files.push({ path: absPath, rel: path.relative(roots.workspace, absPath), sha256: hash })
  })
  return store.appendEvent({ kind: 'snapshot', tool, sessionId: sessionId || null, files, skipped: [] })
}

export function restoreSnapshot(event, backupRoot, workspace) {
  if (!event || event.kind !== 'snapshot') throw new Error('只能按快照事件恢复')
  const wanted = new Map(event.files.map(f => [path.resolve(f.path), f]))
  for (const [absPath, file] of wanted) {
    const source = objectPath(backupRoot, file.sha256)
    if (!fs.existsSync(source)) throw new Error(`备份对象不存在：${file.sha256}`)
    if (fs.existsSync(absPath) && statOf(absPath) && crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex') === file.sha256) continue
    if (fs.existsSync(absPath)) {
      appendRestoreEvent(backupRoot, fileItem(absPath, backupRoot, workspace))
    }
    ensureDir(path.dirname(absPath))
    const tmp = `${absPath}.${process.pid}.restore.tmp`
    fs.copyFileSync(source, tmp)
    fs.renameSync(tmp, absPath)
  }
  walkFiles(workspace, backupRoot, (absPath) => {
    if (!wanted.has(path.resolve(absPath))) {
      appendRestoreEvent(backupRoot, fileItem(absPath, backupRoot, workspace))
      fs.unlinkSync(absPath)
    }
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
