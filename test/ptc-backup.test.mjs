import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import {
  codeTargets, commandTargets, historyFor, openStore, readEvents, resolveRoots, restoreItem,
} from '../lib/store.js'

const restoreMcp = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))
let activeRootToken = Symbol('root')
const PARENT = { get token() { return activeRootToken }, host: undefined }

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function syntheticDocx(tag) {
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
    Buffer.from(`合成合同 ${tag}\n`, 'utf8'),
    Buffer.from([0x00, 0xff, 0x10, 0x80, 0xfe]),
  ])
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ptc-'))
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

function execOf(name, args, extra = {}) {
  const token = extra.token ?? Symbol(name)
  if (extra.parent == null) activeRootToken = token
  return { token, name, arguments: args, agent: { session: { id: 'session-ptc' } }, ...extra }
}

function sameKey(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}


function callRestoreMcp(f, name, args) {
  const message = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: args },
  }
  const child = spawnSync(process.execPath, [restoreMcp], {
    input: `${JSON.stringify(message)}\n`,
    encoding: 'utf8',
    env: {
      ...process.env,
      WORKBENCH_BACKUP_ROOT: f.backupRoot,
      WORKBENCH_WORKSPACE: f.workspace,
    },
  })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim()).result
}

async function runNoopTool(handler, tool) {
  const args = tool === 'run_code' ? { code: '"ok"', description: '预热索引' } : { command: 'echo ok' }
  return handler(execOf(tool, args), async () => ({ content: [{ type: 'text', text: 'ok' }] }))
}

async function runWriteTool(handler, store, tool, file, content) {
  const args = tool === 'run_code'
    ? { code: `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)})`, description: '写文件' }
    : { command: 'echo update' }
  return handler(execOf(tool, args), async () => {
    fs.writeFileSync(file, content, 'utf8')
    return { content: [{ type: 'text', text: 'ok' }] }
  })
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
  const original = fs.readFileSync
  fs.readFileSync = function patched(target, ...rest) {
    if (String(target) === file) {
      const error = new Error(`EBUSY: resource busy or locked, open '${file}'`)
      error.code = 'EBUSY'
      throw error
    }
    return original.call(fs, target, ...rest)
  }
  return Promise.resolve(async () => { fs.readFileSync = original })
}

function jsQuote(value, quote) {
  let out = ''
  for (const ch of value) {
    if (ch === '\\') out += '\\\\'
    else if (ch === quote) out += `\\${quote}`
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else out += ch
  }
  return `${quote}${out}${quote}`
}

test('【例1】run_code 用 fs 直接改工作区里的 docx 和 txt：各留 1 份原文，恢复后逐字节相同', async (t) => {
  const f = fixture()
  const docx = path.join(f.workspace, '合同', '代理合同.docx')
  const txt = path.join(f.workspace, '合同', '代理合同说明.txt')
  const origDocx = syntheticDocx('第一版')
  const origTxt = Buffer.from('第一版说明：虚构甲方星河贸易有限公司\r\n', 'utf8')
  fs.writeFileSync(docx, origDocx)
  fs.writeFileSync(txt, origTxt)
  const { handler, backup } = setup(t, f)
  const code = [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(docx)}, Buffer.from('改后的合成 docx 内容'))`,
    `fs.writeFileSync(${JSON.stringify(txt)}, '改后的说明')`,
  ].join('\n')
  const result = await handler(execOf('run_code', { code, description: '直接修改工作区文件' }), async () => {
    fs.writeFileSync(docx, Buffer.from('改后的合成 docx 内容 v2'))
    fs.writeFileSync(txt, '改后的说明', 'utf8')
    return { content: [{ type: 'text', text: '程序已运行' }] }
  })
  assert.equal(result.content[0].text, '程序已运行')
  const docxRows = historyFor(f.backupRoot, docx)
  const txtRows = historyFor(f.backupRoot, txt)
  assert.equal(docxRows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(txtRows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(docxRows[0].event.kind, 'shell')
  assert.equal(docxRows[0].event.tool, 'run_code')
  assert.equal(docxRows[0].item.change, 'modified')
  assert.equal(docxRows[0].item.existed, true)
  assert.equal(txtRows[0].event.kind, 'shell')
  assert.equal(txtRows[0].event.tool, 'run_code')
  assert.equal(txtRows[0].item.existed, true)

  const listed = callRestoreMcp(f, 'list_recent_changes', { limit: 10 })
  assert.equal(listed.isError, undefined)
  assert.match(listed.content[0].text, /run_code/)
  assert.ok(listed.content[0].text.includes(docx))
  assert.ok(listed.content[0].text.includes(txt))
  for (const file of [docx, txt]) {
    const restored = callRestoreMcp(f, 'restore_file', { path: file, original: true })
    assert.equal(restored.isError, undefined, JSON.stringify(restored))
  }
  assert.deepEqual(fs.readFileSync(docx), origDocx)
  assert.deepEqual(fs.readFileSync(txt), origTxt)
})

test('【例2】新建、改名、删除各一次：事件里分别是 created、deleted 加 created、deleted，删除的能恢复', async (t) => {
  const f = fixture()
  const created = path.join(f.workspace, '新建文书.txt')
  const renameFrom = path.join(f.workspace, '改名前.txt')
  const renameTo = path.join(f.workspace, '改名后.txt')
  const deleted = path.join(f.workspace, '合同', '待删除.txt')
  fs.writeFileSync(renameFrom, '改名前的内容\n', 'utf8')
  fs.writeFileSync(deleted, '删除前的内容\n', 'utf8')
  const deletedBytes = fs.readFileSync(deleted)
  const renameBytes = fs.readFileSync(renameFrom)
  const { handler, backup } = setup(t, f)
  const code = [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(created)}, '新建内容')`,
    `fs.renameSync(${JSON.stringify(renameFrom)}, ${JSON.stringify(renameTo)})`,
    `fs.unlinkSync(${JSON.stringify(deleted)})`,
  ].join('\n')
  await handler(execOf('run_code', { code, description: '新建、改名、删除' }), async () => {
    fs.writeFileSync(created, '新建内容', 'utf8')
    fs.renameSync(renameFrom, renameTo)
    fs.unlinkSync(deleted) // 中文文件名在 Windows 上 rmSync 会静默失败，用 unlinkSync
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const events = readEvents(f.backupRoot)
  const shellEvents = events.filter(event => event.kind === 'shell')
  assert.equal(shellEvents.length, 1, JSON.stringify(events))
  const event = shellEvents[0]
  assert.equal(event.tool, 'run_code')
  const findItem = (target) => event.items.find(item => sameKey(item.path, target))
  const createdItem = findItem(created)
  const fromItem = findItem(renameFrom)
  const toItem = findItem(renameTo)
  const deletedItem = findItem(deleted)
  assert.equal(createdItem?.change, 'created', JSON.stringify(event))
  assert.equal(createdItem?.existed, false)
  assert.equal(fromItem?.change, 'deleted', JSON.stringify(event))
  assert.equal(fromItem?.existed, true)
  assert.equal(fromItem?.sha256, sha256Hex(renameBytes))
  assert.equal(toItem?.change, 'created', JSON.stringify(event))
  assert.equal(toItem?.existed, false)
  assert.equal(deletedItem?.change, 'deleted', JSON.stringify(event))
  assert.equal(deletedItem?.existed, true)
  assert.equal(deletedItem?.sha256, sha256Hex(deletedBytes))

  restoreItem(deletedItem, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(deleted), deletedBytes)
  restoreItem(fromItem, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(renameFrom), renameBytes)
  restoreItem(toItem, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(renameTo), false)
  restoreItem(createdItem, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(created), false)
})

test('【例3】程序里调官方 write 改甲，再直接改乙：甲、乙各只有 1 条留底', async (t) => {
  const f = fixture()
  const a = path.join(f.workspace, '甲.txt')
  const b = path.join(f.workspace, '乙.txt')
  const origA = Buffer.from('甲的原文\n', 'utf8')
  const origB = Buffer.from('乙的原文\n', 'utf8')
  fs.writeFileSync(a, origA)
  fs.writeFileSync(b, origB)
  const { handler, backup } = setup(t, f)
  const code = [
    `await tools.write({ file_path: ${JSON.stringify(a)}, content: '官方写入甲' })`,
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(b)}, '程序直接改乙')`,
  ].join('\n')
  await handler(execOf('run_code', { code, description: '调官方 write 再直接改另一个文件' }), async () => {
    const nested = await handler(
      execOf('write', { file_path: a, content: '官方写入甲' }, { parent: PARENT }),
      async () => {
        fs.writeFileSync(a, '官方写入甲', 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    )
    assert.equal(nested.content[0].text, 'ok')
    fs.writeFileSync(b, '程序直接改乙', 'utf8')
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const events = readEvents(f.backupRoot)
  const aRows = historyFor(f.backupRoot, a)
  const bRows = historyFor(f.backupRoot, b)
  assert.equal(aRows.length, 1, JSON.stringify(events))
  assert.equal(bRows.length, 1, JSON.stringify(events))
  assert.equal(aRows[0].event.kind, 'file')
  assert.equal(aRows[0].event.tool, 'write')
  assert.equal(aRows[0].item.existed, true)
  assert.equal(aRows[0].item.sha256, sha256Hex(origA))
  assert.equal(bRows[0].event.kind, 'shell')
  assert.equal(bRows[0].event.tool, 'run_code')
  assert.equal(bRows[0].item.existed, true)
  assert.equal(bRows[0].item.sha256, sha256Hex(origB))
  const shellEvents = events.filter(event => event.kind === 'shell')
  assert.equal(shellEvents.length, 1)
  assert.equal(shellEvents[0].items.length, 1, JSON.stringify(shellEvents[0]))
  assert.ok(sameKey(shellEvents[0].items[0].path, b))
  restoreItem(aRows[0].item, f.backupRoot, true, f.workspace)
  restoreItem(bRows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(a), origA)
  assert.deepEqual(fs.readFileSync(b), origB)
})

test('【例4】官方 write 改甲之后又直接改甲：两条，能分别恢复到最初和中间那版', async (t) => {
  const f = fixture()
  const a = path.join(f.workspace, '甲.txt')
  const original = '最初版本\n'
  const middle = '官方工具写入的中间版本，内容更长一些\n'
  const final = '最终'
  fs.writeFileSync(a, original, 'utf8')
  const { handler, backup } = setup(t, f)
  const code = [
    `await tools.write({ file_path: ${JSON.stringify(a)}, content: '官方工具写入的中间版本，内容更长一些\\n' })`,
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(a)}, '最终')`,
  ].join('\n')
  await handler(execOf('run_code', { code, description: '官方写完再直接改同一个文件' }), async () => {
    await handler(
      execOf('write', { file_path: a, content: middle }, { parent: PARENT }),
      async () => {
        fs.writeFileSync(a, middle, 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    )
    fs.writeFileSync(a, final, 'utf8')
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const rows = historyFor(f.backupRoot, a)
  assert.equal(rows.length, 2, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.kind, 'file')
  assert.equal(rows[0].event.tool, 'write')
  assert.equal(rows[0].item.existed, true)
  assert.equal(rows[0].item.sha256, sha256Hex(Buffer.from(original)))
  assert.equal(rows[1].event.kind, 'shell')
  assert.equal(rows[1].event.tool, 'run_code')
  assert.equal(rows[1].item.existed, true)
  assert.equal(rows[1].item.sha256, sha256Hex(Buffer.from(middle)))
  assert.equal(rows[1].item.after_sha256, sha256Hex(Buffer.from(final)))
  restoreItem(rows[1].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(a, 'utf8'), middle)
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(a, 'utf8'), original)
})

test('【例5】同时嵌套调两个写文件工具：两个文件都有留底，不重复、不漏', async (t) => {
  const f = fixture()
  const a = path.join(f.workspace, '甲.txt')
  const b = path.join(f.workspace, '乙.txt')
  const origA = Buffer.from('甲原文\n', 'utf8')
  const origB = Buffer.from('乙原文\n', 'utf8')
  fs.writeFileSync(a, origA)
  fs.writeFileSync(b, origB)
  const { handler, backup } = setup(t, f)
  const code = `await Promise.all([tools.write({ file_path: ${JSON.stringify(a)}, content: '改甲' }), tools.write({ file_path: ${JSON.stringify(b)}, content: '改乙' })])`
  let running = 0
  let release
  const both = new Promise(resolve => { release = resolve })
  const nestedWrite = (file, content) => handler(
    execOf('write', { file_path: file, content }, { parent: PARENT }),
    async () => {
      running += 1
      if (running === 2) release()
      await both
      fs.writeFileSync(file, content, 'utf8')
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  )
  await handler(execOf('run_code', { code, description: '并行调两个 write' }), async () => {
    await Promise.all([nestedWrite(a, '改甲'), nestedWrite(b, '改乙')])
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const events = readEvents(f.backupRoot)
  assert.equal(events.filter(event => event.kind === 'shell').length, 0, JSON.stringify(events))
  assert.equal(events.length, 2, JSON.stringify(events))
  for (const [file, original] of [[a, origA], [b, origB]]) {
    const rows = historyFor(f.backupRoot, file)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].event.tool, 'write')
    assert.equal(rows[0].item.existed, true)
    assert.equal(rows[0].item.sha256, sha256Hex(original))
    restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(file), original)
  }
})

test('【例6】工作区外的绝对路径，各种写法各一条：有留底、能恢复', async (t) => {
  const f = fixture()
  const ext = path.join(f.dir, '外部 目录')
  const escapedDir = path.join(f.dir, '反斜杠\\目录')
  fs.mkdirSync(ext, { recursive: true })
  fs.mkdirSync(escapedDir, { recursive: true })
  const files = [
    { name: '单引号', file: path.join(ext, "单引号 '合同' 副本.txt"), literal: (p) => jsQuote(p, "'") },
    { name: '双引号', file: path.join(ext, '双引号 合同.txt'), literal: (p) => jsQuote(p, '"') },
    { name: '反引号', file: path.join(ext, '反引号 合同.txt'), literal: (p) => jsQuote(p, '`') },
    { name: '正斜杠', file: path.join(ext, '正斜杠 合同.txt'), literal: (p) => jsQuote(p.split(path.sep).join('/'), '"') },
    { name: '反斜杠转义', file: path.join(escapedDir, '合同 副本.txt'), literal: (p) => jsQuote(p, '"') },
  ]
  const originals = new Map()
  files.forEach((item, index) => {
    const buf = Buffer.concat([
      Buffer.from(`外部原文-${item.name}-${index}：虚构客户星河贸易有限公司\n`, 'utf8'),
      Buffer.from([0x00, index + 1, 0xfe]),
    ])
    originals.set(item.file, buf)
    fs.writeFileSync(item.file, buf)
  })
  const { handler } = setup(t, f)
  const code = [
    "import fs from 'node:fs'",
    ...files.map((item, index) => `fs.writeFileSync(${item.literal(item.file)}, '外部改后 ${index}')`),
  ].join('\n')
  await handler(execOf('run_code', { code, description: '直接改工作区外的文件' }), async () => {
    files.forEach((item, index) => fs.writeFileSync(item.file, `外部改后 ${index}`, 'utf8'))
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  for (const item of files) {
    const rows = historyFor(f.backupRoot, item.file)
    const fileRows = rows.filter(row => row.event.kind === 'file')
    assert.equal(fileRows.length, 1, `${item.name}: ${JSON.stringify(readEvents(f.backupRoot))}`)
    assert.equal(fileRows[0].event.tool, 'run_code')
    assert.equal(fileRows[0].item.existed, true)
    assert.equal(fileRows[0].item.sha256, sha256Hex(originals.get(item.file)))
    restoreItem(fileRows[0].item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(item.file), originals.get(item.file), item.name)
  }
})

test('【例6-单测】codeTargets 只取程序文字里写死、存在且在工作区外的绝对路径', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
  const inWork = path.join(f.workspace, '说明.txt')
  fs.writeFileSync(inWork, '工作区内\n', 'utf8')
  const outside = path.join(f.dir, '工作区外 目录')
  const escapedDir = path.join(f.dir, '反斜杠\\目录')
  fs.mkdirSync(outside, { recursive: true })
  fs.mkdirSync(escapedDir, { recursive: true })
  const fileA = path.join(outside, "合同 '副本'.txt")
  const fileB = path.join(escapedDir, '甲 乙.txt')
  fs.writeFileSync(fileA, '甲', 'utf8')
  fs.writeFileSync(fileB, '乙', 'utf8')
  const code = [
    `const a = ${jsQuote(fileA, "'")}`,
    `const b = ${jsQuote(fileA, '"')}`,
    `const c = ${jsQuote(fileA, '`')}`,
    `const d = ${jsQuote(fileA.split(path.sep).join('/'), '"')}`,
    `const e = ${jsQuote(fileB, "'")}`,
    `const dup = ${jsQuote(fileB, '"')}`,
    `// ${jsQuote(fileA, '"')}`,
    `/* ${jsQuote(fileB, '"')} */`,
    `const work = ${jsQuote(inWork, '"')}`,
    "const rel = '合同/代理合同.txt'",
    `const dir = ${jsQuote(outside, '"')}`,
    'const missing = "/不存在/的路径.txt"',
    `const dynamic = \`\${${jsQuote(outside, '"')}}/动态.txt\``,
    `const interp = \`\${${jsQuote(outside, '"')}}\${'/动态.txt'}\``,
  ].join('\n')
  const targets = codeTargets(code, f.workspace)
  const expected = [path.normalize(fileA), path.normalize(fileB)].sort()
  assert.deepEqual([...targets].sort(), expected)
  assert.deepEqual(
    commandTargets(`Remove-Item -LiteralPath "${inWork}"`, f.workspace),
    [inWork],
  )
})

test('【例7】next() 抛错：已改文件有留底，原错误原样抛出（run_code 与命令行）', async (t) => {
  const f = fixture()
  const txt = path.join(f.workspace, '说明.txt')
  const cmdFile = path.join(f.workspace, '命令说明.txt')
  const original = Buffer.from('第一版\n', 'utf8')
  const cmdOriginal = Buffer.from('命令行原文\n', 'utf8')
  fs.writeFileSync(txt, original)
  fs.writeFileSync(cmdFile, cmdOriginal)
  const { handler, backup } = setup(t, f)

  const boom = new Error('程序被取消')
  const code = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(txt)}, '被取消前改了一部分')`
  let caught = null
  try {
    await handler(execOf('run_code', { code, description: '会被取消的程序' }), async () => {
      fs.writeFileSync(txt, '被取消前改了一部分', 'utf8')
      throw boom
    })
  } catch (error) {
    caught = error
  }
  assert.equal(caught, boom)
  const txtRows = historyFor(f.backupRoot, txt)
  assert.equal(txtRows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(txtRows[0].event.kind, 'shell')
  assert.equal(txtRows[0].event.tool, 'run_code')
  assert.equal(txtRows[0].item.sha256, sha256Hex(original))
  restoreItem(txtRows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(txt), original)

  const boom2 = new Error('命令行超时')
  let caught2 = null
  try {
    await handler(execOf('bash', { command: 'echo hello' }), async () => {
      fs.writeFileSync(cmdFile, '命令行改的内容', 'utf8')
      throw boom2
    })
  } catch (error) {
    caught2 = error
  }
  assert.equal(caught2, boom2)
  const cmdRows = historyFor(f.backupRoot, cmdFile)
  assert.equal(cmdRows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(cmdRows[0].event.kind, 'shell')
  assert.equal(cmdRows[0].event.tool, 'bash')
  assert.equal(cmdRows[0].item.sha256, sha256Hex(cmdOriginal))
  restoreItem(cmdRows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(cmdFile), cmdOriginal)
})

test('【例7】next() 返回失败：已改文件有留底，失败结果原样返回', async (t) => {
  const f = fixture()
  const txt = path.join(f.workspace, '说明.txt')
  const original = Buffer.from('第一版\n', 'utf8')
  fs.writeFileSync(txt, original)
  const { handler, backup } = setup(t, f)
  const failure = { isError: true, content: [{ type: 'text', text: '程序执行失败：语法错误' }] }
  const code = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(txt)}, '失败前改了文件')`
  const output = await handler(execOf('run_code', { code, description: '会失败的程序' }), async () => {
    fs.writeFileSync(txt, '失败前改了文件', 'utf8')
    return failure
  })
  assert.equal(output, failure)
  assert.deepEqual(output.content, [{ type: 'text', text: '程序执行失败：语法错误' }])
  const rows = historyFor(f.backupRoot, txt)
  assert.equal(rows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[0].event.tool, 'run_code')
  assert.equal(rows[0].item.sha256, sha256Hex(original))
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(txt), original)
})

test('【例8】留底目录被占用：程序照常执行，结果带提醒', async (t) => {
  const f = fixture()
  const txt = path.join(f.workspace, '说明.txt')
  fs.writeFileSync(txt, '第一版\n', 'utf8')
  const blocker = path.join(f.dir, 'not-a-dir')
  fs.writeFileSync(blocker, '占用', 'utf8')
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const backup = install(ctx, { workspaceRoot: f.workspace, backupRoot: blocker })
  t.after(() => {
    backup.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  })
  let ran = false
  const code = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(txt)}, '改过')`
  const output = await handler(execOf('run_code', { code, description: '留底失败也要执行' }), async () => {
    ran = true
    fs.writeFileSync(txt, '改过', 'utf8')
    return { content: [{ type: 'text', text: '执行完成' }] }
  })
  assert.equal(ran, true)
  assert.equal(fs.readFileSync(txt, 'utf8'), '改过')
  assert.match(output.content[0].text, /^执行完成\n\n提醒：以下内容没有留底：/)
})

test('【例9】cua_run_code 同样走一遍例 1，且不改写程序参数', async (t) => {
  const f = fixture()
  const docx = path.join(f.workspace, '合同', '代理合同.docx')
  const txt = path.join(f.workspace, '合同', '代理合同说明.txt')
  const origDocx = syntheticDocx('cua 第一版')
  const origTxt = Buffer.from('cua 第一版说明\r\n', 'utf8')
  fs.writeFileSync(docx, origDocx)
  fs.writeFileSync(txt, origTxt)
  const { handler, backup } = setup(t, f)
  const code = [
    "import fs from 'node:fs'",
    'const inner = \'Remove-Item -LiteralPath "x"\'',
    `fs.writeFileSync(${JSON.stringify(docx)}, 'cua 改过的 docx')`,
    `fs.writeFileSync(${JSON.stringify(txt)}, 'cua 改过的 txt')`,
  ].join('\n')
  const args = { code, description: 'cua 程序直接改工作区文件' }
  const exec = execOf('cua_run_code', args)
  const output = await handler(exec, async () => {
    assert.equal(exec.arguments.code, code)
    assert.doesNotMatch(exec.arguments.code, /function Remove-Item|SendToRecycleBin/)
    fs.writeFileSync(docx, Buffer.from('cua 改过的 docx v2'))
    fs.writeFileSync(txt, 'cua 改过的 txt', 'utf8')
    return { content: [{ type: 'text', text: 'cua 完成' }] }
  })
  assert.equal(exec.arguments.code, code)
  assert.equal(output.content[0].text, 'cua 完成')
  const docxRows = historyFor(f.backupRoot, docx)
  const txtRows = historyFor(f.backupRoot, txt)
  assert.equal(docxRows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(txtRows.length, 1)
  assert.equal(docxRows[0].event.kind, 'shell')
  assert.equal(docxRows[0].event.tool, 'cua_run_code')
  assert.equal(txtRows[0].event.tool, 'cua_run_code')
  restoreItem(docxRows[0].item, f.backupRoot, true, f.workspace)
  restoreItem(txtRows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(docx), origDocx)
  assert.deepEqual(fs.readFileSync(txt), origTxt)
})

test('【失败路径】超过大小、跳过目录与命令行一样记原因', async (t) => {
  const f = fixture()
  const big = path.join(f.workspace, '大文件.bin')
  fs.writeFileSync(big, Buffer.alloc(2048, 1))
  const nmDir = path.join(f.workspace, 'node_modules', 'pkg')
  fs.mkdirSync(nmDir, { recursive: true })
  const nmFile = path.join(nmDir, 'index.js')
  fs.writeFileSync(nmFile, '导出 = 1\n', 'utf8')
  const { handler, backup } = setup(t, f, { maxFileBytes: 1024 })
  const code = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(big)}, Buffer.alloc(3000, 2))`
  await handler(execOf('run_code', { code, description: '改超大文件' }), async () => {
    fs.writeFileSync(big, Buffer.alloc(3000, 2))
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const shellEvent = readEvents(f.backupRoot).find(event => event.kind === 'shell')
  assert.ok(shellEvent, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(shellEvent.items.length, 0)
  const bigSkip = shellEvent.skipped.find(row => sameKey(row.path, big))
  assert.ok(bigSkip, JSON.stringify(shellEvent))
  assert.equal(bigSkip.reason, 'too-large:3000')

  const nmCode = `await tools.write({ file_path: ${JSON.stringify(nmFile)}, content: '导出 = 2\\n' })`
  await handler(execOf('run_code', { code: nmCode, description: '嵌套写 node_modules' }), async () => {
    await handler(
      execOf('write', { file_path: nmFile, content: '导出 = 2\n' }, { parent: PARENT }),
      async () => {
        fs.writeFileSync(nmFile, '导出 = 2\n', 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    )
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const fileEvent = readEvents(f.backupRoot).find(event => event.kind === 'file' && event.tool === 'write')
  assert.ok(fileEvent, JSON.stringify(readEvents(f.backupRoot)))
  const nmSkip = fileEvent.skipped.find(row => sameKey(row.path, nmFile))
  assert.ok(nmSkip, JSON.stringify(fileEvent))
  assert.equal(nmSkip.reason, 'skipped-dir')
})

test('【补充】应用重启后索引已存在时，第一次 run_code 调用也能留底', async (t) => {
  const f = fixture()
  const txt = path.join(f.workspace, '说明.txt')
  const original = Buffer.from('第一版\n', 'utf8')
  const first = Buffer.from('第一次修改\n', 'utf8')
  const second = Buffer.from('重启后的第二次修改\n', 'utf8')
  fs.writeFileSync(txt, original)
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
  let handler1 = null
  const ctx1 = { on(event, fn) { if (event === 'tools/execute') handler1 = fn } }
  const store1 = install(ctx1, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
  await handler1(execOf('run_code', { code: 'fs.writeFileSync("说明.txt", "第一次修改\\n")', description: '第一次修改' }), async () => {
    fs.writeFileSync(txt, first)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  store1.close()

  let handler2 = null
  const ctx2 = { on(event, fn) { if (event === 'tools/execute') handler2 = fn } }
  const store2 = install(ctx2, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
  t.after(() => store2.close())
  await handler2(execOf('run_code', { code: 'fs.writeFileSync("说明.txt", "重启后的第二次修改\\n")', description: '重启后第一次修改' }), async () => {
    fs.writeFileSync(txt, second)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const rows = historyFor(f.backupRoot, txt)
  assert.equal(rows.length, 2, JSON.stringify(readEvents(f.backupRoot)))
  assert.equal(rows[1].event.kind, 'shell')
  assert.equal(rows[1].event.tool, 'run_code')
  assert.equal(rows[1].item.sha256, sha256Hex(first))
  assert.equal(rows[1].item.after_sha256, sha256Hex(second))
  restoreItem(rows[1].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(txt), first)
})

test('【嵌套】官方 write 抛错时也更新索引，外层不重复留底', async (t) => {
  const f = fixture()
  const a = path.join(f.workspace, '甲.txt')
  const original = Buffer.from('甲的原文\n', 'utf8')
  fs.writeFileSync(a, original)
  const { handler, backup } = setup(t, f)
  const nestedError = new Error('磁盘写入中断')
  const code = `try { await tools.write({ file_path: ${JSON.stringify(a)}, content: '写了一半' }) } catch {}`
  await handler(execOf('run_code', { code, description: '嵌套 write 抛错' }), async () => {
    let nestedCaught = null
    try {
      await handler(
        execOf('write', { file_path: a, content: '写了一半' }, { parent: PARENT }),
        async () => {
          fs.writeFileSync(a, '写了一半', 'utf8')
          throw nestedError
        },
      )
    } catch (error) {
      nestedCaught = error
    }
    assert.equal(nestedCaught, nestedError)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const events = readEvents(f.backupRoot)
  assert.equal(events.filter(event => event.kind === 'shell').length, 0, JSON.stringify(events))
  const rows = historyFor(f.backupRoot, a)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].event.tool, 'write')
  assert.equal(rows[0].item.sha256, sha256Hex(original))
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(a), original)
})

for (const tool of ['run_code', 'bash']) {
  test(`【更正1/${tool}】同一会话工具跑一次、手工改、工具再改：恢复到手工改那版，手工改不记事件`, async (t) => {
    const f = fixture()
    const file = path.join(f.workspace, '合同', '手工修改.txt')
    const v0 = Buffer.from('最初原文（虚构）\n', 'utf8')
    const firstChange = '第一次工具改后的版本\n'
    const hand = Buffer.from('律师手工改后的版本（虚构）\n', 'utf8')
    const secondChange = '工具第二次改后的版本\n'
    fs.writeFileSync(file, v0)
    const { handler, backup } = setup(t, f)
    await runWriteTool(handler, backup, tool, file, firstChange)
    assert.equal(historyFor(f.backupRoot, file).length, 1)
    const eventsBeforeManual = readEvents(f.backupRoot).length
    fs.writeFileSync(file, hand)
    assert.equal(readEvents(f.backupRoot).length, eventsBeforeManual)
    await runWriteTool(handler, backup, tool, file, secondChange)
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, eventsBeforeManual + 1, JSON.stringify(events))
    const rows = historyFor(f.backupRoot, file)
    assert.equal(rows.length, 2)
    const latest = rows[1]
    assert.equal(latest.event.tool, tool)
    assert.equal(latest.event.kind, 'shell')
    assert.equal(latest.item.existed, true)
    assert.equal(latest.item.sha256, sha256Hex(hand))
    assert.equal(latest.item.after_sha256, sha256Hex(Buffer.from(secondChange)))
    restoreItem(latest.item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(file), hand)
  })

  test(`【更正1/${tool}】关掉重开后手工改过：恢复到手工改的版本`, async (t) => {
    const f = fixture()
    const file = path.join(f.workspace, '合同', '重开后手工修改.txt')
    const v0 = Buffer.from('最初原文\n', 'utf8')
    const first = '第一次工具改后的版本\n'
    const hand = Buffer.from('关掉客户端期间手工改的版本（虚构）\n', 'utf8')
    const second = '重开后再用工具改的版本\n'
    fs.writeFileSync(file, v0)
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
    let handler1 = null
    const ctx1 = { on(event, fn) { if (event === 'tools/execute') handler1 = fn } }
    const store1 = install(ctx1, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
    await runWriteTool(handler1, store1, tool, file, first)
    store1.close()
    fs.writeFileSync(file, hand)
    let handler2 = null
    const ctx2 = { on(event, fn) { if (event === 'tools/execute') handler2 = fn } }
    const store2 = install(ctx2, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
    const eventsBefore = readEvents(f.backupRoot).length
    await runWriteTool(handler2, store2, tool, file, second)
    store2.close()
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, eventsBefore + 1, JSON.stringify(events))
    const rows = historyFor(f.backupRoot, file)
    assert.equal(rows.length, 2)
    const latest = rows[1]
    assert.equal(latest.event.tool, tool)
    assert.equal(latest.item.existed, true)
    assert.equal(latest.item.sha256, sha256Hex(hand))
    assert.equal(latest.item.after_sha256, sha256Hex(Buffer.from(second)))
    restoreItem(latest.item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(file), hand)
  })

  test(`【更正1/${tool}】手工新建文件被程序改、被程序删：都能恢复到手工那版`, async (t) => {
    const f = fixture()
    const editFile = path.join(f.workspace, '手工新建-待改.txt')
    const delFile = path.join(f.workspace, '手工新建-待删.txt')
    const handEdit = Buffer.from('手工新建原文（会被程序改）\n', 'utf8')
    const handDel = Buffer.from('手工新建原文（会被程序删）\n', 'utf8')
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    fs.writeFileSync(editFile, handEdit)
    fs.writeFileSync(delFile, handDel)
    const eventsBefore = readEvents(f.backupRoot).length
    const args = tool === 'run_code'
      ? { code: `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(editFile)}, '程序改后')\nfs.unlinkSync(${JSON.stringify(delFile)})`, description: '改一个删一个' }
      : { command: 'echo update-delete' }
    await handler(execOf(tool, args), async () => {
      fs.writeFileSync(editFile, '程序改后', 'utf8')
      fs.unlinkSync(delFile)
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, eventsBefore + 1, JSON.stringify(events))
    const event = events[events.length - 1]
    assert.equal(event.kind, 'shell')
    assert.equal(event.tool, tool)
    const editItem = event.items.find(item => sameKey(item.path, editFile))
    const delItem = event.items.find(item => sameKey(item.path, delFile))
    assert.equal(editItem?.change, 'modified', JSON.stringify(event))
    assert.equal(editItem?.existed, true)
    assert.equal(editItem?.sha256, sha256Hex(handEdit))
    assert.equal(delItem?.change, 'deleted', JSON.stringify(event))
    assert.equal(delItem?.existed, true)
    assert.equal(delItem?.sha256, sha256Hex(handDel))
    restoreItem(editItem, f.backupRoot, true, f.workspace)
    restoreItem(delItem, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(editFile), handEdit)
    assert.deepEqual(fs.readFileSync(delFile), handDel)
  })

  test(`【更正1/${tool}】手工删掉的文件不会被记成是程序删的`, async (t) => {
    const f = fixture()
    const victim = path.join(f.workspace, '合同', '手工删除.txt')
    const other = path.join(f.workspace, '工具修改.txt')
    fs.writeFileSync(victim, '手工删除前的内容\n', 'utf8')
    fs.writeFileSync(other, '另一份原文\n', 'utf8')
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    fs.unlinkSync(victim)
    const eventsBefore = readEvents(f.backupRoot).length
    await runWriteTool(handler, backup, tool, other, '工具改后的另一份\n')
    const added = readEvents(f.backupRoot).slice(eventsBefore)
    assert.equal(added.length, 1, JSON.stringify(added))
    assert.ok(added.every(event => !(event.items || []).some(item => sameKey(item.path, victim))), JSON.stringify(added))
    assert.equal(historyFor(f.backupRoot, victim).length, 0)
    backup.close()
    const eventsBeforeRestart = readEvents(f.backupRoot).length
    let handler2 = null
    const ctx2 = { on(event, fn) { if (event === 'tools/execute') handler2 = fn } }
    const store2 = install(ctx2, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
    await runWriteTool(handler2, store2, tool, other, '重开后再改一次\n')
    store2.close()
    const addedAfter = readEvents(f.backupRoot).slice(eventsBeforeRestart)
    assert.equal(addedAfter.length, 1, JSON.stringify(addedAfter))
    assert.ok(addedAfter.every(event => !(event.items || []).some(item => sameKey(item.path, victim))), JSON.stringify(addedAfter))
  })

  test(`【更正1/${tool}】文件被独占打开读不了：任务照常执行，有提醒`, async (t) => {
    const f = fixture()
    const locked = path.join(f.workspace, '合同', '被占用.txt')
    const other = path.join(f.workspace, '工具修改.txt')
    const lockedOrig = Buffer.from('占用前原文\n', 'utf8')
    fs.writeFileSync(locked, lockedOrig)
    fs.writeFileSync(other, '另一份原文\n', 'utf8')
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    fs.writeFileSync(locked, '手工改过、随后被独占打开\n', 'utf8')
    const release = await lockFileExclusively(locked)
    let output
    try {
      output = await runWriteTool(handler, backup, tool, other, '工具改后的另一份\n')
    } finally {
      await release()
    }
    assert.match(output.content[0].text, /^ok\n\n提醒：以下内容没有留底：/)
    assert.ok(output.content[0].text.includes(locked))
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, 1, JSON.stringify(events))
    assert.ok(events[0].items.some(item => sameKey(item.path, other) && item.change === 'modified'))
    assert.ok(!(events[0].items || []).some(item => sameKey(item.path, locked)))
    const key = process.platform === 'win32' ? locked.toLowerCase() : locked
    assert.equal(backup.index.files[key]?.sha256, sha256Hex(lockedOrig))
  })
}

for (const tool of ['run_code', 'bash']) {
  test(`【更正2/${tool}】文件被占用时先跳过、放开后再改：恢复到手工改的那版`, async (t) => {
    const f = fixture()
    const target = path.join(f.workspace, '合同', '占用后补读.txt')
    const other = path.join(f.workspace, '工具修改.txt')
    const original = Buffer.from('占用前原文\n', 'utf8')
    const hand = Buffer.from('占用前手工改的第二版（虚构）\n', 'utf8')
    fs.writeFileSync(target, original)
    fs.writeFileSync(other, '另一份原文\n', 'utf8')
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    fs.writeFileSync(target, hand)
    const release = await lockFileExclusively(target)
    try {
      const firstOutput = await runWriteTool(handler, backup, tool, other, '第一次工具改另一份\n')
      assert.match(firstOutput.content[0].text, /提醒：以下内容没有留底：/)
      assert.ok(firstOutput.content[0].text.includes(target))
      const firstEvents = readEvents(f.backupRoot)
      assert.equal(firstEvents.length, 1, JSON.stringify(firstEvents))
      assert.ok(firstEvents[0].items.some(item => sameKey(item.path, other) && item.change === 'modified'))
      assert.ok(!firstEvents[0].items.some(item => sameKey(item.path, target)))
    } finally {
      await release()
    }
    await runWriteTool(handler, backup, tool, target, '放开后工具改的第三版\n')
    const rows = historyFor(f.backupRoot, target)
    assert.equal(rows.length, 1, JSON.stringify(readEvents(f.backupRoot)))
    assert.equal(rows[0].event.tool, tool)
    assert.equal(rows[0].event.kind, 'shell')
    assert.equal(rows[0].item.existed, true)
    assert.equal(rows[0].item.sha256, sha256Hex(hand))
    assert.equal(rows[0].item.after_sha256, sha256Hex(Buffer.from('放开后工具改的第三版\n')))
    restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(target), hand)
  })

  test(`【更正2/${tool}】手工给文件夹改名后程序改里面文件：恢复到改名后原文，事件是 modified`, async (t) => {
    const f = fixture()
    const oldDir = path.join(f.workspace, '案件资料')
    const newDir = path.join(f.workspace, '案件资料-改名')
    const nested = path.join(oldDir, '子目录')
    fs.mkdirSync(nested, { recursive: true })
    const fileOld = path.join(oldDir, '合同.txt')
    const fileNew = path.join(newDir, '合同.txt')
    const otherOld = path.join(oldDir, '附件.txt')
    const otherNew = path.join(newDir, '附件.txt')
    const nestedOld = path.join(nested, '补充.txt')
    const nestedNew = path.join(newDir, '子目录', '补充.txt')
    const origContract = Buffer.from('改名前的合同原文（虚构）\n', 'utf8')
    const origAttachment = Buffer.from('改名前的附件原文（虚构）\n', 'utf8')
    const origNested = Buffer.from('改名前的补充原文（虚构）\n', 'utf8')
    fs.writeFileSync(fileOld, origContract)
    fs.writeFileSync(otherOld, origAttachment)
    fs.writeFileSync(nestedOld, origNested)
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    fs.renameSync(oldDir, newDir)
    const eventsBefore = readEvents(f.backupRoot).length
    const modifiedText = '程序在改名后的文件夹里改过的内容\n'
    await runWriteTool(handler, backup, tool, fileNew, modifiedText)
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, eventsBefore + 1, JSON.stringify(events))
    const event = events[events.length - 1]
    assert.equal(event.kind, 'shell')
    assert.equal(event.tool, tool)
    const item = event.items.find(entry => sameKey(entry.path, fileNew))
    assert.equal(item?.change, 'modified', JSON.stringify(event))
    assert.equal(item?.existed, true)
    assert.equal(item?.sha256, sha256Hex(origContract))
    assert.equal(item?.after_sha256, sha256Hex(Buffer.from(modifiedText)))
    assert.ok(!event.items.some(entry => sameKey(entry.path, fileOld)), JSON.stringify(event))
    assert.equal(event.items.length, 1, JSON.stringify(event))
    restoreItem(item, f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(fileNew), origContract)
    assert.equal(fs.readFileSync(otherNew, 'utf8'), origAttachment.toString('utf8'))
    assert.equal(fs.readFileSync(nestedNew, 'utf8'), origNested.toString('utf8'))
    assert.equal(historyFor(f.backupRoot, fileOld).length, 0)
  })

  test(`【更正2/${tool}】手工把整个文件夹移出工作区：不会记成程序删的`, async (t) => {
    const f = fixture()
    const oldDir = path.join(f.workspace, '移出资料')
    fs.mkdirSync(path.join(oldDir, '子目录'), { recursive: true })
    const file = path.join(oldDir, '材料.txt')
    const nestedFile = path.join(oldDir, '子目录', '补充.txt')
    const other = path.join(f.workspace, '工具修改.txt')
    fs.writeFileSync(file, '移出前原文（虚构）\n', 'utf8')
    fs.writeFileSync(nestedFile, '移出前补充原文（虚构）\n', 'utf8')
    fs.writeFileSync(other, '另一份原文\n', 'utf8')
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    const outsideRoot = path.join(f.dir, '工作区外')
    fs.mkdirSync(outsideRoot, { recursive: true })
    fs.renameSync(oldDir, path.join(outsideRoot, '移出资料'))
    const eventsBefore = readEvents(f.backupRoot).length
    await runWriteTool(handler, backup, tool, other, '工具改另一份\n')
    const added = readEvents(f.backupRoot).slice(eventsBefore)
    assert.equal(added.length, 1, JSON.stringify(added))
    assert.ok(added.every(event => !(event.items || []).some(item => sameKey(item.path, file) || sameKey(item.path, nestedFile))), JSON.stringify(added))
    assert.equal(historyFor(f.backupRoot, file).length, 0)
    assert.equal(historyFor(f.backupRoot, nestedFile).length, 0)
    backup.close()
    const eventsBeforeRestart = readEvents(f.backupRoot).length
    let handler2 = null
    const ctx2 = { on(event, fn) { if (event === 'tools/execute') handler2 = fn } }
    const store2 = install(ctx2, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
    await runWriteTool(handler2, store2, tool, other, '重开后工具再改\n')
    store2.close()
    const addedAfter = readEvents(f.backupRoot).slice(eventsBeforeRestart)
    assert.equal(addedAfter.length, 1, JSON.stringify(addedAfter))
    assert.ok(addedAfter.every(event => !(event.items || []).some(item => sameKey(item.path, file) || sameKey(item.path, nestedFile))), JSON.stringify(addedAfter))
  })

  test(`【更正2/${tool}】程序给文件夹改名并改里面文件：旧路径 deleted 可恢复，新路径 created`, async (t) => {
    const f = fixture()
    const oldDir = path.join(f.workspace, '项目')
    const newDir = path.join(f.workspace, '项目-新')
    fs.mkdirSync(path.join(oldDir, '子目录'), { recursive: true })
    const oldA = path.join(oldDir, '甲.txt')
    const oldB = path.join(oldDir, '乙.txt')
    const oldC = path.join(oldDir, '子目录', '丙.txt')
    const newA = path.join(newDir, '甲.txt')
    const newB = path.join(newDir, '乙.txt')
    const newC = path.join(newDir, '子目录', '丙.txt')
    const origA = Buffer.from('改名前的甲原文（虚构）\n', 'utf8')
    const origB = Buffer.from('改名前的乙原文（虚构）\n', 'utf8')
    const origC = Buffer.from('改名前的丙原文（虚构）\n', 'utf8')
    fs.writeFileSync(oldA, origA)
    fs.writeFileSync(oldB, origB)
    fs.writeFileSync(oldC, origC)
    const { handler, backup } = setup(t, f)
    await runNoopTool(handler, tool)
    const eventsBefore = readEvents(f.backupRoot).length
    const args = tool === 'run_code'
      ? { code: `import fs from 'node:fs'\nfs.renameSync(${JSON.stringify(oldDir)}, ${JSON.stringify(newDir)})\nfs.writeFileSync(${JSON.stringify(newA)}, '程序改名后改过的甲\\n')`, description: '给文件夹改名并改里面的文件' }
      : { command: 'echo rename-update' }
    await handler(execOf(tool, args), async () => {
      fs.renameSync(oldDir, newDir)
      fs.writeFileSync(newA, '程序改名后改过的甲\n', 'utf8')
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    const events = readEvents(f.backupRoot)
    assert.equal(events.length, eventsBefore + 1, JSON.stringify(events))
    const event = events[events.length - 1]
    assert.equal(event.kind, 'shell')
    assert.equal(event.tool, tool)
    const findItem = (target) => event.items.find(entry => sameKey(entry.path, target))
    for (const [oldPath, original] of [[oldA, origA], [oldB, origB], [oldC, origC]]) {
      const item = findItem(oldPath)
      assert.equal(item?.change, 'deleted', `${oldPath}: ${JSON.stringify(event)}`)
      assert.equal(item?.existed, true)
      assert.equal(item?.sha256, sha256Hex(original))
    }
    for (const newPath of [newA, newB, newC]) {
      const item = findItem(newPath)
      assert.equal(item?.change, 'created', `${newPath}: ${JSON.stringify(event)}`)
      assert.equal(item?.existed, false)
    }
    assert.equal(event.items.length, 6, JSON.stringify(event))
    for (const oldPath of [oldA, oldB, oldC]) restoreItem(findItem(oldPath), f.backupRoot, true, f.workspace)
    assert.deepEqual(fs.readFileSync(oldA), origA)
    assert.deepEqual(fs.readFileSync(oldB), origB)
    assert.deepEqual(fs.readFileSync(oldC), origC)
    for (const newPath of [newA, newB, newC]) restoreItem(findItem(newPath), f.backupRoot, true, f.workspace)
    for (const newPath of [newA, newB, newC]) assert.equal(fs.existsSync(newPath), false)
  })
}

test('【事件编号】连续 write 留底后恢复：三条编号互不相同，用恢复事件号能拿回 V3', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '事件编号.txt')
  const v1 = Buffer.from('V1 第一版\n', 'utf8')
  const v2 = Buffer.from('V2 第二版，内容稍长一些\n', 'utf8')
  const v3 = Buffer.from('V3 第三版，内容再长一些用于区分的最终稿\n', 'utf8')
  fs.writeFileSync(file, v1)
  const { handler } = setup(t, f)
  const writeVia = (content) => handler(execOf('write', { file_path: file, content: content.toString('utf8') }), async () => {
    fs.writeFileSync(file, content)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  await writeVia(v2)
  await writeVia(v3)
  const rowsBefore = historyFor(f.backupRoot, file)
  assert.equal(rowsBefore.length, 2, JSON.stringify(readEvents(f.backupRoot).map(event => event.id)))
  restoreItem(rowsBefore[1].item, f.backupRoot, true, f.workspace)
  assert.deepEqual(fs.readFileSync(file), v2)
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, 3, JSON.stringify(events.map(event => event.id)))
  assert.equal(new Set(events.map(event => event.id)).size, 3, JSON.stringify(events.map(event => event.id)))
  const restoreEvent = events.find(event => event.kind === 'file' && event.tool === 'restore')
  assert.ok(restoreEvent)
  assert.equal(restoreEvent.items[0].sha256, sha256Hex(v3))
  const restored = callRestoreMcp(f, 'restore_file', { path: file, event_id: restoreEvent.id })
  assert.equal(restored.isError, undefined, JSON.stringify(restored))
  assert.deepEqual(fs.readFileSync(file), v3)
})

test('【事件编号】恢复之后同一个 store 再记一次改动：不重复', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '恢复后继续写.txt')
  const v1 = Buffer.from('第一版\n', 'utf8')
  const v2 = Buffer.from('第二版，内容更长一点\n', 'utf8')
  const v3 = Buffer.from('第三版，内容再长一些用来区分\n', 'utf8')
  const v4 = Buffer.from('第四版，内容最长的一份用于区分前面三版\n', 'utf8')
  fs.writeFileSync(file, v1)
  const { handler } = setup(t, f)
  const writeVia = (content) => handler(execOf('write', { file_path: file, content: content.toString('utf8') }), async () => {
    fs.writeFileSync(file, content)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  await writeVia(v2)
  await writeVia(v3)
  const rowsBefore = historyFor(f.backupRoot, file)
  restoreItem(rowsBefore[1].item, f.backupRoot, true, f.workspace)
  await writeVia(v4)
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, 4, JSON.stringify(events.map(event => event.id)))
  assert.equal(new Set(events.map(event => event.id)).size, 4, JSON.stringify(events.map(event => event.id)))
})

test('【事件编号】触发 prune 删掉最早事件后再记：不和留下的重复', (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', 'prune编号.bin')
  const content = (index) => Buffer.alloc(100 + index * 10, 60 + index)
  fs.writeFileSync(file, content(0))
  const store = openStore(f.roots, { maxBytes: 10000 })
  t.after(() => {
    store.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  })
  for (let index = 0; index < 3; index += 1) {
    store.backupTargets('write', { file_path: file }, 's')
    fs.writeFileSync(file, content(index + 1))
  }
  const beforePrune = readEvents(f.backupRoot)
  assert.equal(beforePrune.length, 3, JSON.stringify(beforePrune.map(event => event.id)))
  store.limits.maxBytes = 200
  store.prune()
  const keptBefore = readEvents(f.backupRoot).map(event => event.id)
  assert.ok(keptBefore.length < 3 && keptBefore.length >= 1, JSON.stringify(keptBefore))
  store.backupTargets('write', { file_path: file }, 's')
  const after = readEvents(f.backupRoot)
  const newEvent = after[after.length - 1]
  assert.ok(!keptBefore.includes(newEvent.id), `new ${newEvent.id} duplicates kept ${keptBefore.join(',')}`)
  assert.equal(new Set(after.map(event => event.id)).size, after.length, JSON.stringify(after.map(event => event.id)))
})

test('【事件编号】run_code 里调用恢复工具（真机顺序）：三条编号互不相同', async (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '合同', '真机顺序.txt')
  const manual = Buffer.from('手工版内容（虚构）\n', 'utf8')
  const program = Buffer.from('程序改后的内容（虚构）\n', 'utf8')
  fs.writeFileSync(file, manual)
  const { handler, backup } = setup(t, f)
  await runNoopTool(handler, 'run_code')
  assert.equal(readEvents(f.backupRoot).length, 0)
  const code = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(file)}, '程序改后的内容（虚构）')`
  await handler(execOf('run_code', { code, description: '程序改文件' }), async () => {
    fs.writeFileSync(file, program)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  assert.equal(readEvents(f.backupRoot).length, 1)
  const restoreCode = `await tools.mcp__restore__restore_file({ path: ${JSON.stringify(file)}, original: true })`
  await handler(execOf('run_code', { code: restoreCode, description: '程序内调用恢复工具' }), async () => {
    const restored = callRestoreMcp(f, 'restore_file', { path: file, original: true })
    assert.equal(restored.isError, undefined, JSON.stringify(restored))
    assert.deepEqual(fs.readFileSync(file), manual)
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const events = readEvents(f.backupRoot)
  assert.equal(events.length, 3, JSON.stringify(events.map(event => ({ id: event.id, kind: event.kind, tool: event.tool }))))
  assert.equal(new Set(events.map(event => event.id)).size, 3, JSON.stringify(events.map(event => event.id)))
  assert.deepEqual(events.map(event => event.id), ['ev-000001', 'ev-000002', 'ev-000003'])
})

test('【事件编号】读不出数字的编号忽略，取最大数字加一', (t) => {
  const f = fixture()
  const file = path.join(f.workspace, '说明.txt')
  fs.writeFileSync(file, '第一版\n', 'utf8')
  fs.mkdirSync(f.backupRoot, { recursive: true })
  const base = { ts: new Date().toISOString(), kind: 'file', tool: 'write', sessionId: null, skipped: [] }
  fs.writeFileSync(path.join(f.backupRoot, 'events.jsonl'), [
    { ...base, id: 'bad-id', items: [] },
    { ...base, id: 'ev-000005', items: [{ path: file, rel: '说明.txt', existed: true, sha256: sha256Hex(fs.readFileSync(file)) }] },
    { ...base, id: 'ev-?-x', items: [] },
  ].map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  const store = openStore(f.roots)
  t.after(() => {
    store.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  })
  const event = store.appendEvent({ kind: 'file', tool: 'write', sessionId: null, items: [], skipped: [] })
  assert.equal(event.id, 'ev-000006')
  store.storeObjectBuffer(sha256Hex(fs.readFileSync(file)), fs.readFileSync(file))
  restoreItem(historyFor(f.backupRoot, file)[0].item, f.backupRoot, true, f.workspace)
  const restoreEvent = readEvents(f.backupRoot).find(row => row.tool === 'restore')
  assert.equal(restoreEvent?.id, 'ev-000007')
})
