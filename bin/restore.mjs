#!/usr/bin/env node
import path from 'node:path'
import {
  defaultBackupRoot, defaultWorkspace, historyFor, readEvents,
  restoreItem, restoreSnapshot, summarize,
} from '../lib/store.js'

function usage() {
  console.log(`用法：
  node restore.mjs list
  node restore.mjs history <文件>
  node restore.mjs restore-file <文件> [--event ev-000003] [--original]
  node restore.mjs restore-snapshot <事件号>`)
}

const [command, ...args] = process.argv.slice(2)
const backupRoot = defaultBackupRoot()
const workspace = defaultWorkspace()

if (command === 'list') {
  for (const row of summarize(readEvents(backupRoot)).slice(-30)) {
    console.log(`${row.id}  ${row.ts}  ${row.kind}/${row.tool}  ${row.paths.join(', ')}`)
  }
} else if (command === 'history' && args[0]) {
  const rows = historyFor(backupRoot, path.resolve(args[0]))
  for (const { event, item } of rows) {
    console.log(`${event.id}  ${event.ts}  ${event.tool}  existed=${item.existed}  ${item.sha256 || ''}`)
  }
} else if (command === 'restore-file' && args[0]) {
  const rows = historyFor(backupRoot, path.resolve(args[0]))
  if (rows.length === 0) {
    console.error('这个文件没有备份记录')
    process.exit(1)
  }
  let chosen
  if (args.includes('--original')) chosen = rows.find(r => r.item.existed)
  else if (args.includes('--event')) {
    const id = args[args.indexOf('--event') + 1]
    chosen = rows.find(r => r.event.id === id)
  } else chosen = rows[rows.length - 1]
  if (!chosen) {
    console.error('找不到指定事件的备份')
    process.exit(1)
  }
  try {
    restoreItem(chosen.item, backupRoot, true, workspace)
  } catch (error) {
    console.error(`恢复失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  console.log(`已从 ${chosen.event.id} 恢复到 ${chosen.item.path}`)
} else if (command === 'restore-snapshot' && args[0]) {
  const event = readEvents(backupRoot).find(e => e.id === args[0])
  restoreSnapshot(event, backupRoot, workspace)
  console.log(`已恢复到快照 ${args[0]}`)
} else {
  usage()
  process.exit(2)
}
