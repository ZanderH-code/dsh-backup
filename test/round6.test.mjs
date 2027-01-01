import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import { historyFor, openStore, readEvents, resolveRoots, restoreItem, restoreSnapshot, snapshotWorkspace } from '../lib/store.js'

const mcpPath = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))
const cliPath = fileURLToPath(new URL('../bin/restore.mjs', import.meta.url))

const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const UNPROTECTED = '这次的留底没能受到保护，别的程序清理留底时可能把它删掉，不保证能撤回这次改动'
const NOT_RESTORED = '没能保护当前内容，恢复没有进行，当前文件没有改动。可以稍后再试。'
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
const fail = (code, target) => Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
const samePath = (left, right) => (process.platform === 'win32'
  ? path.resolve(String(left)).toLowerCase() === path.resolve(String(right)).toLowerCase()
  : path.resolve(String(left)) === path.resolve(String(right)))
const count = (text, part) => text.split(part).length - 1
const textOf = output => output.content[0].text

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r6-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }), file: path.join(workspace, '合同', '甲.txt') }
}

function hook(f) {
  let handler = null
  install({ on(event, fn) { if (event === 'tools/execute') handler = fn } }, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
  return handler
}

function execOf(name, args, parent = null) {
  const exec = { token: Symbol(name), name, arguments: args, agent: { session: { id: 's' } } }
  if (parent) exec.parent = { token: parent.token, host: undefined }
  return exec
}

const program = (code = '"虚构程序"') => execOf('run_code', { code })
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
const activeDir = f => path.join(f.backupRoot, 'active')

// 登记目录能列、不能新建文件。control.on 可以中途改。
function denyRegistration(t, f, control = { on: true }) {
  patch(t, fs, 'openSync', original => (target, ...rest) => {
    if (control.on && samePath(path.dirname(String(target)), activeDir(f))) throw fail('EACCES', target)
    return original.call(fs, target, ...rest)
  })
  return control
}

// 某个路径接下来 times 次查询报错。
function failTimes(t, object, name, file, times = 1) {
  const control = { left: times }
  patch(t, object, name, original => (target, ...rest) => {
    if (control.left > 0 && samePath(target, file)) {
      control.left -= 1
      const error = fail('EACCES', target)
      if (object === fs.promises) return Promise.reject(error)
      throw error
    }
    return original.call(object, target, ...rest)
  })
  return control
}

// 先有 A 的历史，当前是 B。
function withHistory(f) {
  fs.writeFileSync(f.file, A)
  openStore(f.roots).backupTargets('write', { file_path: f.file }, 's')
  fs.writeFileSync(f.file, B)
  return historyFor(f.backupRoot, f.file)[0].item
}

function callMcp(f, name, args) {
  const child = spawnSync(process.execPath, [mcpPath], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim()).result
}

// ---------- 一、恢复：登记不成就不动当前文件 ----------

for (const pruned of [false, true]) for (const what of ['恢复旧内容', '撤回新建']) {
  test(`【恢复/登记失败/${what}】${pruned ? '同时有别的实例在裁剪：报错，当前文件不变，没有恢复事件，不留临时文件' : '没有别的实例：报错，当前文件不变，不多记事件，不留临时文件；登记好了再来能恢复、能撤回'}`, (t) => {
    const f = fixture(t)
    const item = withHistory(f)
    const events = readEvents(f.backupRoot).length
    const other = path.join(f.dir, '别的.txt')
    fs.writeFileSync(other, C)
    const pruner = openStore(f.roots, { maxBytes: 1 })
    let prunes = 0
    const prune = () => {
      if (!pruned) return
      prunes += 1
      pruner.backupTargets('write', { file_path: other }, '别的实例')
    }
    const control = { on: true }
    patch(t, fs, 'openSync', original => (target, ...rest) => {
      if (!samePath(path.dirname(String(target)), activeDir(f)) || !control.on) return original.call(fs, target, ...rest)
      prune()
      throw fail('EACCES', target)
    })
    // 要是仍去替换或移走当前文件，就在那之前再裁一次。
    patch(t, fs, 'renameSync', original => (from, to) => {
      if (control.on && samePath(to, f.file)) prune()
      return original.call(fs, from, to)
    })
    patch(t, fs, 'unlinkSync', original => (target) => {
      if (control.on && samePath(target, f.file)) prune()
      return original.call(fs, target)
    })
    const row = what === '撤回新建' ? { path: f.file, existed: false } : item
    assert.throws(() => restoreItem(row, f.backupRoot, true, f.workspace), { message: NOT_RESTORED })
    assert.deepEqual(fs.readFileSync(f.file), Buffer.from(B))
    assert.equal(prunes, pruned ? 1 : 0)
    assert.equal(readEvents(f.backupRoot).filter(event => event.tool === 'restore').length, 0)
    if (!pruned) assert.equal(readEvents(f.backupRoot).length, events)
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['甲.txt'])
    if (pruned) return
    control.on = false
    assert.deepEqual(restoreItem(row, f.backupRoot, true, f.workspace), { removed: what === '撤回新建', backedUp: true })
    if (what === '撤回新建') assert.equal(fs.existsSync(f.file), false)
    else assert.equal(fs.readFileSync(f.file, 'utf8'), A)
    restoreItem(historyFor(f.backupRoot, f.file).at(-1).item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(f.file), Buffer.from(B))
  })
}

test('【恢复/登记失败】当前文件不在，没有内容要保护：照常恢复', (t) => {
  const f = fixture(t)
  const item = withHistory(f)
  fs.unlinkSync(f.file)
  denyRegistration(t, f)
  assert.deepEqual(restoreItem(item, f.backupRoot, true, f.workspace), { removed: false, backedUp: false })
  assert.equal(fs.readFileSync(f.file, 'utf8'), A)
})

test('【恢复/登记失败】快照恢复：停在没能保护的那个文件，它不变', (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const snapshot = snapshotWorkspace('pwsh', 's', f.roots)
  fs.writeFileSync(f.file, B)
  denyRegistration(t, f)
  assert.throws(() => restoreSnapshot(snapshot, f.backupRoot, f.workspace), { message: NOT_RESTORED })
  assert.equal(fs.readFileSync(f.file, 'utf8'), B)
})

test('【恢复/入口】登记失败两个入口都说恢复失败、不说能撤回；登记正常时文字和原来一样', (t) => {
  const f = fixture(t)
  withHistory(f)
  fs.writeFileSync(activeDir(f), '占住这个名字')
  const failed = callMcp(f, 'restore_file', { path: f.file })
  assert.equal(failed.isError, true)
  assert.equal(textOf(failed), `恢复失败：${NOT_RESTORED}`)
  const env = { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace }
  const cli = spawnSync(process.execPath, [cliPath, 'restore-file', f.file], { encoding: 'utf8', env })
  assert.equal(cli.status, 1)
  assert.equal(cli.stdout, '')
  assert.equal(cli.stderr.trim(), `恢复失败：${NOT_RESTORED}`)
  assert.equal(fs.readFileSync(f.file, 'utf8'), B)
  assert.equal(readEvents(f.backupRoot).length, 1)
  fs.rmSync(activeDir(f))
  const { ts, tool, id } = readEvents(f.backupRoot)[0]
  assert.equal(textOf(callMcp(f, 'restore_file', { path: f.file })),
    `已恢复到改动前的内容：${f.file}\n来源：${id}（${ts}，${tool}）。\n恢复前的当前内容也已自动留底，如需撤回这次恢复，可以再次调用 restore_file。`)
  assert.equal(fs.readFileSync(f.file, 'utf8'), A)
  const undo = spawnSync(process.execPath, [cliPath, 'restore-file', f.file], { encoding: 'utf8', env })
  assert.equal(undo.stdout.trim(), `已从 ev-000002 恢复到 ${f.file}`)
  assert.equal(fs.readFileSync(f.file, 'utf8'), B)
})

// ---------- 二、工具调用：登记不成照常执行，结果里提醒 ----------

for (const name of ['run_code', 'bash', 'write']) {
  test(`【提醒/${name}】空工作区里只新建一个文件，登记失败：有一条提醒，不说已留底`, async (t) => {
    const f = fixture(t)
    denyRegistration(t, f)
    const exec = name === 'run_code' ? program() : name === 'bash' ? command() : writeTool(f.file)
    const output = await hook(f)(exec, async () => { fs.writeFileSync(f.file, B); return ok() })
    assert.equal(textOf(output), `ok\n\n提醒：${UNPROTECTED}`)
    assert.equal(historyFor(f.backupRoot, f.file)[0].item.existed, false)
  })
}

test('【提醒】工作区外的文件第一次登记就失败：有一条提醒', async (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '区外.txt')
  fs.writeFileSync(outside, A)
  denyRegistration(t, f)
  const output = await hook(f)(program(JSON.stringify(outside)), async () => { fs.writeFileSync(outside, B); return ok() })
  assert.equal(textOf(output), `ok\n\n提醒：${UNPROTECTED}`)
})

for (const inner of ['write', 'bash']) {
  test(`【提醒】嵌套 ${inner} 留底时登记失败，之后又写成功：内外层各一条，不消失，不重复`, async (t) => {
    const f = fixture(t)
    const control = denyRegistration(t, f, { on: false })
    const handler = hook(f)
    const root = program()
    let nested
    const output = await handler(root, async () => {
      control.on = true
      nested = await handler(inner === 'write' ? writeTool(f.file, root) : command(root), async () => {
        fs.writeFileSync(f.file, B)
        return ok()
      })
      control.on = false
      fs.writeFileSync(f.file, C)
      return ok()
    })
    for (const each of [nested, output]) assert.equal(textOf(each), `ok\n\n提醒：${UNPROTECTED}`)
    assert.deepEqual(fs.readdirSync(activeDir(f)), [])
  })
}

test('【提醒】两个调用同时在执行，其中一个触发登记失败：两个都提醒；之后开始的不受影响', async (t) => {
  const f = fixture(t)
  const control = denyRegistration(t, f, { on: false })
  const handler = hook(f)
  let started
  const running = new Promise(resolve => { started = resolve })
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  const first = handler(writeTool(path.join(f.dir, '区外.txt')), async () => { started(); await gate; return ok() })
  await running
  // 登记文件已经打开了，让追加失败。
  const restore = patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (typeof target === 'number') throw fail('ENOSPC', target)
    return original.call(fs, target, ...rest)
  })
  const second = await handler(command(), async () => { fs.writeFileSync(f.file, B); return ok() })
  restore()
  finish()
  for (const output of [await first, second]) assert.equal(textOf(output), `ok\n\n提醒：${UNPROTECTED}`)
  assert.equal(control.on, false)
  assert.equal(textOf(await handler(command(), async () => ok())), 'ok')
})

test('【提醒】登记正常、没有异常：各种调用的结果逐字不变', async (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '区外.txt')
  for (const file of [f.file, outside]) fs.writeFileSync(file, A)
  const handler = hook(f)
  const root = program(JSON.stringify(outside))
  const outputs2 = []
  const outputs = [await handler(root, async () => {
    fs.writeFileSync(outside, B)
    fs.writeFileSync(f.file, B)
    outputs2.push(await handler(writeTool(f.file, root), async () => { fs.writeFileSync(f.file, C); return ok() }))
    outputs2.push(await handler(command(root), async () => { fs.unlinkSync(f.file); return ok() }))
    return ok()
  }), await handler(writeTool(f.file), async () => { fs.writeFileSync(f.file, A); return ok() })]
  for (const output of [...outputs, ...outputs2]) assert.deepEqual(output, ok())
})


// ---------- 三、没能确认，不等于没有留底 ----------

// 嵌套 write 写 file，返回内外两层的文字。prepare 在写之前调用。
async function nestedWrite(handler, file, before = () => {}, after = () => {}) {
  const root = program()
  let inner
  const outer = await handler(root, async () => {
    before()
    inner = await handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); after(); return ok() })
    return ok()
  })
  return [textOf(outer), textOf(inner)]
}

function restoreDefault(f, file) {
  restoreItem(historyFor(f.backupRoot, file).at(-1).item, f.backupRoot, true, f.workspace)
}

for (const when of ['写之前', '写之后']) {
  for (const [what, name] of [['真实路径', 'realpath'], ['状态', 'statSync'], ['内容', 'readFile']]) {
    test(`【没能确认/${when}/${what}】${what === '内容' ? '写工作区里的旧文件，有一次读不出：两层都说没能确认，不说没有留底，有 A 的记录' : '经目录联接写旧文件，有一次查不清：两层都说没能确认，不说没有留底，默认恢复得到 A'}`, async (t) => {
      const f = fixture(t)
      const outside = path.join(f.dir, '区外')
      const link = path.join(f.workspace, '联接')
      fs.mkdirSync(outside)
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      // 读内容只对工作区里的普通文件发生：经联接的在这之前就交给工具自己留底了。
      const file = what === '内容' ? f.file : path.join(link, '甲.txt')
      const handler = hook(f)
      if (what === '内容') await handler(command(), async () => ok()) // 先建好缓存，文件是之后才有的
      const control = what === '真实路径' ? failTimes(t, fs.realpathSync, 'native', file, 0)
        : failTimes(t, what === '状态' ? fs : fs.promises, name, file, 0)
      if (what !== '内容') fs.writeFileSync(file, A)
      const arm = () => { control.left = 1 }
      const [outer, inner] = await nestedWrite(handler, file, () => {
        if (what === '内容') fs.writeFileSync(file, A)
        if (when === '写之前') arm()
      }, () => { if (when === '写之后') arm() })
      assert.equal(control.left, 0)
      const expected = `没能确认 ${file} 现在的${what === '内容' ? '内容' : '状态'}（`
      for (const text of [outer, inner]) {
        assert.doesNotMatch(text, /没有留底/)
        assert.equal(count(text, expected), 1, text)
      }
      assert.ok(historyFor(f.backupRoot, file).some(({ item }) => item.sha256 === sha(A)))
      if (what === '内容') return
      restoreDefault(f, file)
      assert.equal(fs.readFileSync(file, 'utf8'), A)
    })
  }
}

for (const [what, name] of [['状态', 'stat'], ['内容', 'readFile']]) {
  test(`【没能确认/开始时读不到${what}】嵌套 write 随后存到了原文：不说没有留底，默认恢复得到 A`, async (t) => {
    const f = fixture(t)
    fs.writeFileSync(f.file, A)
    const control = failTimes(t, fs.promises, name, f.file)
    const texts = await nestedWrite(hook(f), f.file)
    assert.equal(control.left, 0)
    for (const text of texts) assert.doesNotMatch(text, /没有留底/)
    if (what === '状态') assert.match(texts[0], /没能确认/)
    restoreDefault(f, f.file)
    assert.equal(fs.readFileSync(f.file, 'utf8'), A)
  })

  for (const action of ['改掉', '删掉']) {
    test(`【真的没留底/开始时读不到${what}】程序${action}了它：仍说没有留底，只算一个标题`, async (t) => {
      const f = fixture(t)
      fs.writeFileSync(f.file, A)
      const control = failTimes(t, fs.promises, name, f.file)
      const output = await hook(f)(program(), async () => {
        if (action === '改掉') fs.writeFileSync(f.file, B)
        else fs.unlinkSync(f.file)
        return ok()
      })
      assert.equal(control.left, 0)
      const [warned] = textOf(output).split('。没能确认')
      assert.match(warned, /^ok\n\n提醒：以下内容没有留底：/)
      assert.ok(warned.includes(f.file), warned)
      assert.equal(count(textOf(output), '没有留底：'), 1)
      assert.ok(historyFor(f.backupRoot, f.file).every(({ item }) => item.existed && !item.sha256))
    })
  }
}

test('【真的没留底】开始时和结束时都查不到状态，程序改了它：仍说没有留底；嵌套 write 存过原文的不说', async (t) => {
  const f = fixture(t)
  const control = failTimes(t, fs.promises, 'stat', f.file)
  for (const nested of [false, true]) {
    fs.writeFileSync(f.file, nested ? C : A)
    control.left = 1
    const handler = hook(f)
    const root = program()
    const text = textOf(await handler(root, async () => {
      if (nested) await handler(writeTool(f.file, root), async () => { fs.writeFileSync(f.file, B); return ok() })
      else fs.writeFileSync(f.file, B)
      control.left = 1
      return ok()
    }))
    assert.equal(control.left, 0)
    assert.match(text, /没能确认/)
    if (nested) assert.doesNotMatch(text, /没有留底/)
    else assert.match(text, /^ok\n\n提醒：以下内容没有留底：.*甲\.txt（EACCES/)
    fs.rmSync(f.backupRoot, { recursive: true, force: true })
  }
})

test('【没能确认/结束后读不到】程序改完被占用：原文 A 能恢复，说没能确认，不说没有留底', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const control = failTimes(t, fs.promises, 'readFile', f.file, 0)
  const output = await hook(f)(command(), async () => { fs.writeFileSync(f.file, B); control.left = 5; return ok() })
  assert.match(textOf(output), new RegExp('^ok\\n\\n提醒：没能确认 '))
  assert.doesNotMatch(textOf(output), /没有留底/)
  control.left = 0
  restoreDefault(f, f.file)
  assert.equal(fs.readFileSync(f.file, 'utf8'), A)
})

test('【真的没留底】嵌套 write 自己存原文时失败：两层都说没有留底；事件写不成也一样', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const outside = path.join(f.dir, '区外.txt')
  fs.writeFileSync(outside, A)
  const handler = hook(f)
  const control = failTimes(t, fs, 'readFileSync', outside, 1)
  for (const text of await nestedWrite(handler, outside)) {
    assert.match(text, /没有留底：/)
    assert.ok(text.includes(`${outside}（`), text)
  }
  assert.equal(control.left, 0)
  patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (String(target).endsWith('events.jsonl')) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
  const output = await handler(command(), async () => { fs.writeFileSync(f.file, B); return ok() })
  assert.match(textOf(output), /以下内容没有留底：写入留底事件失败/)
})

test('【没能确认】只是索引没写成，原文和事件都在：不说没有留底', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  patch(t, fs, 'writeFileSync', original => (target, ...rest) => {
    if (String(target).includes('index.json')) throw fail('EBUSY', 'index.json')
    return original.call(fs, target, ...rest)
  })
  const output = await hook(f)(command(), async () => { fs.writeFileSync(f.file, B); return ok() })
  assert.match(textOf(output), /^ok\n\n提醒：留底的索引没有写成（/)
  assert.doesNotMatch(textOf(output), /没有留底/)
  restoreDefault(f, f.file)
  assert.equal(fs.readFileSync(f.file, 'utf8'), A)
})

// ---------- 四、旁边的目录只列一次 ----------

test('【查不清】结算时原文被别的裁剪挪在旁边，列完又改名或再列失败：按有原文记，只列一次', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const aside = path.join(f.backupRoot, 'objects-aside')
  let armed = false
  let lists = 0
  patch(t, fs, 'readdirSync', original => (target, ...rest) => {
    if (!armed || !samePath(target, aside)) return original.call(fs, target, ...rest)
    lists += 1
    if (lists > 1) throw fail('EBUSY', target)
    const names = original.call(fs, target, ...rest)
    fs.renameSync(path.join(aside, names[0]), path.join(aside, `${sha(A)}.999999.def`))
    return names
  })
  const appended = patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (String(target).endsWith('events.jsonl')) armed = false
    return original.call(fs, target, ...rest)
  })
  await hook(f)(command(), async () => {
    fs.writeFileSync(f.file, B)
    fs.mkdirSync(aside, { recursive: true })
    fs.renameSync(objectFile(f, sha(A)), path.join(aside, `${sha(A)}.999999.abc`))
    armed = true
    return ok()
  })
  appended()
  assert.equal(lists, 1)
  const { item } = historyFor(f.backupRoot, f.file).at(-1)
  assert.equal(item.sha256, sha(A))
  restoreItem(item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(f.file, 'utf8'), A)
})
