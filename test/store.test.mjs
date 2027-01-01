import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, install, RECYCLE_PROLOGUE, withRecycleBin } from '../index.js'
import {
  commandTargets, historyFor, openStore, readEvents, resolveRoots,
  restoreItem, restoreSnapshot, snapshotWorkspace,
} from '../lib/store.js'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  fs.mkdirSync(path.join(workspace, '合同'), { recursive: true })
  fs.writeFileSync(path.join(workspace, '合同', '代理合同.txt'), '虚构甲方：星河贸易有限公司\n代理费：人民币 10,000 元\n', 'utf8')
  fs.writeFileSync(path.join(workspace, '说明.txt'), '第一版\n', 'utf8')
  return { dir, workspace, backupRoot, roots: resolveRoots({ workspaceRoot: workspace, backupRoot }) }
}

test('写文件前只留目标文件，恢复原文件', () => {
  const f = fixture()
  const store = openStore(f.roots)
  const file = path.join(f.workspace, '合同', '代理合同.txt')
  const original = fs.readFileSync(file, 'utf8')
  store.backupTargets('write', { file_path: file, content: '改过的内容' }, 'session-1')
  fs.writeFileSync(file, '改过的内容', 'utf8')
  const rows = historyFor(f.backupRoot, file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].item.existed, true)
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('新建文件被删除后可按记录移走', () => {
  const f = fixture()
  const store = openStore(f.roots)
  const file = path.join(f.workspace, '新文书.txt')
  store.backupTargets('write', { file_path: file, content: '新文件' }, 's')
  fs.writeFileSync(file, '新文件', 'utf8')
  const [row] = historyFor(f.backupRoot, file)
  assert.equal(row.item.existed, false)
  restoreItem(row.item, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(file), false)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('apply_patch 更新与删除都留底', () => {
  const f = fixture()
  const store = openStore(f.roots)
  const patch = '*** Begin Patch\n*** Update File: 说明.txt\n@@\n-第一版\n+第二版\n*** End Patch\n'
  store.backupTargets('apply_patch', { input: patch }, 's')
  assert.equal(historyFor(f.backupRoot, path.join(f.workspace, '说明.txt')).length, 1)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('命令行执行后按索引找出增删改，可逐个恢复', async (t) => {
  const f = fixture()
  const store = openStore(f.roots)
  t.after(() => { store.close(); fs.rmSync(f.dir, { recursive: true, force: true }) })
  const state = await store.beginShell('pwsh', '', 's')
  const a = path.join(f.workspace, '合同', '代理合同.txt')
  const b = path.join(f.workspace, '说明.txt')
  const beforeA = fs.readFileSync(a, 'utf8')
  const beforeB = fs.readFileSync(b, 'utf8')
  fs.writeFileSync(a, '命令行覆盖后的内容', 'utf8')
  fs.unlinkSync(b) // Node 24.6 在 Windows 上对中文文件名 rmSync 不生效
  const newFile = path.join(f.workspace, '命令行新建.txt')
  fs.writeFileSync(newFile, '新增', 'utf8')
  const after = await store.afterShell(state)
  assert.equal(after.event.items.length, 3)
  const changed = after.event.items.find(i => i.path === a)
  assert.equal(changed.change, 'modified')
  assert.equal(changed.existed, true)
  const deleted = after.event.items.find(i => i.path === b)
  assert.equal(deleted.change, 'deleted')
  const created = after.event.items.find(i => i.path.endsWith('命令行新建.txt'))
  assert.equal(created.change, 'created')
  assert.equal(created.existed, false)
  restoreItem(changed, f.backupRoot, true, f.workspace)
  restoreItem(deleted, f.backupRoot, true, f.workspace)
  restoreItem(created, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(a, 'utf8'), beforeA)
  assert.equal(fs.readFileSync(b, 'utf8'), beforeB)
  assert.equal(fs.existsSync(path.join(f.workspace, '命令行新建.txt')), false)
})

test('超大文件跳过但记录路径和原因', () => {
  const f = fixture()
  const big = path.join(f.workspace, '大文件.bin')
  fs.writeFileSync(big, Buffer.alloc(2048))
  const store = openStore(f.roots, { maxFileBytes: 1024 })
  const result = store.backupTargets('write', { file_path: big }, 's')
  assert.equal(result.event.items.length, 0)
  assert.equal(result.event.skipped[0].reason, 'too-large:2048')
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('对象总量超上限时从最旧事件开始清理', () => {
  const f = fixture()
  const file = path.join(f.workspace, '说明.txt')
  const store = openStore(f.roots, { maxBytes: 120 })
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(file, `版本 ${i} ${'x'.repeat(40 + i)}`, 'utf8')
    store.backupTargets('write', { file_path: file }, 's')
  }
  const events = readEvents(f.backupRoot)
  assert.ok(events.length < 6)
  assert.ok(events.length >= 1)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('命令行里的绝对路径能被识别为留底目标', () => {
  const f = fixture()
  const file = path.join(f.workspace, '说明.txt')
  const targets = commandTargets(`Remove-Item -LiteralPath "${file}"`, f.workspace)
  assert.deepEqual(targets, [file])
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('快照接口仍可整库恢复', () => {
  const f = fixture()
  const snap = snapshotWorkspace('pwsh', 's', f.roots)
  const a = path.join(f.workspace, '合同', '代理合同.txt')
  const beforeA = fs.readFileSync(a, 'utf8')
  fs.writeFileSync(a, '覆盖', 'utf8')
  restoreSnapshot(snap, f.backupRoot, f.workspace)
  assert.equal(fs.readFileSync(a, 'utf8'), beforeA)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('apply 返回 undefined，工具执行钩子照常注册', () => {
  const f = fixture()
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  assert.equal(apply(ctx, { workspaceRoot: f.workspace, backupRoot: f.backupRoot }), undefined)
  assert.equal(typeof handler, 'function')
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('插件不改回滚：留底失败仍执行，并把没留底的文件告诉律师', async () => {
  const f = fixture()
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const backup = install(ctx, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
  assert.ok(handler)
  const target = path.join(f.workspace, '说明.txt')
  let ran = false
  const output = await handler(
    { name: 'write', arguments: { file_path: target, content: '模型改写' }, agent: { session: { id: 's' } } },
    async () => { ran = true; return { content: [{ type: 'text', text: 'ok' }] } },
  )
  assert.equal(ran, true)
  assert.equal(output.isError, undefined)

  const blocker = path.join(f.dir, 'not-a-dir')
  fs.writeFileSync(blocker, 'x')
  const ctx2 = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const backup2 = install(ctx2, { workspaceRoot: f.workspace, backupRoot: blocker })
  let ran2 = false
  const warned = await handler(
    { name: 'edit', arguments: { file_path: target } },
    async () => { ran2 = true; return { content: [{ type: 'text', text: 'ok' }] } },
  )
  assert.equal(ran2, true)
  assert.match(warned.content[0].text, /没有留底/)
  backup.close()
  backup2.close()
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('留底提醒克隆并同步更新只读 MCP 结果的两种内容字段', async () => {
  const f = fixture()
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const blocker = path.join(f.dir, 'not-a-dir')
  fs.writeFileSync(blocker, 'x')
  const backup = install(ctx, { workspaceRoot: f.workspace, backupRoot: blocker })
  const originalContent = Object.freeze([{ type: 'text', text: '原始结果' }])
  const originalValueContent = Object.freeze([{ type: 'text', text: '结构化结果' }])
  const original = Object.freeze({
    content: originalContent,
    value: Object.freeze({ content: originalValueContent }),
  })
  const result = await handler(
    { name: 'write', arguments: { file_path: path.join(f.workspace, '说明.txt') } },
    async () => original,
  )
  assert.notEqual(result, original)
  assert.notEqual(result.content, originalContent)
  assert.notEqual(result.value.content, originalValueContent)
  assert.match(result.content[0].text, /没有留底/)
  assert.match(result.value.content[0].text, /没有留底/)
  assert.equal(originalContent[0].text, '原始结果')
  assert.equal(originalValueContent[0].text, '结构化结果')
  backup.close()
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('删除命令改写成回收站函数后再执行', async () => {
  const f = fixture()
  let handler = null
  const ctx = { on(event, fn) { if (event === 'tools/execute') handler = fn } }
  const backup = install(ctx, { workspaceRoot: f.workspace, backupRoot: f.backupRoot })
  const exec = { name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath "说明.txt"' }, agent: { session: { id: 's' } } }
  await handler(exec, async () => ({ content: [{ type: 'text', text: 'done' }] }))
  assert.match(exec.arguments.command, /SendToRecycleBin/)
  assert.match(exec.arguments.command, /Remove-Item -LiteralPath/)
  backup.close()
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('Word MCP 保存前留底输出文件，恢复旧版本并撤回新建文件', () => {
  const f = fixture()
  const store = openStore(f.roots)
  const src = path.join(f.workspace, '合同', '代理合同.docx')
  const out = path.join(f.workspace, '合同', '代理合同-修订.docx')
  fs.writeFileSync(src, '原文件', 'utf8')
  fs.writeFileSync(out, '修订前', 'utf8')
  store.backupTargets('mcp__docx__save', {
    file_path: src, save_to_local_path: out, tracked_save_to_local_path: path.join(f.workspace, '合同', '代理合同-修订清稿.docx'),
  }, 's')
  fs.writeFileSync(out, '修订后', 'utf8')
  const rows = historyFor(f.backupRoot, out)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].item.existed, true)
  restoreItem(rows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.readFileSync(out, 'utf8'), '修订前')
  const created = path.join(f.workspace, '合同', '代理合同-修订清稿.docx')
  fs.writeFileSync(created, '清稿', 'utf8')
  const createdRows = historyFor(f.backupRoot, created)
  assert.equal(createdRows[0].item.existed, false)
  restoreItem(createdRows[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(created), false)
  fs.rmSync(f.dir, { recursive: true, force: true })
})

test('命令行留底跳过 node_modules 等目录，不碰留底目录本身', async (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(f.workspace, 'node_modules', 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(f.workspace, 'node_modules', 'pkg', 'index.js'), '一', 'utf8')
  const store = openStore(f.roots)
  t.after(() => store.close())
  const state = await store.beginShell('pwsh', '', 's')
  fs.writeFileSync(path.join(f.workspace, 'node_modules', 'pkg', 'index.js'), '二', 'utf8')
  const after = await store.afterShell(state)
  assert.equal(after.event, null)

  const innerBackup = path.join(f.workspace, 'backups')
  fs.mkdirSync(innerBackup, { recursive: true })
  const innerFile = path.join(innerBackup, 'x.txt')
  fs.writeFileSync(innerFile, '留底目录里的文件', 'utf8')
  const inner = openStore(resolveRoots({ workspaceRoot: f.workspace, backupRoot: innerBackup }))
  const result = inner.backupTargets('write', { file_path: innerFile }, 's')
  assert.equal(result.event.items.length, 0)
  assert.equal(result.event.skipped.some(row => row.reason === 'program-or-system-dir'), true)
})

test('回收站替换只注入 PowerShell，覆盖 command/cmd/script，声明真实参数', () => {
  for (const field of ['command', 'cmd', 'script']) {
    const warnings = []
    const args = withRecycleBin('pwsh', { [field]: 'Remove-Item .\\dir\\* -Exclude *.docx' }, warnings)
    assert.ok(args[field].startsWith(RECYCLE_PROLOGUE))
    assert.equal(field === 'command' ? args.cmd : args.command, undefined)
    assert.equal(warnings.length, 0)
  }
  for (const name of ['Path', 'LiteralPath', 'Filter', 'Include', 'Exclude', 'Recurse', 'Force', 'WhatIf', 'Confirm']) {
    assert.match(RECYCLE_PROLOGUE, new RegExp(`\\$${name}\\b|SupportsShouldProcess`))
  }
  assert.match(RECYCLE_PROLOGUE, /Set-Alias -Name del -Value Remove-Item/)
  assert.match(RECYCLE_PROLOGUE, /Set-Alias -Name rm -Value Remove-Item/)
  assert.match(RECYCLE_PROLOGUE, /SendToRecycleBin/)
  const bashArgs = { command: 'rm -rf /tmp/x' }
  const bashWarnings = []
  assert.equal(withRecycleBin('bash', bashArgs, bashWarnings), bashArgs)
  assert.equal(bashWarnings.length, 1)
  const cmdArgs = { command: 'rd /s /q dir' }
  const cmdWarnings = []
  withRecycleBin('cmd', cmdArgs, cmdWarnings)
  assert.ok(cmdWarnings.length >= 1)
})
