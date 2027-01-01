// 扫描读 stat 方式基准（独立脚本，不是 node --test 用例，不会被测试命令自动发现）。
// 用法（在项目根目录，用笔记本原生 Node）：
//   node tools/bench-stat-methods.mjs
// 或指定文件数：WORKBENCH_STAT_BENCH_COUNT=20000 node tools/bench-stat-methods.mjs
// 对 20,000 个文件分别用 statSync（约每 20ms 让出）和 fs.promises.stat 并发 16/64/256 各扫 3 次，
// 输出每次墙上耗时、事件循环最大间隔和各自中位数。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { openStore, resolveRoots } from '../lib/store.js'

if (process.env.NODE_TEST_CONTEXT || process.execArgv.some(arg => arg === '--test' || arg.startsWith('--test-'))) {
  console.log('[bench-stat-methods] 检测到 node --test 环境，跳过；请直接运行 node tools/bench-stat-methods.mjs')
  process.exit(0)
}

const COUNT = Number(process.env.WORKBENCH_STAT_BENCH_COUNT) || 20000
const FILE_DIRS = 100
const FILE_BYTES = 120
const METHODS = [
  { name: 'statSync', options: { statMode: 'sync' } },
  { name: 'async-16', options: { statMode: 'async', statConcurrency: 16 } },
  { name: 'async-64', options: { statMode: 'async', statConcurrency: 64 } },
  { name: 'async-256', options: { statMode: 'async', statConcurrency: 256 } },
]

async function createFiles(workspace, count) {
  const dirs = Math.max(1, Math.min(FILE_DIRS, count))
  const perDir = Math.ceil(count / dirs)
  const body = Buffer.alloc(FILE_BYTES, 0x61)
  let created = 0
  for (let dirIndex = 0; dirIndex < dirs; dirIndex += 1) {
    const dir = path.join(workspace, `d${String(dirIndex).padStart(3, '0')}`)
    await fs.promises.mkdir(dir, { recursive: true })
    const inDir = Math.min(perDir, count - created)
    for (let start = 0; start < inDir; start += 200) {
      const batch = []
      const end = Math.min(inDir, start + 200)
      for (let index = start; index < end; index += 1) {
        batch.push(fs.promises.writeFile(path.join(dir, `f${String(index).padStart(5, '0')}.txt`), body))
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

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-stat-bench-${COUNT}-`))
  const workspace = path.join(root, 'workspace')
  const backupRoot = path.join(root, 'backup')
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(backupRoot, { recursive: true })
  try {
    await createFiles(workspace, COUNT)
    console.log(`[stat-bench] ${COUNT} files created root=${root}`)
    const warmStore = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }))
    const warmStated = await warmStore.scanWorkspaceState()
    console.log(`[stat-bench] warm entries=${warmStated.entries.size}`)
    warmStore.close()
    const reference = [...warmStated.entries.entries()].sort(([a], [b]) => a.localeCompare(b))

    const samples = new Map(METHODS.map(method => [method.name, { ms: [], gap: [] }]))
    for (let round = 1; round <= 3; round += 1) {
      for (const method of METHODS) {
        const store = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }), {}, method.options)
        const monitor = withTimerGap()
        const started = performance.now()
        const state = await store.scanWorkspaceState()
        const elapsed = performance.now() - started
        const gap = monitor.stop()
        store.close()
        const entries = [...state.entries.entries()].sort(([a], [b]) => a.localeCompare(b))
        if (JSON.stringify(entries) !== JSON.stringify(reference)) {
          throw new Error(`${method.name} round ${round}: entries differ from warm reference`)
        }
        const ms = Math.round(elapsed * 10) / 10
        const maxGap = Math.round(gap * 10) / 10
        samples.get(method.name).ms.push(ms)
        samples.get(method.name).gap.push(maxGap)
        console.log(`[stat-bench] round=${round} ${method.name} ms=${ms} maxGapMs=${maxGap} entries=${state.entries.size}`)
      }
    }
    const summary = {}
    for (const method of METHODS) {
      const data = samples.get(method.name)
      summary[method.name] = {
        medianMs: Math.round(median(data.ms) * 10) / 10,
        medianMaxGapMs: Math.round(median(data.gap) * 10) / 10,
        maxGapMs: Math.max(...data.gap),
        samplesMs: data.ms,
        samplesGapMs: data.gap,
      }
      console.log(`STAT_BENCH ${JSON.stringify({ method: method.name, ...summary[method.name] })}`)
    }
    console.log(`STAT_BENCH_ALL ${JSON.stringify(summary)}`)
    console.log('STAT_BENCH_DONE')
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

await main()
