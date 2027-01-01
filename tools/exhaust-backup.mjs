// 穷举故障（独立脚本，也给 round7、round8 用；不是 node --test 用例，不会被测试命令自动发现）。
// 用法：node tools/exhaust-backup.mjs <仓库根目录> [1|2]；有问题退出码 1。
// 每个场景先不注入跑一遍，记下每一步，编号是「哪种动作、哪个路径、第几次」。能出的故障有四种：
//   读取失败（对工作区）、写事件失败、列旁存目录失败、某一步之前这个文件的留底原文全被删掉（编号前加「删原文 」）。
// 每种故障在每个编号上单独出一次；再在每个单独故障的那一遍里，让它之后的每一步也出一次故障，两次里至少一次是读取失败。
// 出故障以后才多出来的步骤也在里面，没有抽样。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const A2 = 'A2 律师在两次命令之间又改过，比哪一版都要长出一截\n'
const OTHER = '旁边没人动的文件\n'
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })

const real = {
  readdir: fs.promises.readdir, stat: fs.promises.stat, readFile: fs.promises.readFile,
  statSync: fs.statSync, readFileSync: fs.readFileSync, realpath: fs.realpathSync.native,
  readdirSync: fs.readdirSync,
}
const current = (file) => {
  try { return real.readFileSync.call(fs, file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// act 是外层程序做的事：put 直接写，del 直接删，write 嵌套写文件，bash 嵌套命令。
const SCENARIOS = {
  '嵌套 write': { act: async ({ write }) => write(B) },
  '先直接改再嵌套 write': { act: async ({ put, write }) => { put(B); await write(C) } },
  '嵌套命令里改': { act: async ({ put, bash }) => bash(() => put(B)) },
  '直接改': { act: async ({ put }) => put(B) },
  '目录联接里嵌套 write': { link: true, act: async ({ write }) => write(B) },
  '原来不存在，嵌套 write 新建': { absent: true, act: async ({ write }) => write(B) },
  '原来不存在，嵌套命令新建': { absent: true, act: async ({ put, bash }) => bash(() => put(B)) },
  '原来不存在，直接新建': { absent: true, act: async ({ put }) => put(B) },
  '原来不存在，直接新建再嵌套命令改': { absent: true, act: async ({ put, bash }) => { put(B); await bash(() => put(C)) } },
  '目录联接里原来不存在，嵌套 write 新建': { link: true, absent: true, act: async ({ write }) => write(B) },
  '先直接改再嵌套命令改': { act: async ({ put, bash }) => { put(B); await bash(() => put(C)) } },
  '先直接改再嵌套命令，命令不动它': { act: async ({ put, bash }) => { put(B); await bash(() => {}) } },
  '直接删': { act: async ({ del }) => del() },
  '嵌套命令里删': { act: async ({ del, bash }) => bash(del) },
  '先直接删再嵌套 write 新建': { act: async ({ del, write }) => { del(); await write(B) } },
  '两次嵌套 write': { act: async ({ write }) => { await write(B); await write(C) } },
  '目录联接里两次嵌套 write': { link: true, act: async ({ write }) => { await write(B); await write(C) } },
  // 两个嵌套命令并行：第一个开始以后、动手之前，第二个从头跑完。
  '两个嵌套并行，另一个是命令': { act: async ({ put, bash }) => bash(async () => { await bash(() => put(B)); put(C) }) },
  '两个嵌套并行，另一个是 write': { act: async ({ put, write, bash }) => bash(async () => { await write(B); put(C) }) },
  '两个嵌套并行，只有另一个命令动它': { act: async ({ put, bash }) => bash(async () => { await bash(() => put(B)) }) },
  '两个嵌套并行，只有另一个 write 动它': { act: async ({ write, bash }) => bash(async () => { await write(B) }) },
  '嵌套 write 再嵌套命令改': { act: async ({ put, write, bash }) => { await write(B); await bash(() => put(C)) } },
  // 缓存里是 A，两次命令之间律师改成了 A2：动手前是 A2。
  '律师改过，直接改': { edited: true, act: async ({ put }) => put(B) },
  '律师改过，直接删': { edited: true, act: async ({ del }) => del() },
  '律师改过，嵌套 write': { edited: true, act: async ({ write }) => write(B) },
  '律师改过，嵌套命令里改': { edited: true, act: async ({ put, bash }) => bash(() => put(B)) },
  '律师改过，嵌套命令里删': { edited: true, act: async ({ del, bash }) => bash(del) },
}
export const JOBS = Object.keys(SCENARIOS).flatMap(name => (SCENARIOS[name].edited ? [`${name}/热缓存`] : [`${name}/冷缓存`, `${name}/热缓存`]))
const isRead = id => /^(readdir|stat|readFile|statSync|readFileSync|realpath) /.test(id)
const DROP = '删原文 '

// 「没有留底」标题下面的部分；后面的提醒不算。
function warnedPart(text) {
  const [, rest = ''] = text.split(/以下(?:内容|文件)没有留底：/)
  return rest.split(/。(?=没能确认 |没能确认这次|这次的留底|留底的索引)/)[0]
}
const unsureOf = file => `没能确认 ${file} 动手前的内容有没有留下，撤回前请先看恢复列表里的版本`
// 除了「可以再次撤回」（只有恢复工具说），提醒里不许有承诺能恢复的话。
const PROMISE = /留的是|能恢复|可以恢复|可恢复|已留底|更早的样子|能撤回到/

// 真的恢复工具，走标准输入输出，编号从它的恢复列表里取。每个场景只起一个进程。
function openRestoreTool(plugin, workspaceRoot, backupRoot) {
  const child = spawn(process.execPath, [path.join(plugin, 'bin', 'restore-mcp.mjs')], {
    env: { ...process.env, WORKBENCH_WORKSPACE: workspaceRoot, WORKBENCH_BACKUP_ROOT: backupRoot }, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const waiting = []
  let left = ''
  child.stdout.setEncoding('utf8').on('data', (text) => {
    const lines = (left + text).split('\n')
    left = lines.pop()
    for (const line of lines) waiting.shift()?.resolve(JSON.parse(line).result)
  })
  child.on('close', () => { for (const each of waiting) each.reject(new Error('恢复工具退出了')) })
  return {
    call: (name, args) => new Promise((resolve, reject) => {
      waiting.push({ resolve: result => resolve({ text: result.content[0].text, failed: Boolean(result.isError) }), reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`)
    }),
    close: () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end() }),
  }
}

export async function loadPlugin(plugin) {
  const { install } = await import(pathToFileURL(path.join(plugin, 'index.js')))
  const { readEvents } = await import(pathToFileURL(path.join(plugin, 'lib', 'store.js')))
  return { dir: plugin, install, readEvents }
}

// 一个工作区和看着它的恢复工具；每跑一遍都清空重来，路径不变。
export function openBench(plugin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ex-'))
  const ws = path.join(dir, 'ws')
  const bk = path.join(dir, 'bk')
  const tool = openRestoreTool(plugin.dir, ws, bk)
  const clear = () => { for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 5 }) }
  return { dir, ws, bk, tool, clear, close: async () => { await tool.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } }
}

// 跑一遍，failures 是要出的故障。返回发生过的步骤、没成立的条件、各层的文字和这个文件的记录。
export async function runOnce(plugin, job, failures = [], bench = null) {
  if (!bench) {
    const own = openBench(plugin)
    try { return await runOnce(plugin, job, failures, own) } finally { await own.close() }
  }
  const [name, cache] = job.split('/')
  const { act, link = false, absent = false, edited = false } = SCENARIOS[name]
  const { dir, ws, bk, tool } = bench
  bench.clear()
  const folder = path.join(ws, link ? '联接' : '合同')
  const file = path.join(folder, '甲.txt')
  const other = path.join(ws, '旁边.txt')
  const steps = []
  const counts = new Map()
  let on = false
  const append = fs.appendFileSync // 用例可能已经换过，照它的来
  const touch = (step, target, code = 'EACCES') => {
    counts.set(step, (counts.get(step) || 0) + 1)
    const id = `${step} #${counts.get(step)}`
    steps.push(id)
    if (failures.includes(DROP + id)) {
      for (const place of ['objects', 'objects-aside']) {
        let names = []
        try { names = real.readdirSync.call(fs, path.join(bk, place)) } catch (error) { if (error.code !== 'ENOENT') throw error }
        for (const each of names) if ([A, B, C, A2].some(content => each.startsWith(sha(content)))) fs.rmSync(path.join(bk, place, each))
      }
    }
    if (failures.includes(id)) throw Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
  }
  const read = (kind, target) => {
    if (on && typeof target === 'string' && (target === ws || target.startsWith(ws + path.sep))) touch(`${kind} ${path.relative(ws, target) || '.'}`, target)
  }
  for (const kind of ['readdir', 'stat', 'readFile']) fs.promises[kind] = async (target, ...rest) => { read(kind, target); return real[kind].call(fs.promises, target, ...rest) }
  for (const kind of ['statSync', 'readFileSync']) fs[kind] = (target, ...rest) => { read(kind, target); return real[kind].call(fs, target, ...rest) }
  fs.realpathSync.native = (target, ...rest) => { read('realpath', target); return real.realpath.call(fs.realpathSync, target, ...rest) }
  fs.appendFileSync = (target, ...rest) => { if (on && target === path.join(bk, 'events.jsonl')) touch('写事件', target, 'EBUSY'); return append.call(fs, target, ...rest) }
  fs.readdirSync = (target, ...rest) => { if (on && target === path.join(bk, 'objects-aside')) touch('列旁存', target); return real.readdirSync.call(fs, target, ...rest) }
  try {
    fs.mkdirSync(path.join(ws, '合同'), { recursive: true })
    fs.mkdirSync(path.join(dir, '区外'))
    if (link) fs.symlinkSync(path.join(dir, '区外'), folder, process.platform === 'win32' ? 'junction' : 'dir')
    if (!absent) fs.writeFileSync(file, A)
    fs.writeFileSync(other, OTHER)
    let handler
    plugin.install({ on: (event, fn) => { handler = fn } }, { workspaceRoot: ws, backupRoot: bk })
    const exec = (toolName, args, parent) => ({
      token: Symbol(toolName), name: toolName, arguments: args, agent: { session: { id: 's' } }, ...(parent ? { parent: { token: parent.token } } : {}),
    })
    if (cache === '热缓存') await handler(exec('run_code', { code: '1' }), async () => ok())
    if (edited) fs.writeFileSync(file, A2)
    const before = plugin.readEvents(bk).length
    const outer = exec('run_code', { code: '2' })
    const texts = {}
    const problems = []
    const same = (left, right) => (left === null || right === null ? left === right : left.equals(right))
    // 动手前的内容由这里自己记，不看插件看到的是哪一版。
    const start = new Map([file, other].map(target => [target, current(target)]))
    let startSteps = 0
    let gone = absent
    let nested = 0
    let silent = 0
    const foldersOf = (target) => {
      const out = []
      for (let at = path.dirname(target); at.length >= ws.length; at = path.dirname(at)) out.push(at)
      return out
    }
    const saysNone = (text, target) => warnedPart(text).includes(`${target}（`)
    const says = (text, target) => saysNone(text, target) || text.includes(unsureOf(target)) || foldersOf(target).some(at => text.includes(`没能确认 ${at} 现在的状态`))
    const stored = hash => sha(current(path.join(bk, 'objects', hash)) || '') === hash
    // 这次调用里能恢复的记录：原文真的在；记成原来不在的，动手前确实不在才算。
    const usable = (target, was) => plugin.readEvents(bk).slice(before).flatMap(event => (event.items || [])
      .filter(item => item.path === target && (item.existed === false ? was === null : item.sha256 && stored(item.sha256))))
    const inner = async (toolName, args, fn) => {
      nested += 1
      const label = `第 ${nested} 个嵌套`
      const was = current(file)
      const text = (await handler(exec(toolName, args, outer), async () => { await fn(); return ok() })).content[0].text
      texts[label] = text
      // 嵌套的文字说的是返回那一刻。这时还不能真的恢复，直接核对记录和原文的每个字节。
      const good = usable(file, was)
      if (saysNone(text, file) && good.length > 0) problems.push('3 嵌套说没有留底，其实有能恢复的记录')
      if (!says(text, file) && !same(current(file), was)) {
        silent += 1
        if (!good.some(item => (item.existed === false ? was === null : was && item.sha256 === sha(was)))) problems.push('2 嵌套什么都没说，却恢复不到动手前的内容')
      }
    }
    const put = content => fs.writeFileSync(file, content)
    on = true
    texts.外层 = (await handler(outer, async () => {
      startSteps = steps.length
      await act({
        put,
        del: () => { fs.unlinkSync(file); gone = true },
        write: content => inner('write', { file_path: file, content: '' }, () => put(content)),
        bash: fn => inner('bash', { command: 'x' }, fn),
      })
      return ok()
    })).content[0].text
    on = false

    let excused = 0
    let lost = 0
    let retried = 0
    for (const [who, text] of Object.entries(texts)) {
      if (PROMISE.test(text)) problems.push(`4 ${who === '外层' ? who : '嵌套'}的提醒里有承诺能恢复的话`)
      for (const target of [file, other]) if (saysNone(text, target) && text.includes(unsureOf(target))) problems.push('4 同一个路径既说没有留底、又说没能确认')
    }
    const events = plugin.readEvents(bk).slice(before)
    const ids = new Set(events.map(event => event.id))
    const label = hash => ({ [sha(A)]: 'A', [sha(B)]: 'B', [sha(C)]: 'C', [sha(A2)]: 'A2' }[hash] || '没有原文')
    const rows = events.flatMap(event => (event.items || []).filter(item => item.path === file)).map(item => (item.existed === false ? '新建' : label(item.sha256)))
    const historyOf = async target => [...(await tool.call('history_for_file', { path: target })).text
      .matchAll(/^\d+\. (\S+) .* (当时文件不存在|没有原文|留底版本 sha256=([0-9a-f]{12}))/gm)]
      .map(([, id, state, hash]) => ({ id, absent: state === '当时文件不存在', hash }))
    // 不给编号就是默认恢复。Windows 上刚写完的文件偶尔被别的程序短暂打开，替换不成：当前文件应当没动，再试同一条。
    // 重试要带上原来那条的编号：失败那次已经给当前内容记了一条，不带编号会选到它。
    const restore = async (target, eventId) => {
      const chosen = eventId || (await historyOf(target)).at(-1)?.id
      const until = Date.now() + 10000
      const now = current(target)
      let result = await tool.call('restore_file', { path: target, ...(eventId ? { event_id: eventId } : {}) })
      while (result.failed && process.platform === 'win32' && /EPERM|EBUSY/.test(result.text) && Date.now() < until) {
        retried += 1
        if (!same(current(target), now)) problems.push('5 恢复失败却动了当前文件')
        await new Promise(resolve => setTimeout(resolve, 50))
        result = await tool.call('restore_file', { path: target, event_id: chosen })
      }
      return result
    }
    for (const target of [file, other]) {
      const was = start.get(target)
      const now = current(target)
      const text = texts.外层
      const mine = events.flatMap(event => (event.items || []).filter(item => item.path === target))
      if ((target === other || !gone) && mine.some(item => item.existed === false)) problems.push('1 开始时就在的文件有能移走它的记录')
      const good = usable(target, was)
      if (saysNone(text, target) && good.length > 0) problems.push('3 外层说没有留底，其实有能恢复的记录')
      // 正常的恢复列表，编号从这里取。
      const listed = mine.length === 0 ? [] : (await historyOf(target)).filter(({ id }) => ids.has(id))

      // 外层开始时没读到它、整条调用链又没有一条有原文的：分不清本来就没有还是先被程序删掉，默认恢复要拒绝，单独计数。
      const unread = steps.slice(0, startSteps).some(step => failures.includes(step)
        && [`stat ${path.relative(ws, target)} `, ...foldersOf(target).map(at => `readdir ${path.relative(ws, at) || '.'} `)].some(head => step.startsWith(head)))
      const unclear = was === null && unread && good.length > 0 && !mine.some(item => item.sha256)
      if (unclear) excused += 1
      if (mine.length > 0) {
        const last = mine.at(-1)
        const works = last.existed === false || (last.sha256 && stored(last.sha256))
        if (good.length > 0 && !unclear && last.existed !== false && !last.sha256) problems.push('5 有能恢复的记录，默认恢复却选到没有原文的那条')
        const result = await restore(target)
        if (works) {
          const after = current(target)
          if (result.failed) problems.push(`5 默认恢复不成：${result.text}`)
          else if (last.existed === false ? after !== null : sha(after || '') !== last.sha256) problems.push('5 默认恢复出来的内容不对')
          else if (now) {
            await restore(target)
            if (!same(current(target), now)) problems.push('5 恢复以后不能再撤回')
          }
        } else {
          if (last.sha256) lost += 1
          if (!result.failed || !same(current(target), now)) problems.push('5 没有原文可恢复，却动了当前文件或说恢复了')
        }
      }
      // 什么都没说，就等于告诉律师能撤回：按列表里的编号真的恢复一次，逐字节比较。
      if (!says(text, target) && !same(now, was)) {
        silent += 1
        const row = listed.find(({ absent: none, hash }) => (was === null ? none : hash && sha(was).startsWith(hash)))
        const result = row ? await restore(target, row.id) : { failed: true }
        if (result.failed || !same(current(target), was)) problems.push('2 外层什么都没说，却恢复不到动手前的内容')
      }
    }
    return { steps, problems, texts, rows, file, excused, silent, lost, retried }
  } finally {
    on = false
    Object.assign(fs.promises, { readdir: real.readdir, stat: real.stat, readFile: real.readFile })
    Object.assign(fs, { statSync: real.statSync, readFileSync: real.readFileSync, appendFileSync: append, readdirSync: real.readdirSync })
    fs.realpathSync.native = real.realpath
  }
}

// depth 1 只跑单点，2 再加两两组合。
export async function exhaust(plugin, job, depth) {
  const found = []
  const runs = [0, 0, 0]
  const totals = { excused: 0, silent: 0, lost: 0, retried: 0 }
  const bench = openBench(plugin)
  try {
    const run = async (failures) => {
      const result = await runOnce(plugin, job, failures, bench)
      runs[failures.length] += 1
      for (const key of Object.keys(totals)) totals[key] += result[key]
      if (result.problems.length > 0) found.push({ job, failures, ...result })
      return result
    }
    const { steps } = await run([])
    for (const step of steps) for (const first of [step, DROP + step]) {
      const once = await run([first])
      const at = once.steps.indexOf(step)
      if (at === -1) throw new Error(`${job}：没有注入到 ${first}`)
      if (depth < 2) continue
      const seconds = once.steps.slice(at + 1).flatMap(each => [each, DROP + each])
      if (first !== step) seconds.unshift(step)
      for (const second of seconds) if (isRead(first) || isRead(second)) await run([first, second])
    }
    return { steps: steps.length, runs, found, ...totals }
  } finally {
    await bench.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.argv[2])
  const depth = Number(process.argv[3] || 2)
  if (process.argv[4]) {
    process.stdout.write(JSON.stringify(await exhaust(await loadPlugin(dir), process.argv[4], depth)))
  } else {
    const startedAt = Date.now()
    const queue = [...JOBS]
    const results = new Map()
    const worker = async () => {
      while (queue.length > 0) {
        const job = queue.shift()
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), dir, String(depth), job], { stdio: ['ignore', 'pipe', 'inherit'] })
        let out = ''
        child.stdout.setEncoding('utf8').on('data', (text) => { out += text })
        const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve))
        if (code !== 0) throw new Error(`${job}：退出码 ${code}`)
        results.set(job, JSON.parse(out))
      }
    }
    const workers = Math.max(1, Number(process.env.HEAVY_CPUS) || 2)
    console.log(`${JOBS.length} 个场景，${workers} 个进程；${process.platform} Node ${process.version}`)
    await Promise.all(Array.from({ length: workers }, worker))
    const total = [0, 0, 0]
    const totals = { excused: 0, silent: 0, lost: 0, retried: 0 }
    const kinds = new Map()
    for (const job of JOBS) {
      const { steps, runs, found, ...counted } = results.get(job)
      for (const key of Object.keys(totals)) totals[key] += counted[key]
      runs.forEach((count, i) => { total[i] += count })
      console.log(`${job}：${steps} 步，单点 ${runs[1]}，两两 ${runs[2]}，有问题 ${found.length}${counted.excused > 0 ? `，例外 ${counted.excused}` : ''}`)
      for (const each of found) for (const problem of new Set(each.problems)) {
        const key = `${problem}｜${job.split('/')[0]}`
        if (!kinds.has(key)) kinds.set(key, [])
        kinds.get(key).push(each)
      }
    }
    for (const [kind, list] of [...kinds].sort()) {
      const [least] = list.toSorted((left, right) => left.failures.length - right.failures.length)
      console.log(`\n${kind}：${list.length} 种，其中单点 ${list.filter(each => each.failures.length === 1).length}\n  例：${least.job} 失败在 ${least.failures.join(' + ') || '（没有注入）'}\n  记录：${least.rows.join('、')}\n  ${Object.entries(least.texts).map(([who, text]) => `${who}：${text.replaceAll('\n', ' ')}`).join('\n  ')}`)
    }
    const bad = [...results.values()].reduce((sum, { found }) => sum + found.length, 0)
    console.log(`\n什么都没说的核对了 ${totals.silent} 处：外层的从恢复列表取编号实际恢复、逐字节比较，嵌套的核对返回那一刻的记录和原文。`)
    console.log(`例外 ${totals.excused} 遍：外层开始时没读到、这条调用链又没有任何有原文的记录，默认恢复要拒绝。最后一条的原文被注入的故障删掉、默认恢复拒绝且文件不动 ${totals.lost} 遍。替换时文件被短暂占用、按原来的编号重试 ${totals.retried} 次。`)
    console.log(`组合总数：不注入 ${total[0]}，单点 ${total[1]}，两两 ${total[2]}，合计 ${total[0] + total[1] + total[2]}；有问题 ${bad}；用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒`)
    process.exit(bad === 0 ? 0 : 1)
  }
}
