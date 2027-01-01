import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../index.js'
import { historyFor, readEvents, restoreItem } from '../lib/store.js'
import { runOnce } from '../tools/exhaust-backup.mjs'

const plugin = { dir: fileURLToPath(new URL('..', import.meta.url)), install, readEvents }
const A = 'A 律师原来的内容\n'
const B = 'B 程序写成的版本，长一点\n'
const C = 'C 后来又写成的版本，再长一点点\n'
const ok = () => ({ content: [{ type: 'text', text: 'ok' }] })
const sha = content => crypto.createHash('sha256').update(content).digest('hex')
const count = (text, part) => text.split(part).length - 1
const unsure = file => `没能确认 ${file} 动手前的内容有没有留下，撤回前请先看恢复列表里的版本`
const PROMISE = /留的是|能恢复|已留底|更早的样子/
const 甲 = path.join('合同', '甲.txt')

function patch(t, object, name, make) {
  const original = object[name]
  object[name] = make(original)
  t.after(() => { object[name] = original })
}
const fail = (code, target) => Object.assign(new Error(`${code}: 注入的错误, '${target}'`), { code })
const samePath = (left, right) => typeof left === 'string' && path.resolve(left) === path.resolve(right)

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r8-'))
  const workspace = path.join(dir, 'workspace')
  const backupRoot = path.join(dir, 'backups')
  const file = path.join(workspace, '合同', '甲.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, A)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let handler
  install({ on: (event, fn) => { handler = fn } }, { workspaceRoot: workspace, backupRoot })
  const call = async (name, args, parent, fn) => {
    const exec = { token: Symbol(name), name, arguments: args, agent: { session: { id: 's' } } }
    if (parent) exec.parent = { token: parent.token }
    return (await handler(exec, async () => { await fn(exec); return ok() })).content[0].text
  }
  return {
    dir, workspace, backupRoot, file,
    program: fn => call('run_code', { code: '1' }, null, fn),
    bash: (parent, fn) => call('bash', { command: 'x' }, parent, fn),
    write: (parent, fn, target = file) => call('write', { file_path: target, content: '' }, parent, fn),
    rows: () => historyFor(backupRoot, file).map(({ item }) => (item.existed === false ? '新建' : { [sha(A)]: 'A', [sha(B)]: 'B', [sha(C)]: 'C' }[item.sha256] || '没有原文')),
    object: content => path.join(backupRoot, 'objects', sha(content)),
    aside: path.join(backupRoot, 'objects-aside'),
  }
}

// ---------- 一、事件没写成，不许说留了 ----------

// 外层、嵌套命令、嵌套 write 三条路：先有缓存 A，没有任何历史；动手前列不了目录，程序删掉 A，事件一直写不成。
for (const way of ['直接删', '嵌套命令里删', '嵌套 write 时替外层结算']) {
  test(`【事件没写成/${way}】缓存里有 A、动手前没读到：说写入留底事件失败和没能确认，不说留了，也没有历史`, async (t) => {
    const f = fixture(t)
    await f.program(async () => {})
    let left = 1
    patch(t, fs.promises, 'readdir', original => async (target, ...rest) => {
      if (left > 0 && samePath(target, path.dirname(f.file))) { left -= 1; throw fail('EACCES', target) }
      return original.call(fs.promises, target, ...rest)
    })
    patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
      if (String(target).endsWith('events.jsonl')) throw fail('EBUSY', target)
      return original.call(fs, target, ...rest)
    })
    const texts = []
    texts.push(await f.program(async (exec) => {
      if (way === '直接删') fs.unlinkSync(f.file)
      else if (way === '嵌套命令里删') texts.push(await f.bash(exec, () => fs.unlinkSync(f.file)))
      else {
        fs.unlinkSync(f.file)
        texts.push(await f.write(exec, () => {}))
      }
    }))
    assert.equal(left, 0)
    assert.deepEqual(readEvents(f.backupRoot), [])
    for (const text of texts) {
      assert.match(text, /写入留底事件失败|留底失败/)
      assert.equal(count(text, unsure(f.file)), 1, text)
      assert.doesNotMatch(text, PROMISE)
      assert.ok(!text.includes(`${f.file}（`), text) // 不同时说没有留底
    }
  })
}

test('【事件没写成】没有外层的写文件工具：说留底失败和没能确认，不能不说', async (t) => {
  const f = fixture(t)
  patch(t, fs, 'appendFileSync', original => (target, ...rest) => {
    if (String(target).endsWith('events.jsonl')) throw fail('EBUSY', target)
    return original.call(fs, target, ...rest)
  })
  const text = await f.write(null, () => fs.writeFileSync(f.file, B))
  assert.match(text, /留底失败（EBUSY/)
  assert.equal(count(text, unsure(f.file)), 1, text)
})

// ---------- 二、原文在不在分三种 ----------

// 外层开始时查不到状态，嵌套留了 A；随后唯一的 A 原文被删，列旁存目录又报错（旁存里其实没有）。
for (const way of ['write', '命令', '命令里再 write']) {
  for (const listing of ['列旁存报错', '旁存能列']) {
    test(`【原文/${way}/${listing}】留过的 A 被删掉：${listing === '列旁存报错' ? '查不清，说没能确认' : '确定不在，说没有留底'}，不说留了；按编号恢复失败，当前文件不动`, async (t) => {
      const f = fixture(t)
      let statLeft = 1
      patch(t, fs.promises, 'stat', original => async (target, ...rest) => {
        if (statLeft > 0 && samePath(target, f.file)) { statLeft -= 1; throw fail('EACCES', target) }
        return original.call(fs.promises, target, ...rest)
      })
      let armed = false
      patch(t, fs, 'readdirSync', original => (target, ...rest) => {
        if (armed && samePath(target, f.aside)) throw fail('EACCES', target)
        return original.call(fs, target, ...rest)
      })
      const text = await f.program(async (exec) => {
        if (way === '命令') await f.bash(exec, () => fs.writeFileSync(f.file, B))
        else await f.write(exec, () => fs.writeFileSync(f.file, B))
        fs.rmSync(f.object(A))
        if (way === '命令里再 write') {
          fs.rmSync(f.object(B), { force: true })
          armed = listing === '列旁存报错'
          await f.bash(exec, () => {})
        }
        if (fs.existsSync(f.object(B))) fs.rmSync(f.object(B))
        armed = listing === '列旁存报错'
      })
      armed = false
      assert.equal(statLeft, 0)
      assert.doesNotMatch(text, PROMISE)
      if (listing === '列旁存报错') {
        assert.equal(count(text, unsure(f.file)), 1, text)
        assert.ok(!text.includes(`没有留底：${f.file}（`), text)
      } else {
        assert.ok(text.includes(`没有留底：${f.file}（`), text)
        assert.ok(!text.includes(unsure(f.file)), text)
      }
      const row = historyFor(f.backupRoot, f.file).find(({ item }) => item.sha256 === sha(A))
      assert.ok(row, '记过 A 的事件还在')
      assert.throws(() => restoreItem(row.item, f.backupRoot, true, f.workspace), /备份对象不存在/)
      assert.equal(fs.readFileSync(f.file, 'utf8'), B)
    })
  }
}

// 外层读到了 A，嵌套 write 记了 A：结束时 A 的原文 在 / 挪在旁边 / 旁边列不了 / 不在。
for (const [where, expected] of [['在', '不说'], ['挪在旁边', '不说'], ['没权限看', '没能确认'], ['旁边列不了', '没能确认'], ['不在', '没有留底']]) {
  test(`【三种结果】动手前读到了 A、事件写成了，结束时原文${where}：${expected}`, async (t) => {
    const f = fixture(t)
    let armed = false
    patch(t, fs, 'readdirSync', original => (target, ...rest) => {
      if (armed && where === '旁边列不了' && samePath(target, f.aside)) throw fail('EACCES', target)
      return original.call(fs, target, ...rest)
    })
    patch(t, fs, 'statSync', original => (target, ...rest) => {
      if (armed && where === '没权限看' && samePath(target, f.object(A))) throw fail('EACCES', target)
      return original.call(fs, target, ...rest)
    })
    const text = await f.program(async (exec) => {
      await f.write(exec, () => fs.writeFileSync(f.file, B))
      if (where === '挪在旁边') {
        fs.mkdirSync(f.aside, { recursive: true })
        fs.renameSync(f.object(A), path.join(f.aside, `${sha(A)}.${process.pid}.abc`))
      }
      if (['旁边列不了', '不在'].includes(where)) fs.rmSync(f.object(A))
      armed = true
    })
    armed = false
    assert.equal(text.includes(unsure(f.file)), expected === '没能确认', text)
    assert.equal(text.includes(`没有留底：${f.file}（`), expected === '没有留底', text)
    if (expected === '不说') {
      assert.equal(text, 'ok')
      restoreItem(historyFor(f.backupRoot, f.file)[0].item, f.backupRoot, true, f.workspace)
      assert.equal(fs.readFileSync(f.file, 'utf8'), A)
    }
  })
}

// ---------- 三、动手前没亲眼看到的，不能不说 ----------

for (const job of ['律师改过，直接改', '律师改过，直接删', '律师改过，嵌套 write', '律师改过，嵌套命令里改', '律师改过，嵌套命令里删']) {
  test(`【缓存不算动手前】缓存里是 A，两次命令之间律师改成 A2，动手前列不了目录（${job}）：外层一定说`, async () => {
    const { problems, texts, file } = await runOnce(plugin, `${job}/热缓存`, ['readdir 合同 #1'])
    assert.deepEqual(problems, [])
    assert.ok(texts.外层.includes(unsure(file)) || texts.外层.includes(`没有留底：${file}（`), texts.外层)
    if (job === '律师改过，直接删') assert.equal(count(texts.外层, unsure(file)), 1, texts.外层)
  })
}

test('【结束时看不清】命令新建了文件，结束时查不到它的状态：没记成新建，说没能确认', async () => {
  const { problems, rows, texts, file } = await runOnce(plugin, '原来不存在，直接新建/冷缓存', [`stat ${甲} #1`])
  assert.deepEqual(problems, [])
  assert.deepEqual(rows, [])
  assert.equal(count(texts.外层, unsure(file)), 1, texts.外层)
})

test('【并行】外层没读到，第一个 write 留底失败，执行期间第二个 write 留了 A：第一个说没能确认，不说能恢复', async (t) => {
  const f = fixture(t)
  let statLeft = 1
  patch(t, fs.promises, 'stat', original => async (target, ...rest) => {
    if (statLeft > 0 && samePath(target, f.file)) { statLeft -= 1; throw fail('EACCES', target) }
    return original.call(fs.promises, target, ...rest)
  })
  // 第一个 write 动手前的每一次查看都失败，看完一次才恢复正常。
  let broken = false
  patch(t, fs, 'statSync', original => (target, ...rest) => {
    if (broken && samePath(target, f.file)) throw fail('EACCES', target)
    return original.call(fs, target, ...rest)
  })
  let first = ''
  let second = ''
  const outer = await f.program(async (exec) => {
    broken = true
    first = await f.write(exec, async () => {
      broken = false
      second = await f.write(exec, () => fs.writeFileSync(f.file, B))
      fs.writeFileSync(f.file, C)
    })
  })
  assert.equal(statLeft, 0)
  assert.ok(f.rows().includes('A'))
  for (const text of [first, outer]) {
    assert.equal(count(text, unsure(f.file)), 1, text)
    assert.doesNotMatch(text, /没有留底/)
  }
  for (const text of [first, second, outer]) assert.doesNotMatch(text, PROMISE)
  assert.doesNotMatch(second, /没有留底|有没有留下/)
})

// ---------- 四、失去登记保护 ----------

for (const [state, expected] of [['事件还在', false], ['事件被别的进程裁掉', true], ['事件文件读不出', true]]) {
  test(`【登记没写成】${state}：${expected ? '说没能确认' : '只说不保证能撤回，不说没能确认'}；登记恢复正常后不再多说`, async (t) => {
    const f = fixture(t)
    let broken = true
    patch(t, fs, 'openSync', original => (target, ...rest) => {
      if (broken && String(target).startsWith(path.join(f.backupRoot, 'active'))) throw fail('EACCES', target)
      return original.call(fs, target, ...rest)
    })
    let unreadable = false
    patch(t, fs, 'readFileSync', original => (target, ...rest) => {
      if (unreadable && String(target).endsWith('events.jsonl')) throw fail('EACCES', target)
      return original.call(fs, target, ...rest)
    })
    const text = await f.program(async (exec) => {
      await f.write(exec, () => fs.writeFileSync(f.file, B))
      if (state === '事件被别的进程裁掉') fs.appendFileSync(path.join(f.backupRoot, 'events.jsonl'), `\n${JSON.stringify({ kind: 'prune', drop: readEvents(f.backupRoot).map(event => event.id) })}\n`)
      unreadable = state === '事件文件读不出'
    })
    unreadable = false
    assert.match(text, /不保证能撤回这次改动/)
    assert.equal(count(text, unsure(f.file)), expected ? 1 : 0, text)
    assert.doesNotMatch(text, /没有留底/)

    // 登记恢复正常以后，下一次命令不再多说。
    broken = false
    assert.equal(await f.program(exec => f.write(exec, () => fs.writeFileSync(f.file, C))), 'ok')
  })
}

test('【恢复会拒绝的位置】写文件工具在留底目录里新建文件：恢复工具不会动它，所以说没能确认', async (t) => {
  const f = fixture(t)
  await f.program(async () => {})
  const target = path.join(f.backupRoot, '新建.txt')
  const text = await f.write(null, () => fs.writeFileSync(target, B), target)
  assert.equal(count(text, unsure(target)), 1, text)
  assert.throws(() => restoreItem(historyFor(f.backupRoot, target)[0].item, f.backupRoot, true, f.workspace), /不能恢复/)
})
