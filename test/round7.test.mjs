import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import { historyFor, readEvents, restoreItem } from '../lib/store.js'
import { runOnce } from '../tools/exhaust-backup.mjs'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const plugin = { dir: pluginDir, install, readEvents }
const exhaustPath = fileURLToPath(new URL('../tools/exhaust-backup.mjs', import.meta.url))

const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
const count = (text, part) => text.split(part).length - 1
const unsure = file => `没能确认 ${file} 动手前的内容有没有留下，撤回前请先看恢复列表里的版本`
const 甲 = path.join('合同', '甲.txt')
const 联接甲 = path.join('联接', '甲.txt')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r7-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  const file = path.join(workspace, '合同', '甲.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let handler
  install({ on: (event, fn) => { handler = fn } }, { workspaceRoot: workspace, backupRoot })
  const call = async (name, args, parent, fn) => {
    const exec = { token: Symbol(name), name, arguments: args, agent: { session: { id: parent === '别的会话' ? parent : 's' } } }
    if (parent?.token) exec.parent = { token: parent.token }
    return (await handler(exec, async () => { await fn(exec); return ok() })).content[0].text
  }
  return {
    workspace, backupRoot, file,
    program: fn => call('run_code', { code: '1' }, null, fn),
    write: (parent, content) => call('write', { file_path: file, content: '' }, parent, () => fs.writeFileSync(file, content)),
    rows: () => historyFor(backupRoot, file).map(({ item }) => (item.existed === false ? '新建' : { [sha(A)]: 'A', [sha(B)]: 'B', [sha(C)]: 'C' }[item.sha256] || '没有原文')),
    restoreDefault: () => restoreItem(historyFor(backupRoot, file).at(-1).item, backupRoot, true, workspace),
  }
}

// 外层开始时那次查状态失败一次。
function failFirstStat(t, file) {
  const original = fs.promises.stat
  const control = { left: 1 }
  fs.promises.stat = async (target, ...rest) => {
    if (control.left > 0 && path.resolve(String(target)) === file) {
      control.left -= 1
      throw Object.assign(new Error(`EACCES: 注入的错误, '${target}'`), { code: 'EACCES' })
    }
    return original.call(fs.promises, target, ...rest)
  }
  t.after(() => { fs.promises.stat = original })
  return control
}

// ---------- 一、第 6 轮的反例 ----------

for (const second of ['realpath', 'statSync']) {
  test(`【两次读取失败】外层开始时查不到状态，嵌套 write 写前那次 ${second} 又失败：只有 A 一条记录，外层说没能确认，嵌套自己留到了动手前的 A、不说；能恢复能再撤回`, async () => {
    const { problems, rows, texts, file } = await runOnce(plugin, '嵌套 write/冷缓存', [`stat ${甲} #1`, `${second} ${甲} #1`])
    assert.deepEqual(problems, []) // 默认恢复、再撤回都在里面核对过
    assert.deepEqual(rows, ['A'])
    for (const text of Object.values(texts)) assert.doesNotMatch(text, /没有留底/)
    assert.equal(count(texts.外层, unsure(file)), 1, texts.外层)
    assert.ok(!texts['第 1 个嵌套'].includes(unsure(file)), texts['第 1 个嵌套'])
  })
}

// ---------- 二、一次读取失败就会错的 ----------

for (const [name, job, failure, rows] of [
  ['嵌套 write 自己存底时查不到状态，写后补记了 A', '嵌套 write/冷缓存', `statSync ${甲} #2`, ['A']],
  ['外层先改，嵌套命令动手前读不出内容', '先直接改再嵌套命令改/冷缓存', `readFile ${甲} #2`, ['A']],
  ['外层开始时读不出内容，先改了再嵌套 write', '先直接改再嵌套 write/冷缓存', `readFile ${甲} #1`, ['没有原文', 'B']],
  ['外层直接新建，嵌套命令动手前读不出内容', '原来不存在，直接新建再嵌套命令改/冷缓存', `readFile ${甲} #1`, ['新建']],
]) {
  test(`【一次读取失败】${name}：不说没有留底，默认恢复成功`, async () => {
    const result = await runOnce(plugin, job, [failure])
    assert.ok(result.steps.includes(failure))
    assert.deepEqual(result.problems, [])
    assert.deepEqual(result.rows, rows)
    for (const text of Object.values(result.texts)) assert.ok(!text.includes(`${result.file}（改动前的内容没有留底`) && !text.includes(`没有留底：${result.file}（`), text)
  })
}

test('【一次读取失败】外层先改，嵌套命令没动它：没有能恢复的版本，说没有留底，不说没能确认', async () => {
  const { problems, rows, texts, file } = await runOnce(plugin, '先直接改再嵌套命令，命令不动它/冷缓存', ['readdir . #1'])
  assert.deepEqual(problems, [])
  assert.deepEqual(rows, ['没有原文'])
  assert.match(texts.外层, /以下内容没有留底：/)
  assert.ok(!texts.外层.includes(unsure(file)))
})

test('【一次读取失败】外层先改成 B，嵌套命令动手前读不出 B、改成 C：嵌套动手前的 B 没留下，说没能确认；外层动手前的 A 留下了，不说', async () => {
  const { texts, file, problems } = await runOnce(plugin, '先直接改再嵌套命令改/冷缓存', [`readFile ${甲} #2`])
  assert.deepEqual(problems, [])
  assert.equal(count(texts['第 1 个嵌套'], unsure(file)), 1, texts['第 1 个嵌套'])
  assert.doesNotMatch(texts.外层, /没有留底|有没有留下/)
})

test('【一次读取失败】同一场景里留底事件一直写不成：说写入留底事件失败，外层说没能确认，哪一层都不说能恢复', async (t) => {
  const original = fs.appendFileSync
  fs.appendFileSync = (target, ...rest) => {
    if (String(target).endsWith('events.jsonl')) throw Object.assign(new Error('EBUSY: 注入的错误'), { code: 'EBUSY' })
    return original.call(fs, target, ...rest)
  }
  t.after(() => { fs.appendFileSync = original })
  for (const job of ['先直接改再嵌套命令改/冷缓存', '先直接改再嵌套 write/冷缓存', '两个嵌套并行，只有另一个命令动它/冷缓存']) {
    for (const failure of [`readFile ${甲} #2`, `stat ${甲} #2`, `stat ${甲} #1`, `readFile ${甲} #1`]) {
      const { rows, texts, file } = await runOnce(plugin, job, [failure])
      assert.deepEqual(rows, [])
      assert.match(texts.外层, /没有留底：.*写入留底事件失败/)
      assert.equal(count(texts.外层, unsure(file)), 1, texts.外层)
      for (const text of Object.values(texts)) assert.doesNotMatch(text, /能恢复|留的是/)
    }
  }
})

// ---------- 三、真没留底的仍要说，一个路径只说一次 ----------

for (const kind of ['stat', 'readFile']) {
  test(`【真的没留底】外层开始时 ${kind} 失败，程序直接改、没有嵌套：说没有留底，这个路径只说一次`, async () => {
    const { problems, rows, texts, file } = await runOnce(plugin, '直接改/冷缓存', [`${kind} ${甲} #1`])
    assert.deepEqual(problems, [])
    assert.deepEqual(rows, ['没有原文'])
    assert.equal(count(texts.外层, '没有留底：'), 1)
    assert.equal(count(texts.外层.split('没有留底：')[1].split('。没能确认')[0], `${file}（`), 1, texts.外层)
  })
}

test('【真的没留底】经目录联接，嵌套 write 自己没存成：两层都说没有留底', async () => {
  const { problems, rows, texts, file } = await runOnce(plugin, '目录联接里嵌套 write/冷缓存', [`statSync ${联接甲} #2`])
  assert.deepEqual(problems, [])
  assert.deepEqual(rows, [])
  for (const text of Object.values(texts)) assert.equal(count(text, `没有留底：${file}（EACCES`), 1, text)
})

test('【真的没留底】外层开始时列不了目录，嵌套 write 时文件不在、新建：分不清原来有没有，说没能确认，默认恢复拒绝、文件不动，按编号能撤回', async (t) => {
  const f = fixture(t)
  const original = fs.promises.readdir
  let left = 1
  fs.promises.readdir = async (target, ...rest) => {
    if (left > 0 && path.resolve(String(target)) === f.workspace) {
      left -= 1
      throw Object.assign(new Error(`EACCES: 注入的错误, '${target}'`), { code: 'EACCES' })
    }
    return original.call(fs.promises, target, ...rest)
  }
  t.after(() => { fs.promises.readdir = original })
  const text = await f.program(exec => f.write(exec, B))
  assert.equal(left, 0)
  assert.equal(count(text, unsure(f.file)), 1, text)
  assert.doesNotMatch(text, /没有留底/)
  assert.deepEqual(f.rows(), ['新建', '没有原文'])
  assert.throws(() => f.restoreDefault(), /没有可恢复的原文/)
  assert.equal(fs.readFileSync(f.file, 'utf8'), B)
  restoreItem(historyFor(f.backupRoot, f.file)[0].item, f.backupRoot, true, f.workspace)
  assert.equal(fs.existsSync(f.file), false)
})

// ---------- 四、只认这个调用链自己留的 ----------

test('【来源】别的会话执行期间留过 A，外层自己没确认：不拿来用，仍说没有留底', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const control = failFirstStat(t, f.file)
  const text = await f.program(async () => { await f.write('别的会话', B); fs.writeFileSync(f.file, C) })
  assert.equal(control.left, 0)
  assert.ok(text.includes(`没有留底：${f.file}（`), text)
  assert.ok(!text.includes(unsure(f.file)), text)
  assert.equal(f.rows()[0], 'A')
  assert.equal(readEvents(f.backupRoot)[0].sessionId, '别的会话')
  assert.equal(f.rows().at(-1), '没有原文')
})

test('【来源】历史里有这个文件的旧版本，外层没确认又没有嵌套：不拿来用', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  await f.program(() => fs.writeFileSync(f.file, B))
  fs.writeFileSync(f.file, C)
  const control = failFirstStat(t, f.file)
  const text = await f.program(() => fs.writeFileSync(f.file, 'D 又改了一次，比前面几版都要长\n'))
  assert.equal(control.left, 0)
  assert.ok(text.includes(`没有留底：${f.file}（`), text)
  assert.deepEqual(f.rows(), ['A', '没有原文'])
})

test('【来源】留过的原文执行期间被删掉了：不算留过，说没有留底', async (t) => {
  const f = fixture(t)
  fs.writeFileSync(f.file, A)
  const control = failFirstStat(t, f.file)
  const text = await f.program(async (exec) => {
    await f.write(exec, B)
    fs.rmSync(path.join(f.backupRoot, 'objects', sha(A)))
  })
  assert.equal(control.left, 0)
  assert.ok(text.includes(`没有留底：${f.file}（`), text)
  assert.ok(!text.includes(unsure(f.file)), text)
})

test('【嵌套命令没读到】外层读到了 A、先改成 B，嵌套命令开始时查不到状态又改成 C：A 能恢复，外层不说', async () => {
  const { problems, rows, texts, file } = await runOnce(plugin, '先直接改再嵌套命令改/冷缓存', [`stat ${甲} #2`])
  assert.deepEqual(problems, [])
  assert.ok(rows.includes('A') && rows.at(-1) !== '没有原文', rows.join())
  for (const text of Object.values(texts)) assert.doesNotMatch(text, /没有留底/)
  assert.ok(!texts.外层.includes(unsure(file)), texts.外层)
})

// 第一个嵌套命令开始以后、动手之前，第二个嵌套从头跑完并留了 A。
for (const other of ['命令', ' write']) {
  test(`【并行】第一个嵌套开始时没读到，它也动了文件（另一个是${other.trim()}）：动手前的没确认，说没能确认`, async () => {
    const { problems, rows, texts, file } = await runOnce(plugin, `两个嵌套并行，另一个是${other}/冷缓存`, [`stat ${甲} #1`, `stat ${甲} #2`])
    assert.deepEqual(problems, [])
    assert.deepEqual(rows, ['没有原文', 'A', 'B'])
    assert.equal(count(texts['第 1 个嵌套'], unsure(file)), 1, texts['第 1 个嵌套'])
    for (const text of Object.values(texts)) assert.doesNotMatch(text, /没有留底/)
  })

  test(`【并行】外层和第一个嵌套开始时都没读到，只有另一个（${other.trim()}）动它并留了 A：这条调用链里有能恢复的，第一个和外层都说没能确认，默认恢复得到 A`, async () => {
    const { problems, rows, texts, file } = await runOnce(plugin, `两个嵌套并行，只有另一个${other === '命令' ? '命令' : ' write '}动它/冷缓存`, [`stat ${甲} #1`, `stat ${甲} #2`])
    assert.deepEqual(problems, [])
    assert.deepEqual(rows, ['没有原文', 'A'])
    for (const text of [texts['第 1 个嵌套'], texts.外层]) {
      assert.equal(count(text, unsure(file)), 1, text)
      assert.doesNotMatch(text, /没有留底/)
    }
  })

  test(`【并行】只有第一个嵌套开始时没读到，外层读到了 A（另一个是${other.trim()}）：从缓存里确认就是 A，不多说，默认恢复得到 A`, async () => {
    const { problems, rows, texts } = await runOnce(plugin, `两个嵌套并行，只有另一个${other === '命令' ? '命令' : ' write '}动它/冷缓存`, [`stat ${甲} #2`])
    assert.deepEqual(problems, [])
    assert.ok(rows.length > 0 && rows.every(row => row === 'A'), rows.join())
    for (const text of Object.values(texts)) assert.doesNotMatch(text, /没有留底|有没有留下/)
  })
}

for (const known of [true, false]) {
  test(`【来源】程序先改成 B 再嵌套 write 写 C，外层开始时${known ? '读到了' : '没读到'}：${known ? 'A、B 都能恢复，没有提醒' : 'B 能恢复，默认恢复到 B'}`, async (t) => {
    const f = fixture(t)
    fs.writeFileSync(f.file, A)
    if (!known) failFirstStat(t, f.file)
    const text = await f.program(async (exec) => { fs.writeFileSync(f.file, B); await f.write(exec, C) })
    assert.deepEqual(f.rows(), known ? ['A', 'B'] : ['没有原文', 'B'])
    if (known) assert.equal(text, 'ok')
    else assert.equal(count(text, unsure(f.file)), 1, text)
    f.restoreDefault()
    assert.equal(fs.readFileSync(f.file, 'utf8'), B)
    f.restoreDefault()
    assert.equal(fs.readFileSync(f.file, 'utf8'), C)
  })
}

// ---------- 五、任意一次故障 ----------

// 两次故障的组合很多，单独跑：node tools/exhaust-backup.mjs . 2
test('【穷举】每个场景里任意出一次故障（读取失败、写事件失败、列旁存失败、原文被删），五条都成立', { timeout: 900000 }, async (t) => {
  const child = spawn(process.execPath, [exhaustPath, pluginDir, '1'], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { out += text })
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve))
  t.diagnostic(out.trim().split('\n').at(-1))
  assert.equal(code, 0, `退出码 ${code}\n${out.slice(-6000)}`)
})
