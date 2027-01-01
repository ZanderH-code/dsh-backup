import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import {
  codeTargets, historyFor, openStore, readEvents, resolveRoots, restoreItem,
} from '../lib/store.js'

const restoreMcpPath = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))
const restoreCliPath = fileURLToPath(new URL('../bin/restore.mjs', import.meta.url))

function signal() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c4-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }) }
}

function setup(t, f, config = {}) {
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const backup = install(ctx, { workspaceRoot: f.workspace, backupRoot: f.backupRoot, ...config })
  t.after(() => {
    backup.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  })
  return { handler, backup }
}

function makeExec(name, args, { sessionId = 'session-c4', token = Symbol(name), parent = null } = {}) {
  const exec = { token, name, arguments: args, agent: { session: { id: sessionId } } }
  if (parent) exec.parent = { token: parent.token, host: undefined }
  return exec
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function okResult(text = 'ok') {
  return { content: [{ type: 'text', text }] }
}

function runCodeExec(code, options = {}) {
  return makeExec('run_code', { code, description: '测试程序' }, options)
}

function lockFileExclusively(file) {
  if (process.platform === 'win32') {
    const script = "$fs = [IO.File]::Open($env:WORKBENCH_LOCK_FILE, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('locked'); Start-Sleep -Seconds 60; $fs.Close()"
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, WORKBENCH_LOCK_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    let err = ''
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { child.kill() } catch {}; reject(new Error(`lock timeout ${out} ${err}`)) }, 15000)
      child.stdout.on('data', (chunk) => {
        out += String(chunk)
        if (out.includes('locked')) {
          clearTimeout(timer)
          resolve(async () => {
            const gone = new Promise(done => child.once('exit', done))
            child.kill()
            await gone
          })
        }
      })
      child.stderr.on('data', (chunk) => { err += String(chunk) })
      child.on('exit', () => {
        if (!out.includes('locked')) { clearTimeout(timer); reject(new Error(`lock exited ${err}`)) }
      })
    })
  }
  fs.chmodSync(file, 0o000)
  try {
    fs.readFileSync(file)
    fs.chmodSync(file, 0o644)
  } catch {
    return Promise.resolve(async () => { fs.chmodSync(file, 0o644) })
  }
  const originalRead = fs.readFileSync
  const originalPromiseRead = fs.promises.readFile
  const busy = (target) => {
    if (String(target) !== file) return null
    const error = new Error(`EBUSY: resource busy or locked, open '${file}'`)
    error.code = 'EBUSY'
    return error
  }
  fs.readFileSync = function patched(target, ...rest) {
    const error = busy(target)
    if (error) throw error
    return originalRead.call(fs, target, ...rest)
  }
  fs.promises.readFile = function patchedPromise(target, ...rest) {
    const error = busy(target)
    if (error) return Promise.reject(error)
    return originalPromiseRead.call(fs.promises, target, ...rest)
  }
  return Promise.resolve(async () => {
    fs.readFileSync = originalRead
    fs.promises.readFile = originalPromiseRead
  })
}

test('【更正4.1】程序直写 B 后官方 write 写成 C：能恢复 A 和 B，最初版本是 A', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '嵌套顺序.txt')
  const a = Buffer.from('A 最初版\n', 'utf8')
  const b = Buffer.from('B 程序直写版\n', 'utf8')
  const c = Buffer.from('C 官方 write 版\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  const rootExec = runCodeExec(`const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(file)}, 'B 程序直写版\\n'); await tools.write({ file_path: ${JSON.stringify(file)}, content: 'C 官方 write 版\\n' })`)
  await handler(rootExec, async () => {
    fs.writeFileSync(file, b)
    await handler(makeExec('write', { file_path: file, content: c.toString('utf8') }, { parent: rootExec }), async () => {
      fs.writeFileSync(file, c)
      return okResult()
    })
    return okResult()
  })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 2, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.kind, 'shell')
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].item.change, 'modified')
  assert.equal(rows[0].item.existed, true)
  assert.equal(rows[0].item.sha256, sha256Hex(a))
  assert.equal(rows[0].item.after_sha256, sha256Hex(b))
  assert.equal(rows[1].event.kind, 'file')
  assert.equal(rows[1].event.tool, 'write')
  assert.equal(rows[1].item.existed, true)
  assert.equal(rows[1].item.sha256, sha256Hex(b))
  const originalRow = rows.find(row => row.item.existed === true)
  restoreItem(originalRow.item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), a)
  restoreItem(rows[1].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), b)
})

test('【更正4.2】程序直写后调一个无关的嵌套命令行：A 还能恢复，记在 run_code 名下', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '无关子命令.txt')
  const a = Buffer.from('A 原文\n', 'utf8')
  const b = Buffer.from('B 程序直写\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  const rootExec = runCodeExec(`const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(file)}, 'B 程序直写'); await tools.bash({ command: 'echo unrelated' })`)
  await handler(rootExec, async () => {
    fs.writeFileSync(file, b)
    await handler(makeExec('bash', { command: 'echo unrelated' }, { parent: rootExec }), async () => okResult())
    return okResult()
  })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.kind, 'shell')
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].item.change, 'modified')
  assert.equal(rows[0].item.sha256, sha256Hex(a))
  assert.equal(rows[0].item.after_sha256, sha256Hex(b))
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), a)
})

for (const tool of ['run_code', 'bash']) {
  test(`【更正4.3/${tool}】手工存 B 后马上（不等待）让程序改成 C：恢复得到 B；新文件也一样`, async (t) => {
    const f = fixture()
    const existing = path.join(f.workspace, '合同', '已有文件.txt')
    const freshFile = path.join(f.workspace, '马上新建.txt')
    const a = Buffer.from('A 最初版\n', 'utf8')
    const b = Buffer.from('B 手工保存版，比 A 长一点\n', 'utf8')
    const c = Buffer.from('C 程序改后\n', 'utf8')
    const freshB = Buffer.from('手工刚新建的 B\n', 'utf8')
    const freshC = Buffer.from('程序改成更长的 C\n', 'utf8')
    fs.writeFileSync(existing, a)
    const { handler } = setup(t, f)
    await handler(makeExec(tool, tool === 'run_code' ? { code: '"ok"', description: '预热' } : { command: 'echo init' }), async () => okResult())
    fs.writeFileSync(existing, b)
    const argsExisting = tool === 'run_code'
      ? { code: `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(existing)}, ${JSON.stringify(c.toString('utf8'))}))`, description: '程序改已有文件' }
      : { command: 'echo update' }
    await handler(makeExec(tool, argsExisting), async () => {
      fs.writeFileSync(existing, c)
      return okResult()
    })
    const rowsExisting = historyFor(f.backupRoot, existing)
    assert.equal(rowsExisting.length, 1, JSON.stringify(readEvents(f.backupRoot)))
    const existingLast = rowsExisting[rowsExisting.length - 1]
    assert.equal(existingLast.event.tool, tool)
    assert.equal(existingLast.item.change, 'modified')
    assert.equal(existingLast.item.existed, true)
    assert.equal(existingLast.item.sha256, sha256Hex(b))
    assert.equal(existingLast.item.after_sha256, sha256Hex(c))
    restoreItem(existingLast.item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(existing), b)

    fs.writeFileSync(freshFile, freshB)
    const argsFresh = tool === 'run_code'
      ? { code: `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(freshFile)}, ${JSON.stringify(freshC.toString('utf8'))}))`, description: '程序改新建文件' }
      : { command: 'echo update-new' }
    await handler(makeExec(tool, argsFresh), async () => {
      fs.writeFileSync(freshFile, freshC)
      return okResult()
    })
    const rowsFresh = historyFor(f.backupRoot, freshFile)
    assert.equal(rowsFresh.length, 1, JSON.stringify(readEvents(f.backupRoot)))
    assert.equal(rowsFresh[0].event.tool, tool)
    assert.equal(rowsFresh[0].item.change, 'modified')
    assert.equal(rowsFresh[0].item.existed, true)
    assert.equal(rowsFresh[0].item.sha256, sha256Hex(freshB))
    restoreItem(rowsFresh[0].item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(freshFile), freshB)
  })
}

test('【更正4.并行嵌套写同文件】两个嵌套 write 同时写同一个文件：并发执行，原文 A 在且能恢复', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '并行同文件.txt')
  const a = Buffer.from('A 原文\n', 'utf8')
  const b = Buffer.from('B 第一个嵌套写的版本\n', 'utf8')
  const c = Buffer.from('C 第二个嵌套写的最终版本\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  const rootExec = runCodeExec(`await Promise.all([tools.write(${JSON.stringify({ file_path: file, content: b.toString('utf8') })}), tools.write(${JSON.stringify({ file_path: file, content: c.toString('utf8') })})])`)
  let active = 0
  let maxActive = 0
  const { promise: both, resolve: bothRunning } = signal()
  const { promise: firstDone, resolve: firstWritten } = signal()
  const nested = (content, order) => handler(
    makeExec('write', { file_path: file, content: content.toString('utf8') }, { parent: rootExec }),
    async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (active === 2) bothRunning()
        await both
        if (order === 2) await firstDone
        fs.writeFileSync(file, content)
        firstWritten()
        return okResult()
      } finally {
        active -= 1
      }
    },
  )
  await handler(rootExec, async () => {
    await Promise.all([nested(b, 1), nested(c, 2)])
    return okResult()
  })
  assert.equal(maxActive, 2, '两个嵌套写文件调用应并发执行，不能被外层锁串行')
  assert.deepEqual(fs.readFileSync(file), c)
  const rows = historyFor(f.backupRoot, file)
  const hashes = rows.map(row => row.item.sha256)
  assert.ok(hashes.includes(sha256Hex(a)), JSON.stringify(rows.map(row => row.item)))
  const rowA = rows.find(row => row.item.sha256 === sha256Hex(a) && row.item.existed === true)
  assert.ok(rowA, JSON.stringify(rows.map(row => row.item)))
  restoreItem(rowA.item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), a)
})

test('【更正4.并行嵌套命令】两个嵌套命令行并发执行：互不串行，甲等乙写文件不死锁', async (t) => {
  const f = fixture()
  const marker = path.join(f.workspace, '合同', '乙写出的标记.txt')
  const { handler } = setup(t, f)
  const rootExec = runCodeExec(`await Promise.all([tools.pwsh({ command: 'wait-marker' }), tools.pwsh({ command: 'write-marker' })])`)
  let active = 0
  let maxActive = 0
  const nested = (command, body) => handler(
    makeExec('pwsh', { command }, { parent: rootExec }),
    async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        await body()
        return okResult()
      } finally {
        active -= 1
      }
    },
  )
  const waiting = signal()
  const written = signal()
  await handler(rootExec, async () => {
    await Promise.all([
      nested('wait-marker', async () => {
        waiting.resolve()
        await written.promise // 嵌套命令行被外层锁串行卡住时，这里等不到，用例超时失败
        assert.ok(fs.existsSync(marker))
      }),
      nested('write-marker', async () => {
        await waiting.promise
        fs.writeFileSync(marker, '乙写出的内容\n', 'utf8')
        written.resolve()
      }),
    ])
    return okResult()
  })
  assert.equal(maxActive, 2, '两个嵌套命令行应并发执行')
  assert.equal(fs.readFileSync(marker, 'utf8'), '乙写出的内容\n')
})

test('【更正4.嵌套命令行】程序直写 B 后调嵌套命令行写 C：按先后各记一条、外层不重复记', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '嵌套命令行.txt')
  const a = Buffer.from('A 原文\n', 'utf8')
  const b = Buffer.from('B 程序直写版\n', 'utf8')
  const c = Buffer.from('C 嵌套命令行改后的更长内容\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  const rootExec = runCodeExec(`const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(b.toString('utf8'))}); await tools.pwsh({ command: 'echo nested' })`)
  await handler(rootExec, async () => {
    fs.writeFileSync(file, b)
    await handler(makeExec('pwsh', { command: 'echo nested' }, { parent: rootExec }), async () => {
      fs.writeFileSync(file, c)
      return okResult()
    })
    return okResult()
  })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 2, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].item.sha256, sha256Hex(a))
  assert.equal(rows[0].item.after_sha256, sha256Hex(b))
  assert.equal(rows[1].event.tool, 'pwsh')
  assert.equal(rows[1].item.sha256, sha256Hex(b))
  assert.equal(rows[1].item.after_sha256, sha256Hex(c))
})

test('【更正4.4】程序写完立刻结束，下一次调用紧接着开始：第一次的改动记在第一次名下', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '连续调用.txt')
  const a = Buffer.from('A\n', 'utf8')
  const b = Buffer.from('B 第一次改\n', 'utf8')
  const c = Buffer.from('C 第二次改得更长一点\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  await handler(runCodeExec(`await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(b.toString('utf8'))}))`, { sessionId: 's-first' }), async () => {
    fs.writeFileSync(file, b)
    return okResult()
  })
  await handler(makeExec('bash', { command: 'echo second' }, { sessionId: 's-second' }), async () => {
    fs.writeFileSync(file, c)
    return okResult()
  })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 2, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].event.sessionId, 's-first')
  assert.equal(rows[0].item.sha256, sha256Hex(a))
  assert.equal(rows[0].item.after_sha256, sha256Hex(b))
  assert.equal(rows[1].event.tool, 'bash')
  assert.equal(rows[1].event.sessionId, 's-second')
  assert.equal(rows[1].item.sha256, sha256Hex(b))
  assert.equal(rows[1].item.after_sha256, sha256Hex(c))
})

test('【更正4.5】执行后文件被占用：事件里有 A 能恢复，放开后再跑一次不重复记', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '执行后被占用.txt')
  const a = Buffer.from('A 原文\n', 'utf8')
  const b = Buffer.from('B 程序改后内容\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  let release = null
  const rootExec = runCodeExec(`await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(b.toString('utf8'))}))`)
  const output = await handler(rootExec, async () => {
    fs.writeFileSync(file, b)
    release = await lockFileExclusively(file)
    return okResult()
  })
  try {
    assert.match(output.content[0].text, /提醒：没能确认 .*执行后被占用\.txt 现在的内容（/)
    assert.doesNotMatch(output.content[0].text, /没有留底/)
  } finally {
    if (release) await release()
  }
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].item.change, 'modified')
  assert.equal(rows[0].item.existed, true)
  assert.equal(rows[0].item.sha256, sha256Hex(a))
  assert.equal(Object.hasOwn(rows[0].item, 'after_sha256'), false)
  await handler(runCodeExec('"no change"'), async () => okResult())
  assert.equal(historyFor(f.backupRoot, file).length, 1, JSON.stringify(readEvents(f.backupRoot)))
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), a)
})

test('【更正4.6】执行前被占用、执行后放开：没改就不记，不会误记成工具改的', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '执行前被占用.txt')
  const a = Buffer.from('A 原文\n', 'utf8')
  fs.writeFileSync(file, a)
  const { handler } = setup(t, f)
  let release = await lockFileExclusively(file)
  await handler(runCodeExec('"no change"'), async () => {
    if (release) {
      await release()
      release = null
    }
    return okResult()
  })
  assert.equal(readEvents(f.backupRoot).length, 0, JSON.stringify(readEvents(f.backupRoot)))
})

test('【更正4.7】文件夹移出原位换成同名文件：旧文件都记 deleted 可恢复；手工这样换不记', async (t) => {
  const f = fixture()
  const dir = path.join(f.workspace, '案件资料')
  fs.mkdirSync(dir, { recursive: true })
  const fileA = path.join(dir, '甲.txt')
  const fileB = path.join(dir, '乙.txt')
  const a = Buffer.from('甲原文\n', 'utf8')
  const b = Buffer.from('乙原文\n', 'utf8')
  fs.writeFileSync(fileA, a)
  fs.writeFileSync(fileB, b)
  const outside = path.join(f.dir, '工作区外')
  fs.mkdirSync(outside, { recursive: true })
  const { handler } = setup(t, f)
  await handler(runCodeExec('"swap folder"'), async () => {
    fs.renameSync(dir, path.join(outside, '案件资料'))
    fs.writeFileSync(dir, '同名的普通文件', 'utf8')
    return okResult()
  })
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, 1, JSON.stringify(events))
  const items = events[0].items
  const deletedA = items.find(item => samePath(item.path, fileA))
  const deletedB = items.find(item => samePath(item.path, fileB))
  const createdDir = items.find(item => samePath(item.path, dir))
  assert.equal(deletedA?.change, 'deleted')
  assert.equal(deletedA?.existed, true)
  assert.equal(deletedA?.sha256, sha256Hex(a))
  assert.equal(deletedB?.change, 'deleted')
  assert.equal(deletedB?.existed, true)
  assert.equal(deletedB?.sha256, sha256Hex(b))
  assert.equal(createdDir?.change, 'created')
  assert.equal(createdDir?.existed, false)
  restoreItem(createdDir, f.backupRoot, true, f.workspace)
  restoreItem(deletedA, f.backupRoot, true, f.workspace)
  restoreItem(deletedB, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(fileA), a)
  assert.deepEqual(fs.readFileSync(fileB), b)

  const f2 = fixture()
  const dir2 = path.join(f2.workspace, '手工换目录')
  fs.mkdirSync(dir2, { recursive: true })
  const oldFile = path.join(dir2, '材料.txt')
  fs.writeFileSync(oldFile, '旧原件\n', 'utf8')
  const { handler: handler2 } = setup(t, f2)
  await handler2(makeExec('bash', { command: 'echo init' }), async () => okResult())
  const outside2 = path.join(f2.dir, '工作区外')
  fs.mkdirSync(outside2, { recursive: true })
  fs.renameSync(dir2, path.join(outside2, '手工换目录'))
  fs.writeFileSync(dir2, '同名普通文件', 'utf8')
  const before = readEvents(f2.backupRoot).length
  await handler2(makeExec('bash', { command: 'echo noop' }), async () => okResult())
  const added = readEvents(f2.backupRoot).slice(before)
  assert.equal(added.length, 0, JSON.stringify(added))
})

test('【更正4.8】正则/字符类/注释里的引号不影响外部路径；越界 Unicode 转义不抛错', async (t) => {
  const f = fixture()
  const outside = path.join(f.dir, '外部 目录')
  fs.mkdirSync(outside, { recursive: true })
  const fileA = path.join(outside, '甲 文件.txt')
  const fileB = path.join(outside, '乙 文件.txt')
  const a = Buffer.from('外部甲原文\n', 'utf8')
  const b = Buffer.from('外部乙原文\n', 'utf8')
  fs.writeFileSync(fileA, a)
  fs.writeFileSync(fileB, b)
  const pathA = process.platform === 'win32' ? fileA.replace(/\\/g, '/') : fileA
  const pathB = process.platform === 'win32' ? fileB.replace(/\\/g, '/') : fileB
  const codeWithRegex = [
    "const re = /'/",
    "const re2 = /['\"]/",
    "const text = \"字符串里的 ' 和 \\\" 双引号\"",
    "// 注释里的 ' 和 \"",
    "/* 块注释里的 ' 和 /\\'/ */",
    `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(pathA)}, '改后'))`,
  ].join('\n')
  assert.deepEqual(codeTargets(codeWithRegex, f.workspace).map(item => path.normalize(item)), [path.normalize(fileA)])
  const { handler } = setup(t, f)
  await handler(runCodeExec(codeWithRegex), async () => {
    fs.writeFileSync(fileA, '改后')
    return okResult()
  })
  const rowsA = historyFor(f.backupRoot, fileA)
  assert.equal(rowsA.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rowsA[0].item.sha256, sha256Hex(a))
  restoreItem(rowsA[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(fileA), a)

  const badPathLiteral = `${JSON.stringify(pathB).slice(0, -1)}\\u{110000}"`
  const codeWithBadUnicode = [
    "const bad = '\\u{110000}'",
    "const bad2 = \"\\u12\"",
    `const badPath = ${badPathLiteral}`,
    `const re = /'/; /* ' */`,
    `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(pathB)}, '改后'))`,
  ].join('\n')
  assert.deepEqual(codeTargets(codeWithBadUnicode, f.workspace).map(item => path.normalize(item)), [path.normalize(fileB)])
  await handler(runCodeExec(codeWithBadUnicode), async () => {
    fs.writeFileSync(fileB, '改后')
    return okResult()
  })
  const rowsB = historyFor(f.backupRoot, fileB)
  assert.equal(rowsB.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rowsB[0].item.sha256, sha256Hex(b))
  restoreItem(rowsB[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(fileB), b)
})

test('【更正4.超限过再改小】超过大小没留底的文件改小后记 modified(existed=true, unavailable)，恢复拒绝且不删文件', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '先超大后变小.txt')
  const big = 'x'.repeat(80)
  const small = '缩小后内容\n'
  fs.writeFileSync(file, big, 'utf8')
  const { handler } = setup(t, f, { maxFileBytes: 40 })
  const output = await handler(runCodeExec(`await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(small)}))`), async () => {
    fs.writeFileSync(file, small, 'utf8')
    return okResult()
  })
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  const item = rows[0].item
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(item.change, 'modified')
  assert.equal(item.existed, true)
  assert.equal(item.unavailable, true)
  assert.equal(item.sha256, null)
  assert.equal(item.after_sha256, sha256Hex(Buffer.from(small, 'utf8')))
  assert.match(output.content[0].text, /提醒：以下内容没有留底：/)
  assert.ok(output.content[0].text.includes(file))
  assert.throws(() => restoreItem(item, f.backupRoot, true, f.workspace))
  assert.equal(fs.readFileSync(file, 'utf8'), small)
  const cli = spawnSync(process.execPath, [restoreCliPath, 'restore-file', file, '--original'], {
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
  assert.notEqual(cli.status, 0, `restore CLI should refuse: ${cli.stdout} ${cli.stderr}`)
  assert.equal(fs.readFileSync(file, 'utf8'), small)
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'restore_file', arguments: { path: file, original: true } } }
  const mcp = spawnSync(process.execPath, [restoreMcpPath], {
    input: `${JSON.stringify(message)}\n`,
    encoding: 'utf8',
    env: { ...process.env, WORKBENCH_BACKUP_ROOT: f.backupRoot, WORKBENCH_WORKSPACE: f.workspace },
  })
  assert.equal(mcp.status, 0, mcp.stderr)
  const reply = JSON.parse(mcp.stdout.trim())
  assert.equal(reply.result?.isError, true, JSON.stringify(reply))
  assert.equal(fs.readFileSync(file, 'utf8'), small)
})

test('【更正4.锁/末尾换行】事件文件末尾缺换行：追加前先补换行，旧事件和新事件都能读', (t) => {
  const f = fixture()
  fs.mkdirSync(f.backupRoot, { recursive: true })
  const file = path.join(f.backupRoot, 'events.jsonl')
  const oldEvent = {
    id: 'ev-000001', ts: new Date().toISOString(), kind: 'shell', tool: 'old', sessionId: null,
    items: [{ path: 'x', rel: 'x', existed: true, sha256: null, change: 'modified' }], skipped: [],
  }
  fs.writeFileSync(file, JSON.stringify(oldEvent), 'utf8')
  const store = openStore(f.roots)
  t.after(() => {
    store.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  })
  const appended = store.appendEvent({ kind: 'shell', tool: 'new', sessionId: null, items: [], skipped: [] })
  assert.equal(appended.id, 'ev-000002')
  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(raw.endsWith('\n'), 'events file should end with newline')
  const events = readEvents(f.backupRoot)
  assert.deepEqual(events.map(event => event.id), ['ev-000001', 'ev-000002'])
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2)
})

test('【更正4.10】两个会话同时用同一个工作区：两边改的都能恢复', async (t) => {
  const f = fixture()
  const fileA = path.join(f.workspace, '合同', '会话一.txt')
  const fileB = path.join(f.workspace, '合同', '会话二.txt')
  const a = Buffer.from('会话一原文\n', 'utf8')
  const b = Buffer.from('会话二原文\n', 'utf8')
  fs.writeFileSync(fileA, a)
  fs.writeFileSync(fileB, b)
  const { handler } = setup(t, f)
  const running = [signal(), signal()]
  const both = Promise.all(running.map(item => item.promise))
  await Promise.all([
    handler(runCodeExec(`await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(fileA)}, '会话一改后'))`, { sessionId: 'session-1' }), async () => {
      running[0].resolve()
      await both
      fs.writeFileSync(fileA, '会话一改后', 'utf8')
      return okResult()
    }),
    handler(runCodeExec(`await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(fileB)}, '会话二改后'))`, { sessionId: 'session-2' }), async () => {
      running[1].resolve()
      await both
      fs.writeFileSync(fileB, '会话二改后', 'utf8')
      return okResult()
    }),
  ])
  for (const [file, original, sessionId] of [[fileA, a, 'session-1'], [fileB, b, 'session-2']]) {
    const rows = historyFor(f.backupRoot, file)
    const originalRow = rows.find(row => row.event.sessionId === sessionId && row.item.existed === true && row.item.sha256 === sha256Hex(original))
    assert.ok(originalRow, `${file} session=${sessionId}: ${JSON.stringify(rows.map(row => ({ session: row.event.sessionId, item: row.item })))}`)
    restoreItem(originalRow.item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(file), original)
  }
})

test('【更正4.8-单测】越界 Unicode 转义和非 ASCII 转义都只放弃该候选，不影响后面的正常路径', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
  const outside = path.join(f.dir, '外部')
  fs.mkdirSync(outside, { recursive: true })
  const good = path.join(outside, '好 文件.txt')
  fs.writeFileSync(good, '好', 'utf8')
  const goodLiteral = JSON.stringify(process.platform === 'win32' ? good.replace(/\\/g, '/') : good)
  const badPathLiteral = `${goodLiteral.slice(0, -1)}\\u{110000}"`
  const code = [
    "const bad1 = '\\u{110000}'",
    "const bad2 = '\\xZZ'",
    `const badPath = ${badPathLiteral}`,
    `const re = /'/; // '`,
    `const good = ${goodLiteral}`,
  ].join('\n')
  assert.deepEqual(codeTargets(code, f.workspace).map(item => path.normalize(item)), [path.normalize(good)])
})
