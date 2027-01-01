// 交错测试的一方。每走到一步之前停下，等上级说走再走；停住时整个进程都不动。
// 用法：node interleave-child.mjs <store.js 地址> <index.js 地址>，之后每行一个任务。
import fs from 'node:fs'
import path from 'node:path'

const [storeUrl, indexUrl] = process.argv.slice(2)
const { openStore, resolveRoots, restoreItem } = await import(storeUrl)
const { install } = await import(indexUrl)

const real = { ...fs }
const idle = new Int32Array(new SharedArrayBuffer(4))
let buffered = ''

function readLine() {
  const chunk = Buffer.alloc(65536)
  while (!buffered.includes('\n')) {
    let size = 0
    try {
      size = real.readSync(0, chunk)
    } catch (error) {
      if (error.code === 'EAGAIN') { Atomics.wait(idle, 0, 0, 1); continue }
      if (error.code !== 'EOF') throw error
    }
    if (size === 0) process.exit(0)
    buffered += chunk.toString('utf8', 0, size)
  }
  const at = buffered.indexOf('\n')
  const line = buffered.slice(0, at)
  buffered = buffered.slice(at + 1)
  return line
}

const tell = message => real.writeSync(1, `${JSON.stringify(message)}\n`)

let task = null
let passed = new Set()
// 每一步只在第一次走到时停。
function stop(label) {
  if (!task || passed.has(label)) return
  passed.add(label)
  tell({ at: label })
  readLine()
}

const inDir = (target, name) => typeof target === 'string' && path.dirname(target) === path.join(task.backupRoot, name)
const isEvents = target => target === path.join(task.backupRoot, 'events.jsonl')
const isActive = target => target === path.join(task.backupRoot, 'active')
const steps = {
  裁剪: {
    readFileSync: target => isEvents(target) && (passed.has('挪开') ? '复核事件' : '读事件'),
    readdirSync: target => isActive(target) && (passed.has('挪开') ? '复核登记' : '读登记'),
    appendFileSync: target => isEvents(target) && '写 drop',
    renameSync: (from, to) => (inDir(from, 'objects') && inDir(to, 'objects-aside') && '挪开') || (inDir(from, 'objects-aside') && '删除'),
    unlinkSync: target => inDir(target, 'objects-aside') && '删除',
  },
  调用: {
    openSync: target => inDir(target, 'active') && '登记',
    existsSync: target => inDir(target, 'objects') && passed.has('登记') && '核对',
    appendFileSync: target => isEvents(target) && '写事件',
    renameSync: (from, to) => to === task.file && '工具执行',
    unlinkSync: target => inDir(target, 'active') && '撤登记',
  },
}
for (const name of ['readFileSync', 'readdirSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'openSync', 'existsSync']) {
  fs[name] = (...args) => {
    const label = task && steps[task.role === '裁剪' ? '裁剪' : '调用'][name]?.(...args)
    if (label) {
      if (task.role === '恢复' && label === '工具执行') others()
      stop(label)
    }
    return real[name](...args)
  }
}

// 另一个窗口随后写的两条历史，让前面的事件不是最新一条，也有东西可丢。
function others() {
  const current = task
  task = null
  const store = openStore(resolveRoots({ workspaceRoot: current.workspace, backupRoot: current.backupRoot }))
  for (const file of current.others) store.backupTargets('write', { file_path: file }, '另一个窗口')
  task = current
}

const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })
const jobs = {
  裁剪: () => openStore(resolveRoots({ workspaceRoot: task.workspace, backupRoot: task.backupRoot }), { maxBytes: task.maxBytes }).prune(),
  // 一条命令里先新建一个文件、再改一个旧文件，之后命令自己又改了一次。
  命令: async () => {
    const { handler, exec } = caller()
    const outer = exec('bash', { command: 'echo' })
    await handler(outer, async () => {
      await handler(exec('write', { file_path: task.fresh }, outer), async () => { fs.writeFileSync(task.fresh, '新建的内容'); return ok() })
      await handler(exec('write', { file_path: task.file }, outer), async () => { fs.writeFileSync(task.file, '嵌套写成的内容'); return ok() })
      others()
      stop('工具执行')
      fs.writeFileSync(task.file, '命令自己又写成的内容，长一些')
      return ok()
    })
  },
  // 没有外层的写文件工具，一条事件里既有新建又有旧文件。
  单独写: async () => {
    const { handler, exec } = caller()
    const input = `*** Add File: ${task.fresh}\n*** Update File: ${task.file}`
    await handler(exec('apply_patch', { input }), async () => {
      others()
      stop('工具执行')
      fs.writeFileSync(task.fresh, '新建的内容')
      fs.writeFileSync(task.file, '改成的内容')
      return ok()
    })
  },
  恢复: () => { restoreItem(task.item, task.backupRoot, true, task.workspace) },
}

function caller() {
  let handler
  install({ on(event, fn) { handler = fn } }, { workspaceRoot: task.workspace, backupRoot: task.backupRoot })
  const exec = (name, args, parent) => ({
    token: Symbol(name), name, arguments: args, agent: { session: { id: '乙' } }, ...(parent ? { parent: { token: parent.token } } : {}),
  })
  return { handler, exec }
}

while (true) {
  const next = JSON.parse(readLine())
  passed = new Set()
  task = next
  let error = null
  try { await jobs[next.role]() } catch (thrown) { error = thrown.message }
  task = null
  tell({ done: true, error })
}
