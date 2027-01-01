import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, resolveRoots } from '../lib/store.js'

const restoreMcp = fileURLToPath(new URL('../bin/restore-mcp.mjs', import.meta.url))

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restore-mcp-'))
  const workspace = path.join(root, 'workspace')
  const backupRoot = path.join(root, 'backups')
  fs.mkdirSync(workspace, { recursive: true })
  const store = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }))
  return { root, workspace, backupRoot, store }
}

function callTool(f, name, args) {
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

function captureExisting(f, file, oldText, newText) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, oldText, 'utf8')
  f.store.backupTargets('write', { file_path: file }, 'test-session')
  fs.writeFileSync(file, newText, 'utf8')
}

test('可恢复工作区、桌面和下载目录中的完整路径', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const files = [
    path.join(f.workspace, '案件材料.txt'),
    path.join(f.root, 'Desktop', '桌面文件.txt'),
    path.join(f.root, 'Downloads', '下载文件.txt'),
  ]
  files.forEach((file, index) => captureExisting(f, file, `原文-${index}`, `改后-${index}`))
  for (const [index, file] of files.entries()) {
    const result = callTool(f, 'restore_file', { path: file })
    assert.equal(result.isError, undefined)
    assert.equal(fs.readFileSync(file, 'utf8'), `原文-${index}`)
  }
})

test('拒绝没有留底记录的路径', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = callTool(f, 'restore_file', { path: path.join(f.workspace, '未记录.txt') })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /没有找到这个文件的留底记录/)
})

test('恢复路径经过目录联接时解析到真实路径后照常恢复', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const outside = path.join(f.root, 'outside')
  const link = path.join(f.workspace, 'external')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  const file = path.join(link, '联接内.txt')
  captureExisting(f, file, '留底内容', '新内容')
  const result = callTool(f, 'restore_file', { path: file })
  assert.equal(result.isError, undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), '留底内容')
  assert.equal(fs.readFileSync(path.join(outside, '联接内.txt'), 'utf8'), '留底内容')
})

test('目录联接指向留底目录时仍拒绝恢复', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const link = path.join(f.workspace, 'backup-link')
  fs.symlinkSync(f.backupRoot, link, process.platform === 'win32' ? 'junction' : 'dir')
  const result = callTool(f, 'restore_file', { path: path.join(link, 'objects', 'x') })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /系统目录或客户端程序目录/)
})

test('撤回新建文件后，仍可再次恢复刚刚移走的内容', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const file = path.join(f.workspace, '新建.txt')
  f.store.backupTargets('write', { file_path: file }, 'test-session')
  fs.writeFileSync(file, '新建内容', 'utf8')
  const removed = callTool(f, 'restore_file', { path: file })
  assert.equal(removed.isError, undefined)
  assert.equal(fs.existsSync(file), false)
  const restored = callTool(f, 'restore_file', { path: file })
  assert.equal(restored.isError, undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), '新建内容')
})

test('重名文件要求完整路径', (t) => {
  const f = fixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const first = path.join(f.workspace, '甲', '合同.docx')
  const second = path.join(f.workspace, '乙', '合同.docx')
  captureExisting(f, first, '甲方原文', '甲方修改')
  captureExisting(f, second, '乙方原文', '乙方修改')
  const result = callTool(f, 'restore_file', { path: '合同.docx' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /找到多个同名文件，请写完整路径/)
})
