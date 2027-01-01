import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { install } from '../index.js'
import {
  codeTargets, historyFor, openStore, readEvents, resolveRoots, restoreItem,
} from '../lib/store.js'

const storeUrl = new URL('../lib/store.js', import.meta.url).href
const restoreMcpPath = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))
const restoreCliPath = fileURLToPath(new URL('../bin/restore.mjs', import.meta.url))
const oldStoreUrl = new URL('../fixtures/v1.0.3/lib/store.js', import.meta.url).href
const oldRestoreMcpPath = fileURLToPath(new URL('../fixtures/v1.0.3/bin/restore-mcp.mjs', import.meta.url))

const ok = (text = 'ok') => ({ content: [{ type: 'text', text }] })
const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex')
const fail = (code, target) => Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
const samePath = (left, right) => (process.platform === 'win32'
  ? path.resolve(String(left)).toLowerCase() === path.resolve(String(right)).toLowerCase()
  : path.resolve(String(left)) === path.resolve(String(right)))

function signal() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r2-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }) }
}

function hook(f, config = {}) {
  let handler = null
  install({ on(event, fn) { if (event === 'tools/execute') handler = fn } }, {
    workspaceRoot: f.workspace, backupRoot: f.backupRoot, ...config,
  })
  return handler
}

function execOf(name, args, { parent = null, sessionId = 's' } = {}) {
  const exec = { token: Symbol(name), name, arguments: args, agent: { session: { id: sessionId } } }
  if (parent) exec.parent = { token: parent.token, host: undefined }
  return exec
}

const program = () => execOf('run_code', { code: '"虚构程序"', description: '测试程序' })
const command = (parent, sessionId) => execOf('bash', { command: 'echo test' }, { parent, sessionId })
const writeTool = (file, parent) => execOf('write', { file_path: file, content: '' }, { parent })

function patch(t, object, name, replacement) {
  const original = object[name]
  const restore = () => { object[name] = original }
  object[name] = replacement(original)
  t.after(restore)
  return restore
}

function objectNames(f) {
  try { return fs.readdirSync(path.join(f.backupRoot, 'objects')) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

function ageObjects(f) {
  const old = new Date(Date.now() - 3600 * 1000)
  for (const name of objectNames(f)) fs.utimesSync(path.join(f.backupRoot, 'objects', name), old, old)
}

function rowWith(f, file, content) {
  return historyFor(f.backupRoot, file).find(row => row.item.existed === true && row.item.sha256 === sha(content))
}

function assertRestores(f, file, content, message) {
  const row = rowWith(f, file, content)
  assert.ok(row, `${message}：没有原文为它的事件 ${JSON.stringify(historyFor(f.backupRoot, file).map(r => [r.event.id, r.event.tool, r.item]))}`)
  restoreItem(row.item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), Buffer.from(content), message)
}

function callMcp(f, name, args, { script = restoreMcpPath, nodeArgs = [] } = {}) {
  const child = spawnSync(process.execPath, [...nodeArgs, script], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim()).result
}

function callCli(f, args, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, restoreCliPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
}

function runNode(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    child.stderr.on('data', chunk => { err += String(chunk) })
    child.on('error', reject)
    child.on('exit', status => (status === 0 ? resolve() : reject(new Error(`exit ${status}: ${err}`))))
  })
}

// ---------- A：外层起点表 ----------

const A = 'A 最初版\n'
const B = 'B 第一笔写成的版本\n'
const C = 'C 第二笔写成的、更长一些的最终版本\n'

for (const existed of [true, false]) {
  for (const [first, second] of [['write', 'write'], ['write', 'bash'], ['bash', 'write'], ['bash', 'bash']]) {
    test(`【A】并行嵌套 ${first}+${second}，原来${existed ? '有' : '没有'}这个文件：第一笔写成的 B 能按事件恢复，两次执行同时进行`, async (t) => {
      const f = fixture(t)
      const file = path.join(f.workspace, '合同', '并行.txt')
      if (existed) fs.writeFileSync(file, A)
      const handler = hook(f)
      const root = program()
      const ready = [signal(), signal()]
      const go = [signal(), signal()]
      const run = (tool, index, content) => handler(
        tool === 'write' ? writeTool(file, root) : command(root),
        async () => {
          ready[index].resolve()
          await go[index].promise
          fs.writeFileSync(file, content)
          return ok()
        },
      )
      await handler(root, async () => {
        const one = run(first, 0, B)
        const two = run(second, 1, C)
        await Promise.all(ready.map(item => item.promise)) // 两次 next() 都已经在执行
        go[0].resolve()
        await one
        go[1].resolve()
        await two
        return ok()
      })
      assert.equal(fs.readFileSync(file, 'utf8'), C)
      const rows = historyFor(f.backupRoot, file)
      assert.equal(rows[0].item.existed, existed, '最早一条是原来的样子')
      if (existed) assert.equal(rows[0].item.sha256, sha(A))
      assertRestores(f, file, B, 'B')
      if (existed) assertRestores(f, file, A, 'A')
    })
  }
}

test('【A】兄弟调用先扫描后回填，不会用旧结果盖掉别人的更新', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '先后.txt')
  const other = path.join(f.workspace, '合同', '别的.txt')
  fs.writeFileSync(file, A)
  fs.writeFileSync(other, '别的\n')
  const handler = hook(f)
  await handler(command(), async () => ok())
  const root = program()
  await handler(root, async () => {
    const reached = signal()
    const hold = signal()
    let armed = true
    const restore = patch(t, fs.promises, 'stat', original => async function patched(target, ...rest) {
      const result = await original.call(fs.promises, target, ...rest)
      if (armed && samePath(target, file)) {
        armed = false
        reached.resolve()
        await hold.promise
      }
      return result
    })
    const slow = handler(command(root), async () => ok()) // 动手前扫描停在「已看到 A」
    await reached.promise
    const quick = handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); return ok() })
    setImmediate(hold.resolve)
    await Promise.all([slow, quick])
    restore()
    fs.writeFileSync(file, C)
    return ok()
  })
  assertRestores(f, file, A, 'A')
  assertRestores(f, file, B, 'B')
})

test('【A】嵌套 write 写完那一刻读不出内容、稍后能读到：之后再改，默认恢复到写完的 B', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '稍后能读.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    let restore
    await handler(writeTool(file, root), async () => {
      fs.writeFileSync(file, B)
      restore = patch(t, fs.promises, 'readFile', original => (target, ...rest) => (samePath(target, file)
        ? Promise.reject(fail('EBUSY', target)) : original.call(fs.promises, target, ...rest)))
      return ok()
    })
    restore()
    await handler(command(root), async () => ok())
    fs.writeFileSync(file, C)
    return ok()
  })
  assert.equal(historyFor(f.backupRoot, file).at(-1).item.sha256, sha(B))
  assertRestores(f, file, A, 'A')
})

// ---------- 重叠会话 ----------

for (const ending of ['C', '删除']) {
  test(`【重叠会话】会话一 A→B 结束后，会话二再 B→${ending}：A、B 都能按编号恢复，默认恢复到动手前的 A`, async (t) => {
    const f = fixture(t)
    const file = path.join(f.workspace, '合同', '重叠.txt')
    fs.writeFileSync(file, A)
    const handler = hook(f)
    const ready = signal()
    const go = signal()
    const two = handler(command(null, '会话二'), async () => {
      ready.resolve()
      await go.promise
      if (ending === 'C') fs.writeFileSync(file, C)
      else fs.unlinkSync(file)
      return ok()
    })
    await ready.promise
    await handler(command(null, '会话一'), async () => { fs.writeFileSync(file, B); return ok() })
    go.resolve()
    await two
    const rows = historyFor(f.backupRoot, file)
    assert.deepEqual(rows.map(row => row.item.sha256), [sha(A), sha(B), sha(A)])
    assert.deepEqual(rows.map(row => row.event.sessionId), ['会话一', '会话二', '会话二'])
    assert.equal(new Set(rows.map(row => row.event.id)).size, 3)
    for (const [index, content] of [[1, B], [0, A]]) {
      const reply = callMcp(f, 'restore_file', { path: file, event_id: rows[index].event.id })
      assert.equal(reply.isError, undefined, JSON.stringify(reply))
      assert.equal(fs.readFileSync(file, 'utf8'), content)
    }
  })
}

test('【重叠会话】只有一个会话 A→C：只有一条事件；命令之间手工改过也不多补', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '单独.txt')
  fs.writeFileSync(file, B)
  const handler = hook(f)
  await handler(command(), async () => ok())
  fs.writeFileSync(file, A)
  await handler(command(), async () => { fs.writeFileSync(file, C); return ok() })
  assert.deepEqual(historyFor(f.backupRoot, file).map(row => row.item.sha256), [sha(A)])
})

test('【重叠会话】一个会话写 B 再写 C，中途另一个会话的前扫看到 B：B 能单独选，默认恢复得到 A', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '中途.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => {
    fs.writeFileSync(file, B)
    await handler(command(null, '另一个'), async () => ok())
    fs.writeFileSync(file, C)
    return ok()
  })
  assert.deepEqual(historyFor(f.backupRoot, file).map(row => row.item.sha256), [sha(B), sha(A)])
  assert.equal(callMcp(f, 'restore_file', { path: file }).isError, undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), A)
  assertRestores(f, file, B, 'B')
})

// ---------- B：读不到不等于原来没有 ----------

function failReaddirOnce(t, dir) {
  let armed = true
  return patch(t, fs.promises, 'readdir', original => function patched(target, ...rest) {
    if (armed && samePath(target, dir)) {
      armed = false
      return Promise.reject(fail('EACCES', target))
    }
    return original.call(fs.promises, target, ...rest)
  })
}

for (const cached of [false, true]) {
  const label = cached ? '有缓存' : '第一次见'
  for (const where of ['子目录', '工作区根目录']) {
    test(`【B/${label}/${where}】执行前目录读不到、什么都没改：不会留下能删掉旧文件的记录`, async (t) => {
      const f = fixture(t)
      const file = path.join(f.workspace, '合同', '旧文件.txt')
      fs.writeFileSync(file, A)
      const handler = hook(f)
      if (cached) await handler(command(), async () => ok())
      failReaddirOnce(t, where === '子目录' ? path.dirname(file) : f.workspace)
      await handler(command(), async () => ok())
      const rows = historyFor(f.backupRoot, file)
      if (cached) assert.equal(rows.length, 0, JSON.stringify(rows))
      for (const { item } of rows) {
        assert.equal(item.existed, true)
        assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace))
      }
      const reply = callMcp(f, 'restore_file', { path: file })
      assert.equal(reply.isError, true, JSON.stringify(reply))
      assert.equal(fs.readFileSync(file, 'utf8'), A)
    })

    test(`【B/${label}/${where}】执行前目录读不到、程序改了旧文件：恢复拒绝，当前文件还在`, async (t) => {
      const f = fixture(t)
      const file = path.join(f.workspace, '合同', '旧文件.txt')
      fs.writeFileSync(file, A)
      const handler = hook(f)
      if (cached) await handler(command(), async () => ok())
      failReaddirOnce(t, where === '子目录' ? path.dirname(file) : f.workspace)
      await handler(command(), async () => { fs.writeFileSync(file, B); return ok() })
      const rows = historyFor(f.backupRoot, file)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].item.existed, true)
      assert.equal(rows[0].item.unavailable, true)
      assert.throws(() => restoreItem(rows[0].item, f.backupRoot, true, f.workspace))
      assert.equal(fs.readFileSync(file, 'utf8'), B)
    })
  }

  test(`【B/${label}】外层执行前目录读不到，嵌套 write 改旧文件：旧内容能恢复，任何一条都不会删文件`, async (t) => {
    const f = fixture(t)
    const file = path.join(f.workspace, '合同', '旧文件.txt')
    fs.writeFileSync(file, A)
    const handler = hook(f)
    if (cached) await handler(command(), async () => ok())
    failReaddirOnce(t, path.dirname(file))
    const root = program()
    await handler(root, async () => {
      await handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); return ok() })
      return ok()
    })
    const rows = historyFor(f.backupRoot, file)
    assert.ok(rows.length >= 1)
    assert.ok(rows.every(row => row.item.existed === true), JSON.stringify(rows))
    assertRestores(f, file, A, 'A')
  })
}

test('【B】单个旧文件执行前查不到状态、之前也没见过：改动记成没有原文，不跳过也不当新建', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '查不到.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  let armed = true
  patch(t, fs.promises, 'stat', original => function patched(target, ...rest) {
    if (armed && samePath(target, file)) { armed = false; return Promise.reject(fail('EACCES', target)) }
    return original.call(fs.promises, target, ...rest)
  })
  await handler(command(), async () => { fs.writeFileSync(file, B); return ok() })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].item.existed, true)
  assert.equal(rows[0].item.unavailable, true)
  assert.throws(() => restoreItem(rows[0].item, f.backupRoot, true, f.workspace))
  assert.equal(fs.readFileSync(file, 'utf8'), B)
})

test('【B】嵌套命令扫描时目录读不到：外层起点保留，之后的改动仍能恢复到原文', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '旧文件.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const root = program()
  await handler(root, async () => {
    const restores = [
      patch(t, fs.promises, 'readdir', original => (target, ...rest) => (samePath(target, path.dirname(file))
        ? Promise.reject(fail('EACCES', target)) : original.call(fs.promises, target, ...rest))),
      patch(t, fs, 'statSync', original => (target, ...rest) => {
        if (samePath(target, file)) throw fail('EACCES', target)
        return original.call(fs, target, ...rest)
      }),
    ]
    await handler(command(root), async () => ok())
    restores.forEach(restore => restore())
    fs.writeFileSync(file, B)
    return ok()
  })
  assert.ok(historyFor(f.backupRoot, file).every(row => row.item.existed === true))
  assertRestores(f, file, A, 'A')
})

test('【B】执行前目录读不到，程序删了里面的文件：能恢复到之前看到的版本，说没能确认；目标位置已有新文件时先留底再覆盖', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '被删.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => ok())
  failReaddirOnce(t, path.dirname(file))
  const output = await handler(command(), async () => { fs.unlinkSync(file); return ok() })
  assert.ok(output.content[0].text.includes(`没能确认 ${file} 动手前的内容有没有留下，撤回前请先看恢复列表里的版本`), output.content[0].text)
  assert.doesNotMatch(output.content[0].text, /没有留底|留的是/)
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].item.change, 'deleted')
  assert.equal(rows[0].item.sha256, sha(A))
  fs.writeFileSync(file, '律师新建的同名文件')
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(file, 'utf8'), A)
  assertRestores(f, file, '律师新建的同名文件', '新建的同名文件')
})

test('【B】执行前目录读不到、文件被删、之前的原文也不在了：记成没有原文，恢复拒绝', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '被删.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => ok())
  fs.unlinkSync(path.join(f.backupRoot, 'objects', sha(A)))
  failReaddirOnce(t, path.dirname(file))
  await handler(command(), async () => { fs.unlinkSync(file); return ok() })
  const [{ item }] = historyFor(f.backupRoot, file)
  assert.equal(item.change, 'deleted')
  assert.equal(item.existed, true)
  assert.equal(item.unavailable, true)
  assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace))
})

test('【B】律师早先删掉的文件，经过一次正常扫描后再遇到目录读不到：不会冒出删除记录', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '早先删掉.txt')
  fs.writeFileSync(file, A)
  fs.writeFileSync(path.join(f.workspace, '合同', '还在.txt'), B)
  const handler = hook(f)
  await handler(command(), async () => ok())
  fs.unlinkSync(file)
  await handler(command(), async () => ok())
  failReaddirOnce(t, path.dirname(file))
  await handler(command(), async () => ok())
  assert.deepEqual(readEvents(f.backupRoot), [])
})

for (const inside of [true, false]) {
  test(`【B】嵌套 write 经目录联接改${inside ? '工作区内' : '工作区外'}的已有文件：不当成新建，原文能恢复`, async (t) => {
    const f = fixture(t)
    const real = path.join(inside ? f.workspace : f.dir, '真实位置')
    const link = path.join(f.workspace, '联接')
    fs.mkdirSync(real)
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    const file = path.join(link, '旧文件.txt')
    fs.writeFileSync(file, A)
    const handler = hook(f)
    const root = program()
    await handler(root, async () => {
      await handler(writeTool(file, root), async () => { fs.writeFileSync(file, B); return ok() })
      return ok()
    })
    const items = readEvents(f.backupRoot).flatMap(event => event.items)
    assert.ok(items.length > 0 && items.every(item => item.existed === true), JSON.stringify(items))
    assertRestores(f, file, A, 'A')
  })
}

test('【B】执行后原位换成指向别处的目录联接：里面的旧文件记成被删，不拿别处的内容冒充', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  const elsewhere = path.join(f.dir, '别处')
  fs.mkdirSync(elsewhere)
  fs.writeFileSync(path.join(elsewhere, '甲.txt'), C)
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => {
    fs.renameSync(path.dirname(file), path.join(f.dir, '移走'))
    fs.symlinkSync(elsewhere, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir')
    return ok()
  })
  const [{ item }] = historyFor(f.backupRoot, file)
  assert.equal(item.change, 'deleted')
  assert.equal(item.sha256, sha(A))
})

test('【B】目录读得到时，真正新建的文件仍能撤回', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '新建.txt')
  const handler = hook(f)
  await handler(command(), async () => { fs.writeFileSync(file, B); return ok() })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].item.existed, false)
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(file), false)
})

// ---------- C1：引号候选 ----------

test('【C1】同一行正则里的引号、未闭合反引号、块注释里的引号，都不影响后面的合法路径', (t) => {
  const f = fixture(t)
  const outside = path.join(f.dir, '外部')
  fs.mkdirSync(outside)
  const file = path.join(outside, '甲.txt')
  fs.writeFileSync(file, A)
  const literal = JSON.stringify(file.replaceAll('\\', '/'))
  const slash = file.replaceAll('\\', '/')
  const programs = {
    正则: `const re = /'/; fs.writeFileSync(${literal}, "新稿")`,
    未闭合反引号: `const re = /\`/; fs.writeFileSync(${literal}, "新稿")`,
    未闭合反引号后换行: `// \`/没有闭合\nfs.writeFileSync(${literal}, "新稿")`,
    块注释: `/* '/ "/ */ fs.writeFileSync(${literal}, "新稿")`,
    单引号路径: `const re = /"/; fs.writeFileSync('${slash}', '新稿')`,
    反引号路径: `const re = /['"]/; fs.writeFileSync(\`${slash}\`, '新稿')`,
    中间一级不存在但被两个点抵消: `fs.writeFileSync(${JSON.stringify(`${path.posix.dirname(slash)}/没有这一级/../${path.posix.basename(slash)}`)}, '新稿')`,
    套在字符串里: `const text = "{\\"/没有/甲\\": 1}"; fs.writeFileSync(${literal}, "新稿")`,
    候选里套着候选: `const text = "/说明 '${slash}' 结束"`,
  }
  for (const [name, code] of Object.entries(programs)) {
    assert.deepEqual(codeTargets(code, f.workspace).map(item => path.normalize(item)), [path.normalize(file)], name)
  }
})

// ---------- D：事件文件只追加 ----------

const appendCode = `
  import { openStore, resolveRoots } from ${JSON.stringify(storeUrl)}
  const [workspaceRoot, backupRoot, tool, count, maxBytes] = process.argv.slice(1)
  const store = openStore(resolveRoots({ workspaceRoot, backupRoot }), Number(maxBytes) ? { maxBytes: Number(maxBytes) } : {})
  for (let i = 0; i < Number(count); i += 1) {
    const event = store.appendEvent({ kind: 'file', tool, sessionId: null, items: [{ path: tool + '-' + i, rel: '', existed: false }], skipped: [] })
    if (!event?.id) throw new Error('没有编号')
  }
`

test('【D】两个进程各追加 200 条：400 条都在，读出的编号不重复', async (t) => {
  const f = fixture(t)
  await Promise.all(['p1', 'p2'].map(id => runNode(appendCode, [f.workspace, f.backupRoot, id, '200', '0'])))
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, 400)
  assert.equal(new Set(events.map(event => event.id)).size, 400)
  assert.equal(new Set(events.map(event => event.items[0].path)).size, 400)
  assert.deepEqual(events.map(event => event.id), readEvents(f.backupRoot).map(event => event.id))
})

test('【D】一个进程裁剪到一半时另一个进程追加：新事件不丢', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '裁剪.bin')
  const store = openStore(f.roots, { maxBytes: 100000 })
  for (let index = 0; index < 4; index += 1) {
    fs.writeFileSync(file, Buffer.alloc(100 + index, 65 + index))
    store.backupTargets('write', { file_path: file }, 's')
  }
  store.limits.maxBytes = 150
  let raced = false
  const race = () => {
    if (raced) return
    raced = true
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', appendCode, f.workspace, f.backupRoot, 'racer', '1', '0'], { encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
  }
  const eventsFile = path.join(f.backupRoot, 'events.jsonl')
  const restores = [
    patch(t, fs, 'renameSync', original => (from, to) => { if (samePath(to, eventsFile)) race(); return original.call(fs, from, to) }),
    patch(t, fs, 'appendFileSync', original => (target, ...rest) => { if (samePath(target, eventsFile)) race(); return original.call(fs, target, ...rest) }),
  ]
  store.prune()
  restores.forEach(restore => restore())
  assert.equal(raced, true, '裁剪确实动过事件文件')
  const events = readEvents(f.backupRoot)
  assert.ok(events.some(event => event.tool === 'racer'), JSON.stringify(events.map(event => [event.id, event.tool])))
  assert.equal(events.some(event => event.kind === 'prune'), false)
  assert.ok(events.length < 5)
})

test('【D】裁剪只追加、不改旧行；被裁掉的编号不会再用', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '裁剪.bin')
  const store = openStore(f.roots, { maxBytes: 100000 })
  for (let index = 0; index < 4; index += 1) {
    fs.writeFileSync(file, Buffer.alloc(100 + index, 65 + index))
    store.backupTargets('write', { file_path: file }, 's')
  }
  const eventsFile = path.join(f.backupRoot, 'events.jsonl')
  const before = fs.readFileSync(eventsFile, 'utf8')
  ageObjects(f)
  store.limits.maxBytes = 1
  store.prune()
  assert.ok(fs.readFileSync(eventsFile, 'utf8').startsWith(before))
  assert.deepEqual(readEvents(f.backupRoot).map(event => event.id), ['ev-000004'], '至少留最新一条')
  assert.deepEqual(objectNames(f), [sha(Buffer.alloc(103, 68))])
  const next = store.appendEvent({ kind: 'file', tool: 'x', sessionId: null, items: [], skipped: [] })
  assert.equal(next.id, 'ev-000005')
})

test('【D】末行写了一半：新事件单独成行，读得出来', (t) => {
  const f = fixture(t)
  const store = openStore(f.roots)
  store.appendEvent({ kind: 'file', tool: 'one', sessionId: null, items: [], skipped: [] })
  fs.appendFileSync(path.join(f.backupRoot, 'events.jsonl'), '{"id":"ev-000002","ts":"2026')
  store.appendEvent({ kind: 'file', tool: 'two', sessionId: null, items: [], skipped: [] })
  assert.deepEqual(readEvents(f.backupRoot).map(event => event.tool), ['one', 'two'])
})

test('【D】旧数据里的重号分开编号，能分别恢复；新编号接着最大号往后', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '重号.txt')
  const store = openStore(f.roots)
  const versions = ['第一版', '第二版二', '第三版三三']
  const lines = versions.map((content) => {
    store.storeObjectBuffer(sha(content), Buffer.from(content))
    return JSON.stringify({ id: 'ev-000008', ts: '2026-12-01T00:00:00.000Z', kind: 'file', tool: 'write', sessionId: null, items: [{ path: file, rel: '', existed: true, sha256: sha(content) }], skipped: [] })
  })
  fs.writeFileSync(path.join(f.backupRoot, 'events.jsonl'), `${lines.join('\n')}\n`)
  assert.deepEqual(readEvents(f.backupRoot).map(event => event.id), ['ev-000008', 'ev-000008-2', 'ev-000008-3'])
  fs.writeFileSync(file, '现在的内容')
  for (const [id, content] of [['ev-000008-2', versions[1]], ['ev-000008-3', versions[2]], ['ev-000008', versions[0]]]) {
    const reply = callMcp(f, 'restore_file', { path: file, event_id: id })
    assert.equal(reply.isError, undefined, JSON.stringify(reply))
    assert.equal(fs.readFileSync(file, 'utf8'), content)
  }
  const cli = callCli(f, ['restore-file', file, '--event', 'ev-000008-2'])
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(fs.readFileSync(file, 'utf8'), versions[1])
  assert.equal(readEvents(f.backupRoot).at(-1).id, 'ev-000012')
})

test('【D】写入时撞了号：返回的是读回来的编号', (t) => {
  const f = fixture(t)
  const store = openStore(f.roots)
  store.appendEvent({ kind: 'file', tool: 'one', sessionId: null, items: [], skipped: [] })
  const eventsFile = path.join(f.backupRoot, 'events.jsonl')
  let armed = true
  const restore = patch(t, fs, 'appendFileSync', original => (target, data, ...rest) => {
    if (armed && samePath(target, eventsFile)) {
      armed = false
      original.call(fs, target, `\n${JSON.stringify({ id: 'ev-000002', kind: 'file', tool: 'other', sessionId: null, items: [], skipped: [] })}\n`)
    }
    return original.call(fs, target, data, ...rest)
  })
  const event = store.appendEvent({ kind: 'file', tool: 'mine', sessionId: null, items: [], skipped: [] })
  restore()
  assert.equal(event.id, 'ev-000002-2')
  assert.equal(readEvents(f.backupRoot).find(item => item.id === event.id).tool, 'mine')
})

test('【D】1.0.3 读新格式：列表、历史、恢复、再追加都正常；被裁掉的报备份对象不存在', async (t) => {
  const f = fixture(t)
  const old = await import(oldStoreUrl)
  const file = path.join(f.workspace, '合同', '兼容.txt')
  const store = openStore(f.roots, { maxBytes: 100000 })
  const versions = [0, 1, 2, 3].map(index => Buffer.alloc(100 + index, 65 + index))
  for (const content of versions) {
    fs.writeFileSync(file, content)
    store.backupTargets('write', { file_path: file }, 's')
  }
  fs.writeFileSync(file, '现在的内容')
  ageObjects(f)
  store.limits.maxBytes = 210
  store.prune()
  assert.deepEqual(readEvents(f.backupRoot).map(event => event.id), ['ev-000003', 'ev-000004'])
  assert.equal(old.readEvents(f.backupRoot).filter(event => event.items).length, 4, '1.0.3 会重新列出被裁掉的')
  assert.equal(old.historyFor(f.backupRoot, file).length, 4)
  assert.doesNotThrow(() => old.summarize(old.readEvents(f.backupRoot)))
  const list = callMcp(f, 'list_recent_changes', {}, { script: oldRestoreMcpPath })
  assert.equal(list.isError, undefined)
  assert.match(list.content[0].text, /ev-000004/)
  const history = callMcp(f, 'history_for_file', { path: file }, { script: oldRestoreMcpPath })
  assert.equal(history.isError, undefined)
  const gone = callMcp(f, 'restore_file', { path: file, event_id: 'ev-000001' }, { script: oldRestoreMcpPath })
  assert.equal(gone.isError, true)
  assert.match(gone.content[0].text, /备份对象不存在/)
  assert.equal(fs.readFileSync(file, 'utf8'), '现在的内容')
  const restored = callMcp(f, 'restore_file', { path: file, event_id: 'ev-000003' }, { script: oldRestoreMcpPath })
  assert.equal(restored.isError, undefined, JSON.stringify(restored))
  assert.deepEqual(fs.readFileSync(file), versions[2])
  const count = readEvents(f.backupRoot).length
  store.limits.maxBytes = 1000000
  store.backupTargets('write', { file_path: file }, 's')
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, count + 1)
  assert.equal(new Set(events.map(event => event.id)).size, events.length)
})

// ---------- E：恢复前先留好当前文件 ----------

function breakAppends(t, f) {
  const eventsFile = path.join(f.backupRoot, 'events.jsonl')
  return patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (samePath(target, eventsFile)) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
}

function leftovers(f) {
  return fs.readdirSync(f.workspace, { recursive: true }).filter(name => String(name).endsWith('.tmp'))
}

test('【E】事件写不进去：覆盖和撤回新建都停下，当前文件不变，不留临时文件', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '覆盖.txt')
  const fresh = path.join(f.workspace, '合同', '新建.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  store.backupTargets('write', { file_path: fresh }, 's')
  fs.writeFileSync(file, B)
  fs.writeFileSync(fresh, C)
  const restore = breakAppends(t, f)
  for (const target of [file, fresh]) {
    const [{ item }] = historyFor(f.backupRoot, target)
    assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace), /EBUSY/)
  }
  restore()
  assert.equal(fs.readFileSync(file, 'utf8'), B)
  assert.equal(fs.readFileSync(fresh, 'utf8'), C)
  assert.deepEqual(leftovers(f), [])
})

test('【E】当前文件查状态报错（不是不存在）：停下，不覆盖', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '状态.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.writeFileSync(file, B)
  const [{ item }] = historyFor(f.backupRoot, file)
  const restore = patch(t, fs, 'lstatSync', original => (target, ...rest) => {
    if (samePath(target, file)) throw fail('EPERM', target)
    return original.call(fs, target, ...rest)
  })
  assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace), /EPERM/)
  restore()
  assert.equal(fs.readFileSync(file, 'utf8'), B)
})

test('【E】两个入口：事件写不进去时报失败，不说已恢复、可以撤回，当前文件不变', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '入口.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.writeFileSync(file, B)
  const preload = path.join(f.dir, 'break-append.mjs')
  fs.writeFileSync(preload, `
    import fs from 'node:fs'
    const original = fs.appendFileSync
    fs.appendFileSync = (target, ...rest) => {
      if (String(target).endsWith('events.jsonl')) throw Object.assign(new Error('EBUSY: 注入的错误'), { code: 'EBUSY' })
      return original.call(fs, target, ...rest)
    }
  `)
  const nodeArgs = ['--import', pathToFileURL(preload).href]
  const reply = callMcp(f, 'restore_file', { path: file }, { nodeArgs })
  assert.equal(reply.isError, true, JSON.stringify(reply))
  assert.doesNotMatch(reply.content[0].text, /已恢复|已撤回|可以撤回|如需撤回/)
  const cli = callCli(f, ['restore-file', file], nodeArgs)
  assert.notEqual(cli.status, 0, cli.stdout)
  assert.doesNotMatch(cli.stdout + cli.stderr, /已恢复|可以撤回|已从/)
  assert.equal(fs.readFileSync(file, 'utf8'), B)
})

test('【E】当前文件本来就不在：恢复成功，但不说已经给它留底', (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '已删除.txt')
  const store = openStore(f.roots)
  fs.writeFileSync(file, A)
  store.backupTargets('write', { file_path: file }, 's')
  fs.unlinkSync(file)
  const reply = callMcp(f, 'restore_file', { path: file })
  assert.equal(reply.isError, undefined, JSON.stringify(reply))
  assert.doesNotMatch(reply.content[0].text, /自动留底|如需撤回/)
  assert.equal(fs.readFileSync(file, 'utf8'), A)
  assert.equal(readEvents(f.backupRoot).length, 1)
})

// ---------- F：裁剪不删正在用的原文 ----------

for (const stores of [1, 2]) {
  test(`【F/${stores} 个 Store】外层执行期间别的调用触发裁剪：外层起点的 A 仍能恢复`, async (t) => {
    const f = fixture(t)
    const file = path.join(f.workspace, '合同', '甲.txt')
    const other = path.join(f.workspace, '合同', '乙.txt')
    const a = `${'A'.repeat(100)}\n`
    fs.writeFileSync(file, a)
    fs.writeFileSync(other, '乙 0')
    const outer = hook(f, { maxBytes: 150 })
    const independent = stores === 1 ? outer : hook(f, { maxBytes: 150 })
    await outer(program(), async () => {
      fs.writeFileSync(file, `${'B'.repeat(120)}\n`)
      ageObjects(f)
      for (let index = 1; index <= 3; index += 1) {
        await independent(command(null, 'other'), async () => {
          fs.writeFileSync(other, '乙'.repeat(20 + index))
          return ok()
        })
        ageObjects(f)
      }
      return ok()
    })
    assertRestores(f, file, a, 'A')
  })
}

test('【F】对象被删后，没变的文件下次扫描会补存', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '甲.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  await handler(command(), async () => ok())
  for (const name of objectNames(f)) fs.unlinkSync(path.join(f.backupRoot, 'objects', name))
  await handler(command(), async () => { fs.writeFileSync(file, B); return ok() })
  assertRestores(f, file, A, 'A')
})

// ---------- G：跳过判断 ----------

test('【G】工作区是盘根：下面的普通文件照常留底，程序目录仍跳过，盘根不能作为恢复目标', async (t) => {
  const f = fixture(t)
  const root = path.parse(f.dir).root
  const dir = path.join(root, '虚构资料')
  const programDir = path.join(root, '虚构程序目录')
  const files = new Map([[path.join(dir, '甲.txt'), Buffer.from(A)], [path.join(programDir, '程序.txt'), Buffer.from('程序')]])
  const entry = (name, isDirectory) => ({ name, isDirectory: () => isDirectory, isFile: () => !isDirectory, isSymbolicLink: () => false })
  const tree = new Map([
    [root, [entry('虚构资料', true), entry('虚构程序目录', true)]],
    [dir, [entry('甲.txt', false)]],
    [programDir, [entry('程序.txt', false)]],
  ])
  const find = (map, target) => [...map].find(([key]) => samePath(key, target))?.[1]
  const previous = process.env.WORKBENCH_APP_DIR
  process.env.WORKBENCH_APP_DIR = programDir
  t.after(() => { if (previous === undefined) delete process.env.WORKBENCH_APP_DIR; else process.env.WORKBENCH_APP_DIR = previous })
  patch(t, fs.promises, 'readdir', original => (target, ...rest) => {
    const entries = find(tree, target)
    return entries ? Promise.resolve(entries) : original.call(fs.promises, target, ...rest)
  })
  patch(t, fs.promises, 'stat', original => (target, ...rest) => {
    const content = find(files, target)
    return content ? Promise.resolve({ isFile: () => true, size: content.length, mtimeMs: content.length }) : original.call(fs.promises, target, ...rest)
  })
  patch(t, fs.promises, 'readFile', original => (target, ...rest) => {
    const content = find(files, target)
    return content ? Promise.resolve(content) : original.call(fs.promises, target, ...rest)
  })
  const handler = hook({ ...f, workspace: root })
  const file = path.join(dir, '甲.txt')
  await handler(command(), async () => {
    files.set(file, Buffer.from(B))
    files.set(path.join(programDir, '程序.txt'), Buffer.from('程序改过'))
    return ok()
  })
  const [event] = readEvents(f.backupRoot)
  assert.deepEqual(event?.items.map(item => item.path), [file], JSON.stringify(event))
  assert.equal(event.items[0].sha256, sha(A))
  assert.deepEqual(event.skipped.map(item => item.reason), ['program-or-system-dir'])
  assert.throws(() => restoreItem({ path: root, existed: false }, f.backupRoot, true, root), /系统目录或客户端程序目录/)
})

test('【G】嵌套 write 写出超限文件：不读进留底，下一次扫描也不会当成可恢复；改大之前的原文能恢复', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '变大.txt')
  const big = 'x'.repeat(80)
  fs.writeFileSync(file, A)
  const handler = hook(f, { maxFileBytes: 40 })
  const root = program()
  await handler(root, async () => {
    await handler(writeTool(file, root), async () => { fs.writeFileSync(file, big); return ok() })
    return ok()
  })
  assert.equal(objectNames(f).includes(sha(big)), false)
  assertRestores(f, file, A, 'A')

  fs.writeFileSync(file, big)
  await handler(command(), async () => { fs.writeFileSync(file, B); return ok() })
  const last = historyFor(f.backupRoot, file).at(-1).item
  assert.equal(last.existed, true)
  assert.equal(last.sha256, null)
  assert.throws(() => restoreItem(last, f.backupRoot, true, f.workspace))
  assert.equal(fs.readFileSync(file, 'utf8'), B)
})

test('【G】程序把小文件直接改成超限：改之前的原文能恢复', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '合同', '变大.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f, { maxFileBytes: 40 })
  await handler(program(), async () => { fs.writeFileSync(file, 'x'.repeat(80)); return ok() })
  assert.equal(objectNames(f).includes(sha('x'.repeat(80))), false)
  assertRestores(f, file, A, 'A')
})

// ---------- index.js ----------

for (const value of [0, null, undefined, '']) {
  test(`【抛错】工具抛出 ${JSON.stringify(value) ?? 'undefined'} 也原样抛出`, async (t) => {
    const f = fixture(t)
    const handler = hook(f)
    let caught = false
    try {
      await handler(command(), async () => { throw value })
    } catch (error) {
      caught = true
      assert.equal(error, value)
    }
    assert.equal(caught, true)
  })
}

test('【提醒】留底成功时，绕过回收站的提醒不归到「以下内容没有留底」', async (t) => {
  const f = fixture(t)
  const file = path.join(f.workspace, '说明.txt')
  fs.writeFileSync(file, A)
  const handler = hook(f)
  const output = await handler(execOf('cmd', { command: 'del 说明.txt' }), async () => { fs.unlinkSync(file); return ok() })
  assert.match(output.content[0].text, /提醒：.*绕过了回收站/)
  assert.doesNotMatch(output.content[0].text, /没有留底/)
  assertRestores(f, file, A, 'A')
})
