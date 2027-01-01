// 扫描速度基准（独立脚本，不是 node --test 用例，不会被测试命令自动发现）。
// 用法（在项目根目录，用笔记本原生 Node）：
//   node tools/bench-scan.mjs
// 或指定文件数：WORKBENCH_BENCH_COUNTS=2000,20000,100000 node tools/bench-scan.mjs
// 对每个文件数建临时工作区，预热缓存后测量无变化和改一个文件时 beginShell / afterShell 的毫秒数；
// 默认读法不是 statSync 时，还会在同一时刻用 statSync 再量一遍作同机对照（syncBaseline）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { openStore, resolveRoots } from '../lib/store.js'

if (process.env.NODE_TEST_CONTEXT || process.execArgv.some(arg => arg === '--test' || arg.startsWith('--test-'))) {
  console.log('[bench-scan] 检测到 node --test 环境，跳过；请直接运行 node tools/bench-scan.mjs')
  process.exit(0)
}

const COUNTS = process.env.WORKBENCH_BENCH_COUNTS
  ? process.env.WORKBENCH_BENCH_COUNTS.split(',').map(item => Number(item.trim())).filter(Number.isInteger)
  : [2000, 20000, 100000]
const FILE_DIRS = 100
const FILE_BYTES = 120

async function createFiles(workspace, count) {
  const dirs = Math.max(1, Math.min(FILE_DIRS, count))
  const perDir = Math.ceil(count / dirs)
  let created = 0
  const body = Buffer.alloc(FILE_BYTES, 0x61)
  for (let dirIndex = 0; dirIndex < dirs; dirIndex += 1) {
    const dir = path.join(workspace, `d${String(dirIndex).padStart(3, '0')}`)
    await fs.promises.mkdir(dir, { recursive: true })
    const inDir = Math.min(perDir, count - created)
    for (let start = 0; start < inDir; start += 200) {
      const batch = []
      const end = Math.min(inDir, start + 200)
      for (let index = start; index < end; index += 1) {
        const file = path.join(dir, `f${String(index).padStart(5, '0')}.txt`)
        batch.push(fs.promises.writeFile(file, body))
      }
      await Promise.all(batch)
      created += batch.length
    }
  }
}

function withTimerGap() {
  let last = performance.now()
  let maxGap = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const gap = now - last
    if (gap > maxGap) maxGap = gap
    last = now
  }, 5)
  return {
    stop() {
      clearInterval(timer)
      return maxGap
    },
  }
}

async function timed(fn) {
  const monitor = withTimerGap()
  const started = performance.now()
  const result = await fn()
  const elapsedMs = performance.now() - started
  const maxGapMs = monitor.stop()
  return { elapsedMs: Math.round(elapsedMs * 10) / 10, maxGapMs: Math.round(maxGapMs * 10) / 10, result }
}

async function runCount(count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ptc-bench-${count}-`))
  const workspace = path.join(root, 'workspace')
  const backupRoot = path.join(root, 'backup')
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(backupRoot, { recursive: true })
  try {
    const createdStarted = performance.now()
    await createFiles(workspace, count)
    const createMs = Math.round(performance.now() - createdStarted)
    console.log(`[bench] ${count} files created in ${createMs}ms root=${root}`)
    const store = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }))
    try {
      const warmStarted = performance.now()
      const warmState = await store.beginShell('run_code', '', 'bench', () => [], { warnings: [] })
      const warmAfter = await store.afterShell(warmState)
      const warmMs = Math.round(performance.now() - warmStarted)
      console.log(`[bench] ${count} warm=${warmMs}ms warnings=${warmAfter.warnings.length}`)

      const noChangeBefore = await timed(() => store.beginShell('run_code', '', 'bench', () => [], { warnings: [] }))
      const noChangeAfter = await timed(() => store.afterShell(noChangeBefore.result))
      console.log(`[bench] ${count} no-change before=${noChangeBefore.elapsedMs}ms after=${noChangeAfter.elapsedMs}ms total=${Math.round((noChangeBefore.elapsedMs + noChangeAfter.elapsedMs) * 10) / 10}ms maxGapBefore=${noChangeBefore.maxGapMs}ms maxGapAfter=${noChangeAfter.maxGapMs}ms events=${noChangeAfter.result.event ? 1 : 0}`)

      const targetKey = Object.keys(store.index.files).find(key => store.index.files[key]?.sha256)
      if (!targetKey) throw new Error('no cached file with sha256 found')
      const target = store.index.files[targetKey].path
      fs.writeFileSync(target, Buffer.alloc(FILE_BYTES + 7, 0x62))
      const changedBefore = await timed(() => store.beginShell('run_code', '', 'bench', () => [], { warnings: [] }))
      fs.writeFileSync(target, Buffer.alloc(FILE_BYTES + 19, 0x63))
      const changedAfter = await timed(() => store.afterShell(changedBefore.result))
      const changedEvent = changedAfter.result.event
      const changedItem = changedEvent?.items?.find(item => item.path === target)
      console.log(`[bench] ${count} changed-one before=${changedBefore.elapsedMs}ms after=${changedAfter.elapsedMs}ms total=${Math.round((changedBefore.elapsedMs + changedAfter.elapsedMs) * 10) / 10}ms maxGapBefore=${changedBefore.maxGapMs}ms maxGapAfter=${changedAfter.maxGapMs}ms events=${changedEvent ? 1 : 0} changedExisted=${changedItem?.existed} lengthOk=${changedItem?.sha256?.length === 64}`)
      let syncBaseline = null
      if (store.statMode !== 'sync') {
        const syncStore = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }), {}, { statMode: 'sync' })
        try {
          const syncNoBefore = await timed(() => syncStore.beginShell('run_code', '', 'bench', () => [], { warnings: [] }))
          const syncNoAfter = await timed(() => syncStore.afterShell(syncNoBefore.result))
          const syncTargetKey = Object.keys(syncStore.index.files).find(key => syncStore.index.files[key]?.sha256)
          const syncTarget = syncStore.index.files[syncTargetKey].path
          fs.writeFileSync(syncTarget, Buffer.alloc(FILE_BYTES + 31, 0x64))
          const syncChBefore = await timed(() => syncStore.beginShell('run_code', '', 'bench', () => [], { warnings: [] }))
          fs.writeFileSync(syncTarget, Buffer.alloc(FILE_BYTES + 47, 0x65))
          const syncChAfter = await timed(() => syncStore.afterShell(syncChBefore.result))
          syncBaseline = {
            noChange: {
              beforeMs: syncNoBefore.elapsedMs,
              afterMs: syncNoAfter.elapsedMs,
              totalMs: Math.round((syncNoBefore.elapsedMs + syncNoAfter.elapsedMs) * 10) / 10,
              maxGapBeforeMs: syncNoBefore.maxGapMs,
              maxGapAfterMs: syncNoAfter.maxGapMs,
            },
            changedOne: {
              beforeMs: syncChBefore.elapsedMs,
              afterMs: syncChAfter.elapsedMs,
              totalMs: Math.round((syncChBefore.elapsedMs + syncChAfter.elapsedMs) * 10) / 10,
              maxGapBeforeMs: syncChBefore.maxGapMs,
              maxGapAfterMs: syncChAfter.maxGapMs,
            },
          }
          console.log(`[bench] ${count} same-time-statSync no-change=${syncBaseline.noChange.totalMs}ms changed-one=${syncBaseline.changedOne.totalMs}ms`)
        } finally {
          syncStore.close()
        }
      } else {
        syncBaseline = { sameAsChosen: true }
      }
      const summary = {
        files: count,
        statMode: store.statMode,
        createMs,
        warmMs,
        noChange: {
          beforeMs: noChangeBefore.elapsedMs,
          afterMs: noChangeAfter.elapsedMs,
          totalMs: Math.round((noChangeBefore.elapsedMs + noChangeAfter.elapsedMs) * 10) / 10,
          maxGapBeforeMs: noChangeBefore.maxGapMs,
          maxGapAfterMs: noChangeAfter.maxGapMs,
          events: noChangeAfter.result.event ? 1 : 0,
        },
        changedOne: {
          beforeMs: changedBefore.elapsedMs,
          afterMs: changedAfter.elapsedMs,
          totalMs: Math.round((changedBefore.elapsedMs + changedAfter.elapsedMs) * 10) / 10,
          maxGapBeforeMs: changedBefore.maxGapMs,
          maxGapAfterMs: changedAfter.maxGapMs,
          events: changedEvent ? 1 : 0,
          changedExisted: changedItem?.existed,
          originalShaStored: changedItem?.sha256?.length === 64,
        },
        syncBaseline,
        warnings: [...new Set([...noChangeBefore.result.warnings, ...noChangeAfter.result.warnings, ...changedBefore.result.warnings, ...changedAfter.result.warnings])],
      }
      console.log(`BENCH ${JSON.stringify(summary)}`)
    } finally {
      store.close()
    }
  } finally {
    const deleteStarted = performance.now()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    const deleteMs = Math.round(performance.now() - deleteStarted)
    console.log(`[bench] ${count} cleaned in ${deleteMs}ms`)
  }
}

for (const count of COUNTS) {
  await runCount(count)
}
console.log('BENCH_DONE')
