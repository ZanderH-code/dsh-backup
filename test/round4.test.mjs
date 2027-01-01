import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import * as storeModule from '../lib/store.js'

const { codeTargets, historyFor, openStore, readEvents, resolveRoots, restoreItem, restoreSnapshot, snapshotWorkspace } = storeModule
const storeUrl = new URL('../lib/store.js', import.meta.url).href
const indexUrl = new URL('../index.js', import.meta.url).href
const restoreMcpPath = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))

const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const ok = (text = 'ok') => ({ content: [{ type: 'text', text }] })
const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex')
const fail = (code, target) => Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
const samePath = (left, right) => (process.platform === 'win32'
  ? path.resolve(String(left)).toLowerCase() === path.resolve(String(right)).toLowerCase()
  : path.resolve(String(left)) === path.resolve(String(right)))

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r4-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }) }
}

function hook(f, config = {}) {
  let handler = null
  install({ on(event, fn) { if (event === 'tools/execute') handler = fn } }, { workspaceRoot: f.workspace, backupRoot: f.backupRoot, ...config })
  return handler
}

function execOf(name, args, parent = null) {
  const exec = { token: Symbol(name), name, arguments: args, agent: { session: { id: 's' } } }
  if (parent) exec.parent = { token: parent.token, host: undefined }
  return exec
}

const program = (code = '"虚构程序"') => execOf('run_code', { code, description: '测试程序' })
const command = parent => execOf('bash', { command: 'echo test' }, parent)
const writeTool = (file, parent) => execOf('write', { file_path: file, content: '' }, parent)

function patch(t, object, name, replacement) {
  const original = object[name]
  const restore = () => { object[name] = original }
  object[name] = replacement(original)
  t.after(restore)
  return restore
}

const objectFile = (f, hash) => path.join(f.backupRoot, 'objects', hash)
const listDir = dir => { try { return fs.readdirSync(dir) } catch (error) { if (error.code === 'ENOENT') return []; throw error } }

function ageObjects(f) {
  const old = new Date(Date.now() - 3600 * 1000)
  for (const name of listDir(path.join(f.backupRoot, 'objects'))) fs.utimesSync(objectFile(f, name), old, old)
}

function callMcp(f, name, args) {
  const child = spawnSync(process.execPath, [restoreMcpPath], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim()).result
}

function assertRestores(f, file, content, message) {
  const rows = historyFor(f.backupRoot, file)
  const row = rows.find(item => item.item.sha256 === sha(content))
  assert.ok(row, `${message}：没有原文为它的事件 ${JSON.stringify(rows.map(item => [item.event.id, item.event.tool, item.item]))}`)
  const reply = callMcp(f, 'restore_file', { path: file, event_id: row.event.id })
  assert.equal(reply.isError, undefined, JSON.stringify(reply))
  assert.deepEqual(fs.readFileSync(file), Buffer.from(content), message)
}

// ---------- 一、读不到不等于原来没有 ----------

for (const cached of [false, true]) {
  for (const release of ['嵌套执行后能读', '外层结束才能读']) {
    for (const action of ['什么都不做', '程序改它', '程序删它', '程序在旁边新建']) {
      test(`【不确定/${cached ? '有缓存' : '第一次见'}/${release}/${action}】外层先读不到文件夹、嵌套时单个文件查不到状态：没有任何记录能移走原件`, async (t) => {
        const f = fixture(t)
        const dir = path.join(f.workspace, '合同')
        const file = path.join(dir, '甲.txt')
        const fresh = path.join(dir, '新建.txt')
        fs.writeFileSync(file, A)
        const handler = hook(f)
        if (cached) await handler(command(), async () => ok())
        let dirBlocked = true
        let fileBlocked = false
        patch(t, fs.promises, 'readdir', original => (target, ...rest) => (dirBlocked && samePath(target, dir)
          ? Promise.reject(fail('EACCES', target)) : original.call(fs.promises, target, ...rest)))
        patch(t, fs.promises, 'stat', original => (target, ...rest) => (fileBlocked && samePath(target, file)
          ? Promise.reject(fail('EBUSY', target)) : original.call(fs.promises, target, ...rest)))
        patch(t, fs, 'statSync', original => (target, ...rest) => {
          if (fileBlocked && samePath(target, file)) throw fail('EBUSY', target)
          return original.call(fs, target, ...rest)
        })
        const root = program()
        await handler(root, async () => {
          dirBlocked = false
          fileBlocked = true
          await handler(command(root), async () => {
            if (release === '嵌套执行后能读') fileBlocked = false
            return ok()
          })
          if (action === '程序改它') fs.writeFileSync(file, B)
          if (action === '程序删它') fs.unlinkSync(file)
          if (action === '程序在旁边新建') fs.writeFileSync(fresh, C)
          fileBlocked = false
          return ok()
        })
        const rows = historyFor(f.backupRoot, file)
        assert.ok(rows.every(row => row.item.existed === true), JSON.stringify(rows.map(row => row.item)))
        for (const { item } of rows.filter(row => !row.item.sha256)) assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace))
        const reply = callMcp(f, 'restore_file', { path: file })
        if (action === '什么都不做' || action === '程序在旁边新建') {
          assert.equal(fs.readFileSync(file, 'utf8'), A)
        } else if (release === '嵌套执行后能读' || (cached && action === '程序删它')) {
          assert.equal(reply.isError, undefined, JSON.stringify(reply))
          assert.equal(fs.readFileSync(file, 'utf8'), A, '看到过的原文能恢复')
        } else if (action === '程序改它') {
          assert.equal(reply.isError, true, JSON.stringify(reply))
          assert.equal(fs.readFileSync(file, 'utf8'), B)
        }
        if (action === '程序在旁边新建') {
          const created = historyFor(f.backupRoot, fresh)
          assert.ok(created.length > 0 && created.every(row => row.item.existed === true && !row.item.sha256), '外层没读到这个文件夹，不能说它原来没有')
        }
      })
    }
  }
}

test('【不确定】外层开始时确定没有、嵌套命令那次读不到：真新建的文件仍能撤回', async (t) => {
  const f = fixture(t)
  const dir = path.join(f.workspace, '合同')
  const file = path.join(dir, '新建.txt')
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    const restore = patch(t, fs.promises, 'readdir', original => (target, ...rest) => (samePath(target, dir)
      ? Promise.reject(fail('EACCES', target)) : original.call(fs.promises, target, ...rest)))
    await handler(command(root), async () => ok())
    restore()
    fs.writeFileSync(file, B)
    return ok()
  })
  assert.deepEqual(historyFor(f.backupRoot, file).map(row => [row.event.tool, row.item.existed]), [['run_code', false]])
  assert.equal(callMcp(f, 'restore_file', { path: file }).isError, undefined)
  assert.equal(fs.existsSync(file), false)
})

test('【不确定】开始时列到了、转眼查不到的文件：不当成原来没有', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '正在替换.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  let armed = true
  patch(t, fs.promises, 'stat', original => (target, ...rest) => {
    if (armed && samePath(target, file)) { armed = false; return Promise.reject(fail('ENOENT', target)) }
    return original.call(fs.promises, target, ...rest)
  })
  await handler(command(), async () => ok())
  assert.ok(historyFor(f.backupRoot, file).every(row => row.item.existed === true))
  callMcp(f, 'restore_file', { path: file })
  assert.equal(fs.readFileSync(file, 'utf8'), A)
})

for (const original of ['有原文', '没有原文']) {
  test(`【起点/${original}】开始时就在的文件，嵌套命令删掉、外层又写了一个：没有能移走它的记录`, async (t) => {
    const f = fixture(t)
    const file = path.join(f.workspace, '合同', '甲.txt')
    fs.writeFileSync(file, original === '有原文' ? A : 'x'.repeat(200))
    const handler = hook(f, { maxFileBytes: 100 })
    const root = program()
    await handler(root, async () => {
      await handler(command(root), async () => { fs.unlinkSync(file); return ok() })
      fs.writeFileSync(file, B)
      return ok()
    })
    const rows = historyFor(f.backupRoot, file)
    assert.ok(rows.length > 0 && rows.every(row => row.item.existed === true), JSON.stringify(rows.map(row => row.item)))
    const reply = callMcp(f, 'restore_file', { path: file })
    if (original === '有原文') {
      assert.equal(reply.isError, undefined, JSON.stringify(reply))
      assert.equal(fs.readFileSync(file, 'utf8'), A)
      assertRestores(f, file, B, '恢复前的内容也留了底')
    } else {
      assert.equal(reply.isError, true, JSON.stringify(reply))
      assert.equal(fs.readFileSync(file, 'utf8'), B)
    }
  })
}

test('【起点】外层程序删了甲，嵌套 write 又新建：先记下原文 A，A 能单独选', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    fs.unlinkSync(file)
    await handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); return ok() })
    return ok()
  })
  assert.deepEqual(historyFor(f.backupRoot, file).map(row => [row.event.tool, row.item.existed, row.item.sha256 || null]),
    [['run_code', true, sha(A)], ['write', false, null]])
  assertRestores(f, file, A, 'A')
})

test('【起点】嵌套时事件写不进去：没算记过，外层结束时补上', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    const restore = patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
      if (String(target).endsWith('events.jsonl')) throw fail('EBUSY', target)
      return original.call(fs, target, ...rest)
    })
    await handler(command(root), async () => { fs.writeFileSync(file, B); return ok() })
    restore()
    fs.writeFileSync(file, C)
    return ok()
  })
  assertRestores(f, file, A, 'A')
  assertRestores(f, file, B, 'B')
})

test('【不确定】外层没读到文件夹，期间别的会话看到缓存里那版还在，之后才被改：那一版能恢复', async (t) => {
  const f = fixture(t)
  const dir = path.join(f.workspace, '合同')
  const file = path.join(dir, '甲.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => ok())
  let blocked = true
  patch(t, fs.promises, 'readdir', original => (target, ...rest) => {
    if (blocked && samePath(target, dir)) { blocked = false; return Promise.reject(fail('EACCES', target)) }
    return original.call(fs.promises, target, ...rest)
  })
  await handler(program(), async () => {
    await handler(command(), async () => ok()) // 没有外层关系的另一个会话
    fs.writeFileSync(file, B)
    return ok()
  })
  assertRestores(f, file, A, 'A')
})

// ---------- 二、裁剪选哪些事件丢 ----------

// 每个 rows 项：content 为原文，null 为新建文件。登记用本进程的号写在 active/ 里，和别的进程看到的一样。
function pruneCase(t, rows, { maxBytes, active = [] }) {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '裁剪.bin')
  fs.mkdirSync(path.join(f.backupRoot, 'objects'), { recursive: true })
  const lines = rows.map((content, index) => {
    if (content) fs.writeFileSync(objectFile(f, sha(content)), content)
    return JSON.stringify({
      id: `ev-${String(index + 1).padStart(6, '0')}`, ts: new Date().toISOString(), kind: 'file', tool: 'write', sessionId: null,
      items: [content ? { path: file, rel: '', existed: true, sha256: sha(content) } : { path: file, rel: '', existed: false }], skipped: [],
    })
  })
  fs.writeFileSync(path.join(f.backupRoot, 'events.jsonl'), `${lines.join('\n')}\n`)
  if (active.length > 0) {
    fs.mkdirSync(path.join(f.backupRoot, 'active'))
    fs.writeFileSync(path.join(f.backupRoot, 'active', `${process.pid}-1-${Date.now()}-x`), `\n${active.map(sha).join('\n')}\n`)
  }
  ageObjects(f)
  const size = () => listDir(path.join(f.backupRoot, 'objects')).reduce((sum, name) => sum + fs.statSync(objectFile(f, name)).size, 0)
  const before = size()
  openStore(f.roots, { maxBytes }).prune()
  const kept = readEvents(f.backupRoot).map(event => Number(event.id.slice(3)))
  const freed = before - size()
  for (const number of kept) {
    const content = rows[number - 1]
    if (!content) continue
    fs.writeFileSync(file, '现在的内容')
    const reply = callMcp(f, 'restore_file', { path: file, event_id: `ev-${String(number).padStart(6, '0')}` })
    assert.equal(reply.isError, undefined, JSON.stringify(reply))
    assert.deepEqual(fs.readFileSync(file), content, `第 ${number} 条`)
  }
  return { kept, freed }
}

const bytes = (letter, size = 100) => Buffer.alloc(size, letter)

test('【裁剪】最老一条是新建文件：不会停住，接着往后丢到装得下', (t) => {
  assert.deepEqual(pruneCase(t, [null, bytes('a'), bytes('b'), bytes('c')], { maxBytes: 200 }), { kept: [3, 4], freed: 100 })
})

test('【裁剪】最老几条的原文和最新一条共用：丢它们腾不出空间，全部留下', (t) => {
  assert.deepEqual(pruneCase(t, [bytes('a'), bytes('a'), bytes('a', 100)], { maxBytes: 50 }), { kept: [1, 2, 3], freed: 0 })
})

test('【裁剪】后面腾不出空间的都留下，只丢到最后一条确实腾出空间的为止', (t) => {
  assert.deepEqual(pruneCase(t, [bytes('b'), null, bytes('z'), null, bytes('z')], { maxBytes: 50 }), { kept: [2, 3, 4, 5], freed: 100 })
})

test('【裁剪】全部受保护：什么都不丢', (t) => {
  const rows = [bytes('a'), bytes('b'), bytes('c')]
  assert.deepEqual(pruneCase(t, rows, { maxBytes: 50, active: rows }), { kept: [1, 2, 3], freed: 0 })
})

test('【裁剪】混合：受保护的跳过，两条共用的要都丢了才算腾出，装得下就停', (t) => {
  const rows = [bytes('p'), null, bytes('s'), bytes('q'), bytes('s'), bytes('r'), bytes('n')]
  assert.deepEqual(pruneCase(t, rows, { maxBytes: 300, active: [bytes('p')] }), { kept: [1, 6, 7], freed: 200 })
})

test('【裁剪】登记了、还没有事件引用的原文算进占用，但不删', (t) => {
  const f = fixture(t)
  const rows = [bytes('a'), bytes('b'), bytes('c')]
  const pending = bytes('w', 150)
  const objects = new Map([...rows, pending].map(content => [sha(content), content.length]))
  const events = rows.map((content, index) => ({ id: `ev-${index + 1}`, items: [{ sha256: sha(content) }] }))
  assert.deepEqual(storeModule.eventsToDrop(events, objects, new Set([sha(pending)]), 350), ['ev-1'])
  assert.deepEqual(storeModule.eventsToDrop(events, objects, new Set(), 300), [])
  assert.ok(f)
})

test('【裁剪】同一进程两条命令都从 A 开始，先后写成 B、C，容量很小：A、B 都能按号恢复', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.bin')
  const [a, b, c] = [bytes('a'), bytes('b', 110), bytes('c', 120)]
  fs.writeFileSync(file, a)
  const handler = hook(f, { maxBytes: 50 })
  let inside
  const started = new Promise(resolve => { inside = resolve })
  let go
  const gate = new Promise(resolve => { go = resolve })
  const two = handler(command(), async () => { inside(); await gate; fs.writeFileSync(file, c); return ok() })
  await started
  await handler(command(), async () => { fs.writeFileSync(file, b); return ok() })
  ageObjects(f)
  go()
  await two
  assertRestores(f, file, b, 'B')
  assertRestores(f, file, a, 'A')
})

// ---------- 三、登记 ----------

function child(t, code, args) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  const waiting = []
  const check = () => { for (const item of waiting) if (out.includes(item.text)) item.resolve() }
  proc.stdout.on('data', (chunk) => { out += String(chunk); check() })
  proc.stderr.on('data', (chunk) => { err += String(chunk) })
  const exit = new Promise((resolve, reject) => proc.on('exit', status => (status === 0 ? resolve(out) : reject(new Error(`exit ${status}: ${err}`)))))
  exit.catch(() => {})
  t.after(() => { proc.kill() })
  return {
    exit,
    said: text => Promise.race([new Promise(resolve => { waiting.push({ text, resolve }); check() }), exit.then(() => { throw new Error(`没等到 ${text}：${out}`) })]),
    say: text => proc.stdin.write(text),
  }
}

test('【两个进程】甲停在命令执行中，起点原文早就存好；乙触发裁剪：甲结束后原文照样写进事件、能恢复', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  const other = path.join(f.workspace, '合同', '乙.txt')
  const a = bytes('A', 300)
  fs.writeFileSync(file, a)
  fs.writeFileSync(other, '乙 0')
  await hook(f)(command(), async () => ok())
  ageObjects(f)
  const first = child(t, `
    import fs from 'node:fs'
    import { install } from ${JSON.stringify(indexUrl)}
    const [workspaceRoot, backupRoot, file] = process.argv.slice(1)
    let handler
    install({ on(event, fn) { handler = fn } }, { workspaceRoot, backupRoot })
    await handler({ token: Symbol('t'), name: 'bash', arguments: { command: 'echo' } }, async () => {
      fs.writeFileSync(file, '甲进程改后的内容')
      console.log('RUNNING')
      await new Promise(resolve => process.stdin.once('data', resolve))
      return { content: [] }
    })
    process.exit(0)
  `, [f.workspace, f.backupRoot, file])
  await first.said('RUNNING')
  const registrations = listDir(path.join(f.backupRoot, 'active'))
  const second = hook(f, { maxBytes: 100 })
  for (let index = 1; index <= 3; index += 1) {
    await second(command(), async () => { fs.writeFileSync(other, '乙'.repeat(30 + index)); return ok() })
    ageObjects(f)
  }
  assert.ok(readEvents(f.backupRoot).length > 0)
  first.say('go\n')
  await first.exit
  assertRestores(f, file, a, '甲进程的起点原文')
  assert.equal(registrations.length, 1, '执行期间登记文件在')
  assert.deepEqual(listDir(path.join(f.backupRoot, 'active')), [], '结束后登记都撤了')
})

test('【两个进程】各写 200 次并不停裁剪：丢掉的都腾出了空间，留下的每条都能按号恢复真实内容', async (t) => {
  const f = fixture(t)
  const code = `
    import crypto from 'node:crypto'
    import fs from 'node:fs'
    import path from 'node:path'
    import { openStore, resolveRoots } from ${JSON.stringify(storeUrl)}
    const [workspaceRoot, backupRoot, id] = process.argv.slice(1)
    const store = openStore(resolveRoots({ workspaceRoot, backupRoot }), { maxBytes: 20000 })
    const file = path.join(workspaceRoot, id + '.bin')
    for (let i = 0; i < 200; i += 1) {
      fs.writeFileSync(file, (id + '-' + i).padEnd(100, '.'))
      fs.utimesSync(file, i + 1, i + 1) // 每次写都有不同的修改时间，不受文件系统时间精度影响
      const { warnings } = store.backupTargets('write', { file_path: file }, id)
      if (warnings.length) throw new Error(warnings.join())
    }
  `
  await Promise.all(['p1', 'p2'].map(id => child(t, code, [f.workspace, f.backupRoot, id]).exit))
  const lines = fs.readFileSync(path.join(f.backupRoot, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(lines.filter(row => row.kind !== 'prune').length, 400, '裁剪不改旧行')
  const events = readEvents(f.backupRoot)
  assert.equal(new Set(events.map(event => event.id)).size, events.length)
  assert.ok(events.length >= 195 && events.length <= 205, `上限 20000 字节、每份 100 字节，应留 200 条左右，实际 ${events.length}`)
  const kept = new Set(events.map(event => event.items[0].sha256))
  for (const hash of kept) assert.equal(sha(fs.readFileSync(objectFile(f, hash))), hash)
  openStore(f.roots, { maxBytes: 20000 }).prune()
  const left = readEvents(f.backupRoot)
  const leftHashes = new Set(left.map(event => event.items[0].sha256))
  for (const row of lines.filter(item => item.items)) {
    const hash = row.items[0].sha256
    assert.equal(fs.existsSync(objectFile(f, hash)), leftHashes.has(hash), '丢掉的对象已删，留下的都在')
  }
  for (const event of [left[0], left[Math.floor(left.length / 2)], left.at(-1)]) {
    const [item] = event.items
    const content = fs.readFileSync(objectFile(f, item.sha256))
    assert.equal(callMcp(f, 'restore_file', { path: item.path, event_id: event.id }).isError, undefined)
    assert.deepEqual(fs.readFileSync(item.path), content)
  }
})

test('【登记】扫描之后、登记之前对象刚被别的进程删掉：执行工具前补存', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => ok())
  let removed = false
  patch(t, fs, 'openSync', original => (target, ...rest) => {
    if (!removed && path.basename(path.dirname(String(target))) === 'active') {
      removed = true
      for (const name of listDir(path.join(f.backupRoot, 'objects'))) fs.unlinkSync(objectFile(f, name))
    }
    return original.call(fs, target, ...rest)
  })
  await handler(command(), async () => {
    assert.equal(removed, true)
    assert.ok(fs.existsSync(objectFile(f, sha(A))), '执行工具前原文已在正常位置')
    fs.writeFileSync(file, B)
    return ok()
  })
  assertRestores(f, file, A, 'A')
})

test('【登记】裁剪刚挪开对象、别的进程就登记了它：放回原位，不删', (t) => {
  const f = fixture(t)
  const store = openStore(f.roots, { maxBytes: 100000 })
  const wanted = bytes('w')
  for (const content of [wanted, bytes('x'), bytes('y')]) store.storeObjectBuffer(sha(content), content)
  ageObjects(f)
  let registered = false
  patch(t, fs, 'renameSync', original => (from, to) => {
    original.call(fs, from, to)
    if (samePath(from, objectFile(f, sha(wanted)))) {
      registered = true
      fs.mkdirSync(path.join(f.backupRoot, 'active'), { recursive: true })
      fs.writeFileSync(path.join(f.backupRoot, 'active', `${process.pid}-1-${Date.now()}-late`), `\n${sha(wanted)}\n`)
    }
  })
  store.limits.maxBytes = 1
  store.prune()
  assert.equal(registered, true)
  assert.deepEqual(listDir(path.join(f.backupRoot, 'objects')), [sha(wanted)])
})

test('【登记】恢复工具刚存好当前文件、还没写事件，就被别的进程裁掉：写完事件后补存', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.writeFileSync(file, B)
  const [{ item }] = historyFor(f.backupRoot, file)
  const restore = patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (String(target).endsWith('events.jsonl')) fs.rmSync(objectFile(f, sha(B)), { force: true })
    return original.call(fs, target, ...rest)
  })
  restoreItem(item, f.backupRoot, true, f.workspace)
  restore()
  assert.equal(fs.readFileSync(file, 'utf8'), A)
  assertRestores(f, file, B, 'B')
})

test('【登记】上次裁剪中断，对象停在旁边：恢复读得到；下次裁剪有人用的放回、没人用的删掉', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.writeFileSync(file, B)
  const aside = path.join(f.backupRoot, 'objects-aside')
  fs.mkdirSync(aside, { recursive: true })
  fs.renameSync(objectFile(f, sha(A)), path.join(aside, `${sha(A)}.999999.abc`))
  fs.writeFileSync(path.join(aside, `${sha(C)}.999999.abc`), C)
  assertRestores(f, file, A, 'A')
  store.prune()
  assert.deepEqual(listDir(aside), [])
  assert.ok(fs.existsSync(objectFile(f, sha(A))))
  assert.equal(fs.existsSync(objectFile(f, sha(C))), false)
})

test('【登记】进程已不在、或写于上次开机的登记会回收；读不了的登记在，就什么都不删', (t) => {
  const f = fixture(t)
  const store = openStore(f.roots, { maxBytes: 100000 })
  const contents = { 已退出: bytes('d'), 上次开机: bytes('u'), 还在用: bytes('l') }
  for (const content of Object.values(contents)) store.storeObjectBuffer(sha(content), content)
  ageObjects(f)
  const active = path.join(f.backupRoot, 'active')
  fs.mkdirSync(active, { recursive: true })
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  const uptime = Math.floor(os.uptime())
  fs.writeFileSync(path.join(active, `${dead}-${uptime}-${Date.now()}-a`), `\n${sha(contents.已退出)}\n`)
  fs.writeFileSync(path.join(active, `${process.pid}-${uptime + 100000}-${Date.now()}-b`), `\n${sha(contents.上次开机)}\n`)
  const live = `${process.pid}-${uptime}-${Date.now()}-c`
  fs.writeFileSync(path.join(active, live), `\n${sha(contents.还在用)}\n`)
  store.limits.maxBytes = 1
  const restore = patch(t, fs, 'readFileSync', original => (target, ...rest) => {
    if (String(target).endsWith(live)) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
  assert.throws(() => store.prune(), /EBUSY/)
  assert.equal(listDir(path.join(f.backupRoot, 'objects')).length, 3)
  restore()
  store.prune()
  assert.deepEqual(listDir(active), [live])
  assert.deepEqual(listDir(path.join(f.backupRoot, 'objects')), [sha(contents.还在用)])
})

test('【登记】核对时列不出对象目录：逐个核对，不会卡住', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '0.txt')
  for (let index = 0; index < 150; index += 1) fs.writeFileSync(path.join(f.workspace, '合同', `${index}.txt`), `原文 ${index}`)
  patch(t, fs.promises, 'readdir', original => (target, ...rest) => (samePath(target, path.join(f.backupRoot, 'objects'))
    ? Promise.reject(fail('EACCES', target)) : original.call(fs.promises, target, ...rest)))
  await hook(f)(command(), async () => { fs.writeFileSync(file, B); return ok() })
  assertRestores(f, file, '原文 0', '原文 0')
})

test('【登记】写不进去：任务照常执行，只加提醒，留底不受影响', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  fs.mkdirSync(f.backupRoot, { recursive: true })
  fs.writeFileSync(path.join(f.backupRoot, 'active'), '占住这个名字')
  const output = await hook(f)(command(), async () => { fs.writeFileSync(file, B); return ok() })
  assert.match(output.content[0].text, /^ok\n\n提醒：这次的留底没能受到保护/)
  fs.rmSync(path.join(f.backupRoot, 'active')) // 恢复要先登记当前内容
  assertRestores(f, file, A, 'A')
})

test('【登记】每个 Store 一个文件、只追加：嵌套调用不重写，执行期间看到过又被换掉的版本也登记', async (t) => {
  const f = fixture(t)
  const files = ['1', '2', '3'].map(name => path.join(f.workspace, '合同', `${name}.txt`))
  files.forEach((file, index) => fs.writeFileSync(file, `原文 ${index}`))
  const handler = hook(f)
  const root = program()
  const registered = () => {
    const names = listDir(path.join(f.backupRoot, 'active'))
    assert.equal(names.length, 1)
    return fs.readFileSync(path.join(f.backupRoot, 'active', names[0]), 'utf8').split('\n').filter(Boolean)
  }
  await handler(root, async () => {
    const before = registered()
    assert.deepEqual([...before].sort(), files.map((_, index) => sha(`原文 ${index}`)).sort())
    await handler(command(root), async () => { fs.writeFileSync(files[0], B); return ok() })
    await handler(writeTool(files[0], root), async () => { fs.writeFileSync(files[0], C); return ok() })
    assert.deepEqual(registered(), [...before, sha(B), sha(C)])
    return ok()
  })
  assert.deepEqual(listDir(path.join(f.backupRoot, 'active')), [])
})

// ---------- 四、路径解码 ----------

test('【路径】转义写出来的「..」：区外旧文件有留底、能恢复；同段里越界转义不影响正常路径', async (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '外部')
  fs.mkdirSync(outside)
  const file = path.join(outside, '甲.txt')
  const plain = path.join(outside, '乙.txt')
  const dir = outside.replaceAll('\\', '/')
  const literals = {
    十六进制: `"${dir}/不存在/\\x2e\\x2e/甲.txt"`,
    四位: `"${dir}/不存在/\\u002e\\u002E/甲.txt"`,
    花括号: `"${dir}/不存在/\\u{2e}\\u{002e}/甲.txt"`,
    反斜杠点: `"${dir}/不存在/\\.\\./甲.txt"`,
    混合: `'${dir}/不存在/.\\x2e/甲.txt'`,
    续行隔开: `"${dir}/不存在/.\\\n./甲.txt"`,
    分隔符也转义: `"${dir}/不存在\\x2f\\x2e.\\u002f甲.txt"`,
    两级: `\`${dir}/没有/也没有/\\x2e./.\\x2e/甲.txt\``,
    后面还有转义引号: `"${dir}/不存在/\\x2e\\x2e/甲.txt"; const s = "{\\"/没有/甲\\": 1}"`,
  }
  for (const [name, literal] of Object.entries(literals)) {
    fs.writeFileSync(file, `${name} 的旧稿`)
    fs.writeFileSync(plain, '乙的旧稿')
    const code = `const bad = "${dir}/\\u{110000}/甲.txt"\nfs.writeFileSync(${literal}, "新稿")\nfs.writeFileSync("${dir}/乙.txt", "新稿")`
    assert.deepEqual(codeTargets(code, f.workspace), [file, plain], name)
    await hook(f)(program(code), async () => {
      // 用同一个字面量真的写一次；Windows 会自己抵消不存在的一级，Linux 内核不会，所以先归一化。
      // eslint-disable-next-line no-new-func
      const target = Function(`return ${literal.split('; const')[0]}`)()
      fs.writeFileSync(process.platform === 'win32' ? target : path.normalize(target), '新稿')
      fs.writeFileSync(plain, '新稿')
      return ok()
    })
    assert.equal(fs.readFileSync(file, 'utf8'), '新稿', name)
    assertRestores(f, file, `${name} 的旧稿`, name)
  }
  assertRestores(f, plain, '乙的旧稿', '同段的正常路径')
})

test('【路径】大量转义引号共用一个闭合引号、末尾还有「..」：不反复重读后半截', (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '外部')
  fs.mkdirSync(outside)
  const file = path.join(outside, '甲.txt')
  fs.writeFileSync(file, A)
  const slash = file.replaceAll('\\', '/')
  const many = '\\"/虚构/甲.txt\\",'.repeat(400) // 旧做法的耗时随长度三次方增长，这个长度就要好几秒；1 MB 的耗时见 bench-events.mjs
  const started = Date.now()
  assert.deepEqual(codeTargets(`"${many}/../x"; fs.writeFileSync("${slash}", "新稿")`, f.workspace), [file])
  assert.ok(Date.now() - started < 2000, `用了 ${Date.now() - started} 毫秒`)
})

// ---------- 五、快照保持原来的行为 ----------

test('【快照】建快照时有文件读不了：抛错，不留下缺项的快照', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const restore = patch(t, fs, 'readFileSync', original => (target, ...rest) => {
    if (samePath(target, file)) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
  assert.throws(() => snapshotWorkspace('pwsh', 's', f.roots), /EBUSY/)
  restore()
  assert.deepEqual(readEvents(f.backupRoot), [])
  const snapshot = snapshotWorkspace('pwsh', 's', f.roots)
  fs.writeFileSync(file, B)
  restoreSnapshot(snapshot, f.backupRoot, f.workspace)
  assert.equal(fs.readFileSync(file, 'utf8'), A)
})
