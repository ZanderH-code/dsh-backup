#!/usr/bin/env node
import path from 'node:path'
import readline from 'node:readline'
import {
  assertRestorablePath, defaultBackupRoot, defaultWorkspace, historyFor, readEvents, restoreItem,
} from '../lib/store.js'

const backupRoot = path.resolve(process.env.WORKBENCH_BACKUP_ROOT || defaultBackupRoot())
const workspace = path.resolve(process.env.WORKBENCH_WORKSPACE || defaultWorkspace())
const SERVER_INFO = { name: 'dsh-restore', version: '0.1.0' }

const TOOLS = [
  {
    name: 'list_recent_changes',
    description: '列出最近被修改或删除过的文件（留底记录）。律师说“把刚才改的文件恢复回去”“撤回刚才的修改”时先调用它，找到要恢复的文件路径。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回多少条，默认 10' } },
    },
  },
  {
    name: 'history_for_file',
    description: '查看某个文件留底记录里的各个历史版本（从早到晚），需要指定恢复到哪一版时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件完整路径，或相对当前文件夹的路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'restore_file',
    description: '恢复文件到指定留底版本。新建文件可以撤回；恢复前当前内容也会自动留底，如需撤回这次恢复，可以再次调用 restore_file。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件完整路径，或相对当前文件夹的路径' },
        event_id: { type: 'string', description: '可选，留底事件号（如 ev-000003）；默认用该书最近一次改动前的事件' },
        original: { type: 'boolean', description: '可选，true 表示恢复最早留底的原始内容' },
      },
      required: ['path'],
    },
  },
]

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function resolveCandidate(raw) {
  const value = String(raw || '').trim()
  if (!value) throw new Error('请提供文件路径。')
  const candidates = []
  if (path.isAbsolute(value)) candidates.push(path.resolve(value))
  else candidates.push(path.resolve(workspace, value))
  for (const abs of candidates) {
    assertRestorablePath(abs, backupRoot)
    if (historyFor(backupRoot, abs).length > 0) return abs
  }
  const norm = value.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  const matches = new Map()
  for (const event of readEvents(backupRoot)) {
    for (const item of event.items || []) {
      const p = String(item.path || '').replace(/\\/g, '/')
      const low = p.toLowerCase()
      if (low === norm || low.endsWith('/' + norm)) {
        assertRestorablePath(item.path, backupRoot)
        matches.set(low, item.path)
      }
    }
  }
  if (matches.size === 1) return [...matches.values()][0]
  if (matches.size > 1) {
    throw new Error(`找到多个同名文件，请写完整路径：${[...matches.values()].join('；')}`)
  }
  const tried = candidates.join('、')
  throw new Error(`没有找到这个文件的留底记录：${raw}（按 ${tried} 查找也没有）。可以先用 list_recent_changes 查看最近改过的文件。`)
}

function listRecentChanges(args = {}) {
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 10))
  const events = readEvents(backupRoot).filter(e => (e.items || []).length > 0 || (e.files || []).length > 0)
  const rows = events.slice(-limit).reverse()
  if (rows.length === 0) return textResult('还没有改动记录。')
  const lines = rows.map(event => {
    const items = [...(event.items || []), ...(event.files || []).map(f => ({ ...f, existed: true }))]
    const paths = items.map(item => {
      const unavailable = item.existed !== false && !item.sha256
      if (item.change === 'deleted') return `${item.path}（原文件已删除，${item.sha256 ? '可恢复' : '没有原文，不能恢复'}）`
      if (item.existed === false) return `${item.path}（新建文件，可撤回）`
      if (unavailable) return `${item.path}（没有原文，不能恢复，也不会删除当前文件）`
      return `${item.path}（可恢复到改动前）`
    })
    return `${event.id}  ${event.ts}  ${event.tool}  ${paths.join('；')}`
  })
  return textResult(`最近改动（从新到旧，共 ${events.length} 条记录）：\n${lines.join('\n')}`)
}

function fileHistory(args = {}) {
  const abs = resolveCandidate(args.path)
  const rows = historyFor(backupRoot, abs)
  if (rows.length === 0) return textResult(`没有找到这个文件的留底记录：${abs}`, true)
  const lines = rows.map(({ event, item }, index) => {
    const unavailable = item.existed !== false && !item.sha256
    const state = item.existed === false
      ? '当时文件不存在（恢复＝移走这个文件）'
      : unavailable
        ? '没有原文，不能恢复'
        : `留底版本 sha256=${String(item.sha256 || '').slice(0, 12)}…`
    return `${index + 1}. ${event.id}  ${event.ts}  ${event.tool}  ${state}`
  })
  return textResult(`文件：${abs}\n留底记录（从早到晚）：\n${lines.join('\n')}`)
}

function restoreFile(args = {}) {
  const abs = resolveCandidate(args.path)
  const rows = historyFor(backupRoot, abs)
  if (rows.length === 0) return textResult(`没有找到这个文件的留底记录：${abs}`, true)
  let chosen
  if (args.event_id) {
    chosen = rows.find(r => r.event.id === String(args.event_id))
    if (!chosen) return textResult(`文件 ${abs} 的留底记录里没有事件 ${args.event_id}。`, true)
  } else if (args.original) {
    chosen = rows.find(r => r.item.existed === true) || rows[rows.length - 1]
  } else {
    chosen = rows[rows.length - 1]
  }
  if (chosen.item.existed !== false && !chosen.item.sha256) {
    return textResult(`事件 ${chosen.event.id} 没有原文，不能恢复（不会删除当前文件）。`, true)
  }
  let result
  try {
    result = restoreItem(chosen.item, backupRoot, true, workspace)
  } catch (error) {
    return textResult(`恢复失败：${error instanceof Error ? error.message : String(error)}`, true)
  }
  let what = '已恢复到改动前的内容'
  if (result.removed) what = result.backedUp ? '已撤回：这个文件在改动前不存在，现已移走' : '这个文件在改动前不存在，现在也不在，没有动任何文件'
  const undo = result.backedUp ? '\n恢复前的当前内容也已自动留底，如需撤回这次恢复，可以再次调用 restore_file。' : ''
  return textResult(`${what}：${abs}\n来源：${chosen.event.id}（${chosen.event.ts}，${chosen.event.tool}）。${undo}`)
}

function callTool(name, args) {
  if (name === 'list_recent_changes') return listRecentChanges(args || {})
  if (name === 'history_for_file') return fileHistory(args || {})
  if (name === 'restore_file') return restoreFile(args || {})
  return textResult(`未知工具：${name}`, true)
}

function handle(message) {
  if (!message || typeof message !== 'object') return null
  const { id, method, params } = message
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    }
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'tools/call') {
    try {
      return { jsonrpc: '2.0', id, result: callTool(params?.name, params?.arguments) }
    } catch (error) {
      return { jsonrpc: '2.0', id, result: textResult(`恢复工具出错：${error instanceof Error ? error.message : String(error)}`, true) }
    }
  }
  if (id === undefined || id === null) return null
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } }
}

function send(message) {
  if (message) process.stdout.write(`${JSON.stringify(message)}\n`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  let message
  try { message = JSON.parse(line) } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } }) }
  try { send(handle(message)) } catch (error) {
    if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
  }
})
rl.on('close', () => process.exit(0))
