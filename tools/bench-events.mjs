// 事件文件和程序文字识别的耗时（独立脚本；测试环境里跳过）。
// 用法：node tools/bench-events.mjs
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { codeTargets, openStore, readEvents, resolveRoots } from '../lib/store.js'

if (process.env.NODE_TEST_CONTEXT) process.exit(0)

const EVENTS = 50000
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bench-events-'))
const workspace = path.join(root, 'workspace')
const backupRoot = path.join(root, 'backup')
fs.mkdirSync(workspace)
fs.mkdirSync(backupRoot)

function median(run, rounds = 5) {
  const times = Array.from({ length: rounds }, () => {
    const started = performance.now()
    run()
    return performance.now() - started
  }).sort((a, b) => a - b)
  return `中位 ${times[Math.floor(rounds / 2)].toFixed(1)} ms，最大 ${times.at(-1).toFixed(1)} ms`
}

try {
  const lines = []
  for (let index = 1; index <= EVENTS; index += 1) {
    const file = path.join(workspace, '虚构案件', `合同-${index % 500}.docx`)
    const hash = crypto.createHash('sha256').update(String(index)).digest('hex')
    lines.push(JSON.stringify({
      id: `ev-${String(index).padStart(6, '0')}`, ts: new Date().toISOString(), kind: 'shell', tool: 'run_code', sessionId: 'bench',
      items: [{ path: file, rel: path.relative(workspace, file), existed: true, sha256: hash, change: 'modified', after_sha256: hash }], skipped: [],
    }))
  }
  fs.writeFileSync(path.join(backupRoot, 'events.jsonl'), `${lines.join('\n')}\n`)
  console.log(`事件 ${EVENTS} 条，${(fs.statSync(path.join(backupRoot, 'events.jsonl')).size / 1e6).toFixed(1)} MB`)
  const store = openStore(resolveRoots({ workspaceRoot: workspace, backupRoot }))
  console.log(`追加一次：${median(() => store.appendEvent({ kind: 'file', tool: 'write', sessionId: null, items: [], skipped: [] }))}`)
  console.log(`列一次：${median(() => readEvents(backupRoot))}`)

  const MB = 1024 * 1024
  const fill = unit => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB)
  const programs = {
    普通程序: fill("const p = '/虚构/甲.txt'; fs.writeFileSync(\"D:/虚构/乙.txt\", `新稿`)\n"),
    '一个未闭合反引号，后面 1 MB': `\`/${fill('没有闭合的文字 ')}`,
    大量转义反引号都不闭合: fill('\\`/虚构 '),
    大量带插值的反引号: fill('`/${name} '),
    '字符串里套着大量路径（转义引号），末尾才闭合': `"${fill('\\"/虚构/甲.txt\\",')}"`,
    '大量转义引号共用一个闭合引号，末尾还有「..」': `"${fill('\\"/虚构/甲.txt\\",')}/../x"`,
    '大量转义引号，每个路径里都有转义写的「..」': `"${fill('\\"/虚构/\\x2e\\x2e/甲.txt\\",')}"`,
    '一条很长的路径，上级都在': `"${workspace.replaceAll('\\', '/')}/${fill('没有/../')}甲.txt"`,
    'Windows 写法的双反斜杠路径': fill("const p = 'D:\\\\虚构\\\\甲.txt'\n"),
    '模板里大量转义反引号，末尾才闭合': `\`${fill('\\`/虚构/甲.txt\\`,')}\``,
  }
  for (const [name, code] of Object.entries(programs)) console.log(`${name}：${median(() => codeTargets(code, workspace), 3)}`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
