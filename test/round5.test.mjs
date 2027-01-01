import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import { codeTargets, historyFor, openStore, readEvents, resolveRoots, restoreItem } from '../lib/store.js'

const childPath = fileURLToPath(new URL('../tools/interleave-child.mjs', import.meta.url))
const storeUrl = new URL('../lib/store.js', import.meta.url).href
const indexUrl = new URL('../index.js', import.meta.url).href

const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const ok = (text = 'ok') => ({ content: [{ type: 'text', text }] })
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
const bytes = (letter, size = 100) => Buffer.alloc(size, letter)
const fail = (code, target) => Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
const listDir = dir => { try { return fs.readdirSync(dir) } catch (error) { if (error.code === 'ENOENT') return []; throw error } }
const samePath = (left, right) => (process.platform === 'win32'
  ? path.resolve(String(left)).toLowerCase() === path.resolve(String(right)).toLowerCase()
  : path.resolve(String(left)) === path.resolve(String(right)))

function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r5-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }) }
}

function fixture(t) {
  const f = folder()
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
  return f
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

const program = (code = '"虚构程序"') => execOf('run_code', { code })
const command = (parent, text = 'echo test') => execOf('bash', { command: text }, parent)
const writeTool = (file, parent) => execOf('write', { file_path: file, content: '' }, parent)

function patch(t, object, name, replacement) {
  const original = object[name]
  const restore = () => { object[name] = original }
  object[name] = replacement(original)
  t.after(restore)
  return restore
}

const objectFile = (f, hash) => path.join(f.backupRoot, 'objects', hash)
const registered = f => listDir(path.join(f.backupRoot, 'active'))
  .flatMap(name => fs.readFileSync(path.join(f.backupRoot, 'active', name), 'utf8').split('\n').filter(Boolean))

// 不指定编号时恢复工具选最后一条。
function restoreDefault(f, file) {
  restoreItem(historyFor(f.backupRoot, file).at(-1).item, f.backupRoot, true, f.workspace)
}

function assertRestores(f, file, content, message) {
  const row = historyFor(f.backupRoot, file).find(item => item.item.sha256 === sha(content))
  assert.ok(row, `${message}：没有能恢复它的事件`)
  restoreItem(row.item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(content), message)
}

// ---------- 一、真实路径解析失败算不清楚 ----------

for (const code of ['EACCES', 'EBUSY']) {
  for (const when of ['写之前', '写之后', '写之前和写之后']) {
    for (const [what, blocked] of [['文件', 'file'], ['工作区', 'workspace']]) {
      test(`【别名/${code}/${when}/${what}】嵌套 write 经目录联接改旧文件，真实路径有一次解析不出来：没有能移走原件的记录`, async (t) => {
        const f = fixture(t)
        const outside = path.join(f.dir, '区外')
        const link = path.join(f.workspace, '联接')
        fs.mkdirSync(outside)
        fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
        const file = path.join(link, '甲.txt')
        fs.writeFileSync(file, A)
        let armed = false
        let hits = 0
        patch(t, fs.realpathSync, 'native', original => (target, ...rest) => {
          if (armed && samePath(target, blocked === 'file' ? file : f.workspace)) {
            armed = false
            hits += 1
            throw fail(code, target)
          }
          return original.call(fs.realpathSync, target, ...rest)
        })
        const handler = hook(f)
        const root = program()
        await handler(root, async () => {
          armed = when !== '写之后'
          await handler(writeTool(file, root), async () => {
            fs.writeFileSync(file, B)
            armed = when !== '写之前'
            return ok()
          })
          return ok()
        })
        assert.equal(hits, when === '写之前和写之后' ? 2 : 1)
        const rows = historyFor(f.backupRoot, file)
        assert.ok(rows.length > 0 && rows.every(({ item }) => item.existed === true), JSON.stringify(rows.map(({ item }) => item)))
        restoreDefault(f, file)
        assert.equal(fs.readFileSync(path.join(outside, '甲.txt'), 'utf8'), A, '区外原件还在，内容是原来的')
        assertRestores(f, file, B, 'B')
      })
    }
  }
}

test('【别名】用另一种写法（短文件名同类）写旧文件，写后解析不出来：没有能移走原件的记录', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', 'CHANGW~1.TXT')
  const long = path.join(f.workspace, '合同', '长文件名.txt')
  fs.writeFileSync(long, A)
  fs.linkSync(long, file)
  let armed = false
  // 系统里不一定开着短文件名：扫描时只列出长名，解析真实路径时短名指向长名。
  patch(t, fs.promises, 'readdir', original => async (target, ...rest) => (await original.call(fs.promises, target, ...rest))
    .filter(entry => entry.name !== path.basename(file)))
  patch(t, fs.realpathSync, 'native', original => (target, ...rest) => {
    if (armed && samePath(target, file)) { armed = false; throw fail('EBUSY', target) }
    return original.call(fs.realpathSync, samePath(target, file) ? long : target, ...rest)
  })
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    await handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); armed = true; return ok() })
    return ok()
  })
  assert.equal(armed, false)
  const rows = historyFor(f.backupRoot, file)
  assert.ok(rows.length > 0 && rows.every(({ item }) => item.existed === true), JSON.stringify(rows.map(({ item }) => item)))
  restoreDefault(f, file)
  assert.equal(fs.readFileSync(file, 'utf8'), A)
})

test('【查不清】结算时原文对象查不清在不在：照样按有原文记，之后能恢复', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const target = objectFile(f, sha(A))
  let blocked = false
  patch(t, fs, 'existsSync', original => name => !(blocked && samePath(name, target)) && original.call(fs, name))
  patch(t, fs, 'statSync', original => (name, ...rest) => {
    if (blocked && samePath(name, target)) throw fail('EACCES', name)
    return original.call(fs, name, ...rest)
  })
  await hook(f)(command(), async () => { fs.writeFileSync(file, B); blocked = true; return ok() })
  blocked = false
  assertRestores(f, file, A, 'A')
})

test('【查不清】程序里写到的工作区外文件查不到状态：再查一次，还不行就提醒，每个路径只提醒一次，任务照常', async (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '区外')
  fs.mkdirSync(outside)
  const [once, always] = ['一次.txt', '一直.txt'].map(name => path.join(outside, name))
  for (const file of [once, always]) fs.writeFileSync(file, A)
  const seen = new Map()
  patch(t, fs, 'statSync', original => (target, ...rest) => {
    const count = seen.get(target) || 0
    seen.set(target, count + 1)
    if (samePath(target, always) || (samePath(target, once) && count === 0)) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
  const code = [once, always, always, path.join(outside, '没有.txt')].map(file => JSON.stringify(file)).join('\n')
  assert.deepEqual(codeTargets(code, f.workspace), [once, always])
  seen.clear()
  const output = await hook(f)(program(code), async () => { fs.writeFileSync(once, B); return ok() })
  assertRestores(f, once, A, 'A')
  const text = output.content[0].text
  assert.equal(text.split(`${always}（`).length - 1, 1, text)
  assert.equal(text.includes('没有.txt'), false, text)
})

// ---------- 二、先登记、后写事件，执行完才撤 ----------

// 记下登记文件和事件文件的动作次序。
function watchOrder(t, f) {
  const log = []
  const active = path.join(f.backupRoot, 'active')
  patch(t, fs, 'appendFileSync', original => (target, data, ...rest) => {
    if (samePath(target, path.join(f.backupRoot, 'events.jsonl'))) {
      const { items } = JSON.parse(data)
      const known = new Set(registered(f))
      for (const item of items) log.push(`事件 ${path.basename(item.path)} ${known.has(item.sha256 || sha(`path\0${process.platform === 'win32' ? item.path.toLowerCase() : item.path}`)) ? '已登记' : '没登记'}`)
    }
    return original.call(fs, target, data, ...rest)
  })
  patch(t, fs, 'unlinkSync', original => (target, ...rest) => {
    if (path.dirname(String(target)) === active) log.push('撤登记')
    return original.call(fs, target, ...rest)
  })
  return log
}

test('【次序】没有外层的写文件工具：登记、写事件、执行、撤登记', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '旧.txt')
  const fresh = path.join(f.workspace, '合同', '新.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const log = watchOrder(t, f)
  for (const target of [file, fresh]) await handler(writeTool(target), async () => { log.push('执行'); return ok() })
  assert.deepEqual(log, ['事件 旧.txt 已登记', '执行', '撤登记', '事件 新.txt 已登记', '执行', '撤登记'])
  await assert.rejects(handler(writeTool(file), async () => { throw new Error('工具失败') }), /工具失败/)
  assert.deepEqual(registered(f), [])
})

test('【次序】命令里写到的、缓存命中的工作区外文件也先登记', async (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '区外.txt')
  fs.writeFileSync(outside, A)
  const handler = hook(f)
  await handler(program(JSON.stringify(outside)), async () => ok())
  const log = watchOrder(t, f)
  await handler(program(JSON.stringify(outside)), async () => { log.push('执行'); return ok() })
  assert.deepEqual(log, ['事件 区外.txt 已登记', '执行', '撤登记'])
})

test('【次序】同一个实例里别的调用还在执行：先结束的不撤它们的登记', async (t) => {
  const f = fixture(t)
  const [one, two] = ['一.txt', '二.txt'].map(name => path.join(f.workspace, '合同', name))
  fs.writeFileSync(one, A)
  fs.writeFileSync(two, B)
  const handler = hook(f)
  let started
  const running = new Promise(resolve => { started = resolve })
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  const first = handler(writeTool(one), async () => { started(); await gate; return ok() })
  await running
  await handler(command(), async () => ok())
  await handler(writeTool(two), async () => ok())
  assert.ok(registered(f).includes(sha(A)))
  finish()
  await first
  assert.deepEqual(registered(f), [])
})

test('【次序】恢复：当前内容先登记再写事件，替换完才撤；失败也撤', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.writeFileSync(file, B)
  const log = watchOrder(t, f)
  let broken = false
  patch(t, fs, 'renameSync', original => (from, to) => {
    if (samePath(to, file)) {
      log.push('替换')
      if (broken) throw fail('EPERM', to)
    }
    return original.call(fs, from, to)
  })
  const [{ item }] = historyFor(f.backupRoot, file)
  restoreItem(item, f.backupRoot, true, f.workspace)
  assert.deepEqual(log, ['事件 甲.txt 已登记', '替换', '撤登记'])
  broken = true
  assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace), /EPERM/)
  assert.deepEqual(registered(f), [])
})

// ---------- 三、裁剪和别的进程交错 ----------

class Peer {
  constructor(t) {
    this.proc = spawn(process.execPath, [childPath, storeUrl, indexUrl], { stdio: ['pipe', 'pipe', 'inherit'] })
    this.lines = readline.createInterface({ input: this.proc.stdout })[Symbol.asyncIterator]()
    this.proc.stdin.on('error', () => {})
    t.after(() => this.proc.kill())
  }

  prepare(task) {
    this.task = task
    this.done = false
    this.error = null
    this.log = []
  }

  // 走一步：做完当前这一步，停在下一步之前。
  async step() {
    if (this.done) return
    this.proc.stdin.write(this.task ? `${JSON.stringify(this.task)}\n` : 'go\n')
    this.task = null
    const { value, done } = await this.lines.next()
    if (done) throw new Error('子进程提前退出')
    const message = JSON.parse(value)
    this.log.push(message.at || '完')
    if (message.done) { this.done = true; this.error = message.error }
  }
}

const TEXTS = { file: bytes('X'), old: bytes('O'), others: [bytes('Z'), bytes('W')], history: [bytes('P'), bytes('Q')] }

function rawEvents(f) {
  return fs.existsSync(path.join(f.backupRoot, 'events.jsonl'))
    ? fs.readFileSync(path.join(f.backupRoot, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

// Windows 上刚写完的文件偶尔被杀毒之类的程序短暂打开，替换会报 EPERM 或 EBUSY。恢复这时应当报错、当前文件不动；
// 核对过没动以后再试，几秒内必须成功，次数记下来。
let lockedRetries = 0
async function restoreRetrying(item, f) {
  const until = Date.now() + 10000
  while (true) {
    const before = fs.existsSync(item.path) ? fs.readFileSync(item.path) : null
    try {
      return restoreItem(item, f.backupRoot, true, f.workspace)
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code)) throw error
      assert.deepEqual(fs.existsSync(item.path) ? fs.readFileSync(item.path) : null, before, '恢复没成，当前文件不动')
      if (Date.now() > until) throw error
      lockedRetries += 1
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

// 甲是裁剪，乙是 role。order 里每个字让那一方走一步，走完了再各自走到底。
// 乙要用的原文早已在对象目录里，没有事件引用。另有几条早先的历史，所以每次裁剪都有东西可丢。
async function interleave(peers, role, order) {
  const f = folder()
  try {
    const at = name => path.join(f.workspace, '合同', name)
    const file = at('旧.txt')
    const fresh = at('新.txt')
    const others = ['别的一.txt', '别的二.txt'].map(name => path.join(f.dir, name)) // 工作区外，乙不会登记它们
    fs.mkdirSync(path.join(f.backupRoot, 'objects'), { recursive: true })
    fs.writeFileSync(file, TEXTS.file)
    others.forEach((name, index) => fs.writeFileSync(name, TEXTS.others[index]))
    for (const content of [TEXTS.file, ...TEXTS.others]) fs.writeFileSync(objectFile(f, sha(content)), content)
    const item = { path: file, rel: '', existed: true, sha256: sha(TEXTS.old) }
    const history = TEXTS.history.map(content => ({ path: path.join(f.dir, '早先.txt'), rel: '', existed: true, sha256: sha(content) }))
    if (role === '恢复') history.unshift(item)
    for (const content of [TEXTS.old, ...TEXTS.history]) fs.writeFileSync(objectFile(f, sha(content)), content)
    fs.writeFileSync(path.join(f.backupRoot, 'events.jsonl'), history
      .map((each, index) => `${JSON.stringify({ id: `ev-00000${index + 1}`, kind: 'file', tool: 'write', sessionId: '早先', items: [each] })}\n`).join(''))
    const { workspace, backupRoot } = f
    const [prune, call] = peers
    prune.prepare({ role: '裁剪', workspace, backupRoot, maxBytes: 150 })
    call.prepare({ role, workspace, backupRoot, file, fresh, others, item })
    await prune.step() // 停在读第一样之前：实例早就打开了，缓存里没有乙的文件，对象也列过了
    if (role !== '恢复') await call.step() // 停在登记之前：开始前的扫描做完了
    const mine = () => rawEvents(f).filter(event => event.sessionId === '乙' || event.tool === 'restore')
    const visible = () => new Set(readEvents(backupRoot).map(event => event.id))
    const lost = () => { const ids = visible(); return mine().filter(event => !ids.has(event.id)).map(event => event.id) }
    let keep = false // 裁剪读登记时乙登记着：写过的事件到最后都要在
    const advance = async (who) => {
      const step = who === '甲' ? prune.log.at(-1) : null
      const holding = call.log.length > 0 && call.log[0] === '登记' && call.log.length > 1 && !call.done
      if (step === '读登记' && holding) keep = true
      await (who === '甲' ? prune : call).step()
      if (!call.done) assert.deepEqual(lost(), [], '乙还在执行，它写过的事件被丢了')
    }
    for (const who of order) await advance(who)
    while (!prune.done) await advance('甲')
    while (!call.done) await advance('乙')
    assert.equal(prune.error, null)
    if (role !== '恢复') assert.equal(call.error, null)
    if (keep) assert.deepEqual(lost(), [], '裁剪读登记时乙还登记着，它的事件到最后也要在')
    const drop = rawEvents(f).filter(event => event.kind === 'prune').flatMap(event => event.drop)
    const after = fs.readFileSync(file)
    if (role === '恢复') {
      // 恢复成了，当前内容就是旧历史；没成，当前内容不动，也没有留下临时文件。
      if (call.error) assert.match(call.error, process.platform === 'win32' ? /备份对象不存在|不在留底记录里|EPERM|EBUSY/ : /备份对象不存在|不在留底记录里/)
      assert.deepEqual(after, call.error ? TEXTS.file : TEXTS.old)
      assert.deepEqual(listDir(path.dirname(file)).filter(name => name.endsWith('.tmp')), [])
    }
    // 每条看得见的事件都直接拿来恢复一遍（不经过按编号查找），逐字节核对。
    const found = []
    for (const event of readEvents(backupRoot)) {
      for (const each of event.items) {
        await restoreRetrying(each, f)
        if (each.existed) assert.equal(sha(fs.readFileSync(each.path)), each.sha256, `${event.id} 恢复出来的内容不对`)
        else assert.equal(fs.existsSync(each.path), false, `${event.id} 没有撤回新建`)
        found.push(`${event.sessionId || event.tool} ${path.basename(each.path)} ${each.existed ? each.sha256.slice(0, 6) : '新建'}`)
      }
    }
    assert.deepEqual(listDir(path.join(backupRoot, 'active')), [])
    return { drop, found, mine: mine().map(event => event.id), log: { 甲: prune.log, 乙: call.log }, error: call.error }
  } catch (error) {
    error.message = `${role} ${order}：甲 ${peers[0].log.join('→')}；乙 ${peers[1].log.join('→')}：${error.message}`
    throw error
  } finally {
    for (const peer of peers) while (!peer.done) await peer.step()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
}

function* orders(first, second, prefix = '') {
  if (first + second === 0) yield prefix
  if (first > 0) yield* orders(first - 1, second, `${prefix}甲`)
  if (second > 0) yield* orders(first, second - 1, `${prefix}乙`)
}

// 甲 7 步：读事件、读登记、写 drop、挪开、复核登记、复核事件、删除。乙 5 步：登记、核对、写事件、工具执行（恢复是替换）、撤登记；
// 恢复多一步：登记之前先把旧原文放到目标旁边，这时它可能正被裁掉。
const PRUNE_STEPS = 7
const CALL_STEPS = { 命令: 5, 单独写: 5, 恢复: 6 }

for (const role of ['命令', '单独写', '恢复']) {
  for (const [name, order] of [
    ['裁剪读完第一样、还没读第二样时，乙登记并写事件', '甲乙乙乙甲甲甲甲甲甲乙乙'],
    ['裁剪读完事件和登记之后，乙才登记、写事件', '甲甲乙乙乙甲甲甲甲甲乙乙'],
  ]) {
    test(`【交错/${role}】${name}：事件不丢，双方结束后能找到，按编号恢复正确`, async (t) => {
      const { drop, found, mine, log } = await interleave([new Peer(t), new Peer(t)], role, role === '恢复' ? order.replace('乙', '乙乙') : order)
      t.diagnostic(JSON.stringify({ drop, found, 乙写的: mine, log }))
      assert.ok(mine.length > 0)
      assert.deepEqual(drop.filter(id => mine.includes(id)), [])
      assert.ok(found.some(row => row.includes(`旧.txt ${sha(TEXTS.file).slice(0, 6)}`)), '旧文件的原文')
      if (role !== '恢复') assert.ok(found.some(row => row.endsWith('新.txt 新建')), '新建能撤回')
    })
  }

  test(`【交错/${role}】裁剪和乙每一步的所有先后都跑一遍`, { timeout: 900000 }, async (t) => {
    const all = [...orders(PRUNE_STEPS, CALL_STEPS[role])]
    assert.equal(all.length, role === '恢复' ? 1716 : 792)
    const tally = { 丢过事件: 0, 丢了乙结束后的: 0, 恢复没成: 0 }
    const seen = new Set()
    let next = 0
    const failures = []
    // 每组两个进程，组数按分到的处理器算。
    const groups = Math.max(1, Math.floor(Number(process.env.HEAVY_CPUS) / 2)) || 2
    await Promise.all(Array.from({ length: groups }, async () => {
      const peers = [new Peer(t), new Peer(t)]
      while (next < all.length) {
        const order = all[next]
        next += 1
        const result = await interleave(peers, role, order).catch((error) => { failures.push(error.message) })
        if (!result) continue
        const { drop, mine, log, error } = result
        if (drop.length > 0) tally.丢过事件 += 1
        if (drop.some(id => mine.includes(id))) tally.丢了乙结束后的 += 1
        if (error) tally.恢复没成 += 1
        for (const label of [...log.甲, ...log.乙]) seen.add(label)
      }
    }))
    t.diagnostic(`${all.length} 种先后：失败 ${failures.length}，${JSON.stringify(tally)}，被短暂占用后重试 ${lockedRetries}`)
    assert.deepEqual(failures.slice(0, 3), [], `${failures.length} 种先后不对`)
    for (const label of ['读事件', '读登记', '写 drop', '挪开', '复核登记', '复核事件', '删除', '登记', '核对', '写事件', '工具执行', '撤登记']) assert.ok(seen.has(label), `没有停在过「${label}」之前`)
    assert.ok(tally.丢了乙结束后的 > 0, '乙结束之后，它的事件是普通历史，可以丢')
  })
}

// ---------- 四、临时文件 ----------

// 随机数固定时，第一次取的名字正好是已有的文件，之后才是新名字。
for (const result of ['缺源', '当前留底失败', '成功']) {
  test(`【临时文件/${result}】目标旁边已有同名文件：字节不变，这次自己的不留下`, (t) => {
    const f = fixture(t)
    const file = path.join(f.workspace, '合同', '甲.txt')
    const store = openStore(f.roots)
    fs.writeFileSync(file, A)
    store.backupTargets('write', { file_path: file }, 's')
    fs.writeFileSync(file, B)
    const [{ item }] = historyFor(f.backupRoot, file)
    const fixed = Buffer.from('aabbccdd', 'hex')
    const planted = [`${file}.${process.pid}.restore.tmp`, `${file}.${process.pid}.aabbccdd.tmp`]
    for (const name of planted) fs.writeFileSync(name, '别人的文件')
    let tries = 0
    patch(t, crypto, 'randomBytes', original => (size) => { tries += 1; return tries === 1 ? fixed : original.call(crypto, size) })
    const before = listDir(path.dirname(file)).sort()
    if (result === '缺源') fs.rmSync(objectFile(f, sha(A)))
    let restore = () => {}
    if (result === '当前留底失败') {
      restore = patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
        if (String(target).endsWith('events.jsonl')) throw fail('EBUSY', target)
        return original.call(fs, target, ...rest)
      })
    }
    const run = () => restoreItem(item, f.backupRoot, true, f.workspace)
    if (result === '成功') run()
    else assert.throws(run, result === '缺源' ? /备份对象不存在/ : /EBUSY/)
    restore()
    assert.equal(fs.readFileSync(file, 'utf8'), result === '成功' ? A : B)
    for (const name of planted) assert.equal(fs.readFileSync(name, 'utf8'), '别人的文件')
    assert.deepEqual(listDir(path.dirname(file)).sort(), before)
  })
}

test('【临时文件】存对象、存索引时名字已经有了：换一个，不覆盖', (t) => {
  const f = fixture(t)
  const store = openStore(f.roots)
  fs.mkdirSync(path.join(f.backupRoot, 'objects'), { recursive: true })
  const planted = [`${objectFile(f, sha(A))}.${process.pid}.aabbccdd.tmp`, path.join(f.backupRoot, `index.json.${process.pid}.aabbccdd.tmp`)]
  for (const name of planted) fs.writeFileSync(name, '别人的文件')
  let tries = 0
  patch(t, crypto, 'randomBytes', original => (size) => { tries += 1; return tries % 2 ? Buffer.from('aabbccdd', 'hex') : original.call(crypto, size) })
  store.storeObjectBuffer(sha(A), Buffer.from(A))
  store.saveIndex()
  assert.equal(tries, 4)
  assert.equal(fs.readFileSync(objectFile(f, sha(A)), 'utf8'), A)
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.backupRoot, 'index.json'), 'utf8')).version, 1)
  for (const name of planted) assert.equal(fs.readFileSync(name, 'utf8'), '别人的文件')
})
