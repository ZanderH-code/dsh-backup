// 随机对抗测试（独立脚本，不是 node --test 用例，不会被测试命令自动发现）。
// 用法：node tools/fuzz-backup.mjs <仓库根目录> <起始种子> <每种模式的轮数>；有问题退出码 1。
// 每轮一个随机工作区，跑三次程序工具，里面随机直接改、删、嵌套命令、嵌套写（含经目录联接写到工作区外）。
//   plain 不注入故障    parallel 嵌套并行    errors 列目录、查状态、读内容、解析真实路径随机报 EACCES 或 EBUSY
//   prune 容量很小，边跑边裁剪    two 另一个进程同时用同一个留底目录写文件并不停裁剪（时序随机，种子不能完全复现）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const plugin = path.resolve(process.argv[2])
const { install } = await import(pathToFileURL(path.join(plugin, 'index.js')))
const { historyFor, openStore, readEvents, resolveRoots, restoreItem } = await import(pathToFileURL(path.join(plugin, 'lib', 'store.js')))

const real = {
  readdir: fs.promises.readdir, stat: fs.promises.stat, readFile: fs.promises.readFile,
  statSync: fs.statSync, readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, realpath: fs.realpathSync.native,
}

if (process.argv[3] === 'pruner') {
  const [workspaceRoot, backupRoot] = process.argv.slice(4)
  const file = path.join(path.dirname(workspaceRoot), '另一个进程.txt')
  const store = openStore(resolveRoots({ workspaceRoot, backupRoot }), { maxBytes: 1500 })
  let stopped = false
  process.stdin.on('data', () => { stopped = true })
  for (let i = 0; !stopped; i += 1) {
    fs.writeFileSync(file, `另一个进程 ${i} `.padEnd(100, '.'))
    store.backupTargets('write', { file_path: file }, '另一个进程')
    if (i === 0) console.log('started')
    await new Promise(resolve => setImmediate(resolve))
  }
  process.exit(0)
}

const seed = Number(process.argv[3] || 1)
const rounds = Number(process.argv[4] || 300)
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
let state = 0
function rnd() {
  state = (state + 0x6d2b79f5) | 0
  let t = Math.imul(state ^ (state >>> 15), 1 | state)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = list => list[Math.floor(rnd() * list.length)]

let inject = 0
let ws = ''
const stats = {
  injected: 0, realpathInjected: 0, linkWrites: 0, created: 0, original: 0, noOriginal: 0,
  startChecked: 0, seenChecked: 0, runningChecked: 0, defaultRestored: 0, byIdRestored: 0, refused: 0, onlyTold: 0, lockedRetries: 0,
}
function maybeFail(target) {
  if (inject === 0 || typeof target !== 'string' || !target.startsWith(ws) || rnd() >= inject) return
  stats.injected += 1
  const code = pick(['EACCES', 'EBUSY'])
  throw Object.assign(new Error(`${code} 注入 ${target}`), { code })
}
for (const name of ['readdir', 'stat', 'readFile']) {
  fs.promises[name] = async (target, ...rest) => { maybeFail(target); return real[name].call(fs.promises, target, ...rest) }
}
for (const name of ['statSync', 'readFileSync']) {
  fs[name] = (target, ...rest) => { maybeFail(target); return real[name].call(fs, target, ...rest) }
}
fs.realpathSync.native = (target, ...rest) => {
  const before = stats.injected
  try { maybeFail(target) } finally { stats.realpathInjected += stats.injected - before }
  return real.realpath.call(fs.realpathSync, target, ...rest)
}

const current = (file) => {
  try { return real.readFileSync.call(fs, file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
// Windows 上刚写完的文件偶尔被杀毒之类的程序短暂打开，替换会报 EPERM 或 EBUSY。恢复这时应当报错、当前文件不动；
// 核对过没动以后再试，几秒内必须成功，次数记下来。
async function restore(item, backupRoot, workspace) {
  const until = Date.now() + 10000
  while (true) {
    const before = current(item.path)
    try {
      return restoreItem(item, backupRoot, true, workspace)
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code)) throw error
      const left = current(item.path)
      if (before ? !left?.equals(before) : left) throw new Error(`恢复没成却动了文件：${error.message}`)
      if (Date.now() > until) throw error
      stats.lockedRetries += 1
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })
const pause = () => new Promise(resolve => setImmediate(resolve))

async function round(id, mode) {
  state = id * 7919 + 17
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fuzz-'))
  ws = path.join(dir, 'ws')
  const bk = path.join(dir, 'bk')
  const problems = []
  let other = null
  try {
    for (const name of ['ws/D0', 'ws/D1/E', '区外']) fs.mkdirSync(path.join(dir, name), { recursive: true })
    fs.symlinkSync(path.join(dir, '区外'), path.join(ws, '联接'), process.platform === 'win32' ? 'junction' : 'dir')
    const inside = ['D0', 'D1/E', '.'].flatMap(name => [0, 1, 2].map(i => path.join(ws, name, `f${i}.txt`)))
    const linked = [0, 1].map(i => path.join(ws, '联接', `g${i}.txt`))
    const all = [...inside, ...linked]
    const name = file => path.relative(ws, file)
    let count = 0
    const put = (file) => { count += 1; fs.writeFileSync(file, `内容${id}-${count}-${'x'.repeat((count * 3) % 500 + count)}`) }
    for (const file of all) if (rnd() < 0.6) put(file)

    let handler
    install({ on: (event, fn) => { handler = fn } }, { workspaceRoot: ws, backupRoot: bk, ...(mode === 'prune' ? { maxBytes: 1500 } : {}) })
    const exec = (tool, args, parent) => ({
      token: Symbol(tool), name: tool, arguments: args, agent: { session: { id: 's' } }, ...(parent ? { parent: { token: parent.token } } : {}),
    })
    if (rnd() < 0.5) await handler(exec('run_code', { code: '1' }), async () => ok()) // 一半情况先建好缓存
    if (mode === 'two') {
      const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), plugin, 'pruner', ws, bk], { stdio: ['pipe', 'pipe', 'inherit'] })
      const exit = new Promise(resolve => proc.on('exit', resolve))
      await Promise.race([new Promise(resolve => proc.stdout.once('data', resolve)), exit])
      other = async () => { proc.stdin.on('error', () => {}); proc.stdin.write('stop\n'); const code = await exit; if (code !== 0) problems.push(`另一个进程退出码 ${code}`) }
    }

    const objectOk = hash => ['objects', 'objects-aside'].some((folder) => {
      let names = []
      try { names = real.readdirSync(path.join(bk, folder)) } catch (error) { if (error.code !== 'ENOENT') throw error }
      return names.some(entry => entry.split('.', 1)[0] === hash && !entry.endsWith('.tmp') && sha(current(path.join(bk, folder, entry)) || '') === hash)
    })
    let fresh = []
    let start = new Map()
    const absent = new Set() // 这次命令执行期间确实不在过的文件：记成新建是对的
    const pruned = mode === 'prune' || mode === 'two'
    for (let call = 0; call < 3; call += 1) {
      absent.clear()
      const seen = new Map()
      const before = new Set(readEvents(bk).map(event => event.id))
      const mark = file => {
        const content = current(file)
        if (!content) return absent.add(file)
        if (!seen.has(file)) seen.set(file, new Map())
        return seen.get(file).set(sha(content), content)
      }
      start = new Map(all.map(file => [file, current(file)]))
      const marks = () => inside.forEach(mark)
      all.forEach(file => { if (!start.get(file)) absent.add(file) })
      marks()
      const direct = () => {
        const file = pick(inside)
        if (current(file) && rnd() < 0.35) { fs.unlinkSync(file); if (mode === 'parallel') absent.add(file) } else put(file)
      }
      const outer = exec('run_code', { code: '2' })
      const linesBefore = mode === 'two' ? current(path.join(bk, 'events.jsonl')).length : 0
      const nested = async () => {
        if (rnd() < 0.5) {
          marks()
          await handler(exec('bash', { command: 'x' }, outer), async () => {
            for (let i = 0; i < 1 + rnd() * 3; i += 1) direct()
            if (rnd() < 0.4) await pause()
            marks()
            return ok()
          })
          return
        }
        const file = pick(all)
        if (linked.includes(file)) stats.linkWrites += 1
        mark(file)
        await handler(exec('write', { file_path: file, content: '' }, outer), async () => { put(file); return ok() })
      }
      inject = mode === 'errors' ? 0.12 : 0
      const output = await handler(outer, async () => {
        for (let i = 0; i < 1 + rnd() * 5; i += 1) {
          if (rnd() < 0.5) direct()
          else if (mode === 'parallel') await Promise.all([nested(), nested()])
          else await nested()
        }
        if (mode === 'two') {
          // 还在执行：这次命令名下写过的事件都没有被丢。
          const visible = new Set(readEvents(bk).map(event => JSON.stringify([event.ts, event.items])))
          for (const line of current(path.join(bk, 'events.jsonl')).subarray(linesBefore).toString().split('\n').filter(Boolean)) {
            let event
            try { event = JSON.parse(line) } catch { continue } // 另一个进程正写到一半的那行
            if (event.sessionId !== 's') continue
            stats.runningChecked += 1
            if (!visible.has(JSON.stringify([event.ts, event.items]))) problems.push(`执行中的事件被丢了 ${event.id}`)
          }
        }
        return ok()
      })
      inject = 0
      const events = readEvents(bk)
      fresh = events.filter(event => event.sessionId === 's' && !before.has(event.id))
      for (const event of fresh) for (const item of event.items || []) {
        if (item.existed === false) {
          stats.created += 1
          if (!absent.has(item.path)) problems.push(`可移走原有文件 ${name(item.path)} ${event.id} ${event.tool}`)
        } else if (item.sha256) {
          stats.original += 1
          if (mode !== 'two' && !objectOk(item.sha256)) problems.push(`对象不在或内容不对 ${event.id} ${name(item.path)}`)
        } else stats.noOriginal += 1
      }
      if (pruned) continue
      const has = (file, hash) => events.some(event => (event.items || []).some(item => item.path === file && item.sha256 === hash))
      const any = file => fresh.some(event => (event.items || []).some(item => item.path === file && item.existed !== false))
      // 注入故障后允许没有原文，但不能不声不响：要么有「在、没有原文」的记录，要么提醒里写了这个文件或它的上级。
      const text = output.content[0].text
      const told = (file) => {
        for (let at = file; at.length >= ws.length; at = path.dirname(at)) if (text.includes(`${at}（`) || text.includes(`没能确认 ${at} `)) return true
        return false
      }
      for (const [file, content] of start) {
        if (!content || current(file)?.equals(content)) continue
        stats.startChecked += 1
        // 一条都没有时，要么归在「没有留底」下面，要么说没能确认动手前的内容，除非连它所在的文件夹都没读到。
        if (mode === 'errors' && !has(file, sha(content)) && !any(file)) {
          const [, warned = ''] = text.split('没有留底：')
          const folders = [path.dirname(file), path.dirname(path.dirname(file)), ws]
          if (!warned.split('。没能确认')[0].includes(`${file}（`) && !text.includes(`没能确认 ${file} 动手前的内容有没有留下`) && !folders.some(at => text.includes(`没能确认 ${at} 现在的状态`) || warned.includes(`${at}（`))) problems.push(`没说没有留底 ${name(file)}`)
        }
        if (mode === 'errors' && !has(file, sha(content)) && !any(file) && told(file)) stats.onlyTold += 1
        if (!has(file, sha(content)) && !(mode === 'errors' && (any(file) || told(file)))) problems.push(`起点原文没有记录 ${name(file)}`)
      }
      if (mode === 'plain') for (const [file, versions] of seen) for (const hash of versions.keys()) {
        const now = current(file)
        if (now && sha(now) === hash) continue
        stats.seenChecked += 1
        if (!has(file, hash)) problems.push(`看到过的版本没有记录 ${name(file)}`)
      }
    }
    if (other) { const stop = other; other = null; await stop() }

    // 默认恢复：最后这次命令动过的文件，各选最后一条恢复；开始时就在、中间没有消失过的，恢复后还在。
    const touched = new Set(fresh.flatMap(event => (event.items || []).map(item => item.path)))
    for (const file of touched) {
      const chosen = historyFor(bk, file).at(-1)
      if (!chosen) continue
      const now = current(file)
      try {
        await restore(chosen.item, bk, ws)
        stats.defaultRestored += 1
      } catch (error) {
        stats.refused += 1
        if (chosen.item.sha256 || chosen.item.existed === false) problems.push(`默认恢复失败 ${name(file)} ${error.message}`)
        const left = current(file)
        if (now ? !left?.equals(now) : left) problems.push(`恢复没成却动了文件 ${name(file)}`)
      }
      // 程序自己删掉、开始时又没读到的，没有原文可放回，不算恢复弄丢的。
      if (start.get(file) && !absent.has(file) && !current(file) && (now || chosen.item.sha256)) problems.push(`默认恢复后原有文件没了 ${name(file)}`)
    }
    // 按编号恢复：抽五条。
    const rows = readEvents(bk).flatMap(event => (event.items || []).filter(item => item.sha256 && all.includes(item.path)).map(item => ({ event, item })))
    for (let i = 0; i < 5 && rows.length > 0; i += 1) {
      const { event, item } = pick(rows)
      const row = historyFor(bk, item.path).find(each => each.event.id === event.id)
      try {
        await restore(row.item, bk, ws)
        stats.byIdRestored += 1
        if (sha(current(item.path)) !== item.sha256) problems.push(`按编号恢复内容不对 ${event.id} ${name(item.path)}`)
      } catch (error) {
        problems.push(`按编号恢复失败 ${event.id} ${name(item.path)} ${error.message}`)
      }
    }
  } finally {
    inject = 0
    if (other) await other()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
  return problems
}

console.log(`种子 ${seed} 起，每种模式 ${rounds} 轮，每轮 3 次程序工具调用；${process.platform} Node ${process.version}`)
let failed = 0
const kinds = new Map()
for (const mode of ['plain', 'parallel', 'errors', 'prune', 'two']) {
  let bad = 0
  for (let i = 0; i < rounds; i += 1) {
    const problems = await round(seed + i, mode)
    if (problems.length > 0) bad += 1
    for (const problem of problems) {
      const key = `${mode} ${problem.split(' ')[0]}`
      if (!kinds.has(key)) kinds.set(key, [])
      kinds.get(key).push(`种子 ${seed + i}：${problem}`)
    }
  }
  failed += bad
  console.log(`${mode}：${rounds} 轮，${bad} 轮有问题`)
}
console.log(JSON.stringify(stats))
for (const [kind, list] of kinds) console.log(`${kind}：${list.length} 处\n  ${list.slice(0, 5).join('\n  ')}`)
console.log(failed === 0 ? '全部通过' : `共 ${failed} 轮有问题`)
process.exit(failed === 0 ? 0 : 1)
