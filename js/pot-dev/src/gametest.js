/**
 * pot test（004 第 16.10 节）：在无画面宿主上从空存档启动游戏，按 tests/*.json 逐步推进并检查结果。
 */
const fs = require('fs')
const path = require('path')
const { loadGame, usesWorld } = require('./headless')

const SMOKE = { name: '冒烟：无输入推进 300 步', steps: 300 }

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

function readScripts(dir, filter) {
  const testsDir = path.join(dir, 'tests')
  const parseFile = (file) => {
    let script
    try {
      script = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    } catch (error) {
      script = { invalid: `${path.basename(file)} 不是合法 JSON：${error.message}` }
    }
    return { file, script }
  }
  if (filter) {
    // 1. 优先按具体文件路径匹配（支持相对 cwd、相对 dir 或相对 tests/）
    const candidates = [
      path.resolve(filter),
      path.resolve(dir, filter),
      path.resolve(testsDir, filter),
      ...(filter.endsWith('.json') ? [] : [path.resolve(testsDir, `${filter}.json`)]),
    ]
    const exact = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile())
    if (exact) return [parseFile(exact)]
    // 2. 否则按 tests/*.json 的文件名或脚本 name 模糊匹配
    if (!fs.existsSync(testsDir)) return []
    const files = fs.readdirSync(testsDir).filter((f) => f.endsWith('.json')).sort()
    const needle = String(filter).toLowerCase()
    const all = files.map((f) => parseFile(path.join(testsDir, f)))
    return all.filter(({ file, script }) => {
      const rel = path.relative(dir, file).replace(/\\/g, '/').toLowerCase()
      const base = path.basename(file).toLowerCase()
      const name = String(script?.name ?? '').toLowerCase()
      return rel.includes(needle) || base.includes(needle) || name.includes(needle)
    })
  }
  if (!fs.existsSync(testsDir)) return [{ file: null, script: SMOKE }]
  const files = fs.readdirSync(testsDir).filter((f) => f.endsWith('.json')).sort()
  if (!files.length) return [{ file: null, script: SMOKE }]
  return files.map((f) => parseFile(path.join(testsDir, f)))
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
const round3 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n)

function summarizeEntities(w, limit = 50) {
  const all = w.query()
  const items = all.slice(0, limit).map((e) => {
    const blocks = {}
    for (const [k, v] of Object.entries(e.b ?? {})) {
      if (v && typeof v === 'object') {
        const clean = {}
        for (const [bk, bv] of Object.entries(v)) {
          if (typeof bv === 'number') clean[bk] = round3(bv)
          else if (Array.isArray(bv) && bv.length <= 4 && bv.every((x) => typeof x === 'number')) clean[bk] = bv.map(round3)
          else if (typeof bv === 'string' || typeof bv === 'boolean' || bv === null) clean[bk] = bv
        }
        blocks[k] = clean
      }
    }
    return {
      id: e.id,
      ...(e.name ? { name: e.name } : {}),
      ...(e.prefab ? { prefab: e.prefab } : {}),
      ...(e.tags?.length ? { tags: [...e.tags] } : {}),
      pos: Array.isArray(e.pos) ? e.pos.map(round3) : e.pos,
      rot: Array.isArray(e.rot) ? e.rot.map(round3) : e.rot,
      b: blocks,
    }
  })
  return { entityCount: all.length, entities: items }
}

/** expected 是 actual 的子集（对象按字段，数组与其他值严格相等） */
function subset(expected, actual, at, out) {
  if (isObj(expected)) {
    if (!isObj(actual)) return out.push(`${at}：期望对象，实际 ${JSON.stringify(actual)}`)
    for (const k of Object.keys(expected)) subset(expected[k], actual[k], at ? `${at}.${k}` : k, out)
    return
  }
  if (JSON.stringify(expected) !== JSON.stringify(actual)) out.push(`${at}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

/** load 缺省为无画面宿主的 loadGame；Web 宿主测试传自己的（返回 { pot, host, runtime }，host.logs 为日志数组） */
async function runScript(dir, script, load = loadGame, options = {}) {
  const failures = []
  if (script.invalid) return { failures: [script.invalid] }
  if (!Number.isInteger(script.steps) || script.steps <= 0) return { failures: ['steps 必须是正整数'] }
  const { pot, host, runtime } = await load(dir)
  try {
    for (const f of runtime.failures) failures.push(`单元 ${f.name} 启动失败：${String(f.error).split('\n')[0]}`)
    if (failures.length) return { failures }
    const w = runtime.root.world
    const next = pot.expandScript(script)
    // 步号按固定步计（暂停状态下 tick 不走，但仍算一步），与录制一致
    let steps = 0
    w.setCommandSource(() => next(steps++))
    const fixed = runtime.root.clock.fixedStep
    for (let frames = 0; steps < script.steps && frames < script.steps * 2 + 60; frames++) runtime.tick(fixed)
    for (const l of host.logs) if (l.level === 'error') failures.push(l.text.split('\n')[0])
    const hash = pot.worldHash(runtime.state.get('world'))
    const vars = JSON.parse(JSON.stringify(w.vars))
    const e = script.expect ?? {}
    if (e.vars) subset(e.vars, vars, 'vars', failures)
    for (const [filter, n] of Object.entries(e.count ?? {})) {
      const got = w.count(filter)
      if (got !== n) failures.push(`count.${filter}：期望 ${n}，实际 ${got}`)
    }
    if (e.flow !== undefined && w.flow.state !== e.flow) failures.push(`flow：期望 ${e.flow}，实际 ${w.flow.state}`)
    if (e.hash !== undefined && e.hash !== hash) failures.push(`hash：期望 ${e.hash}，实际 ${hash}（逻辑变了的话用 --update 更新）`)
    const extra = options.verbose
      ? { ...summarizeEntities(w), logs: (host.logs ?? []).slice(-30).map((l) => ({ level: l.level, text: l.text })) }
      : {}
    return { failures: [...new Set(failures)], hash, tick: w.tick, vars, flow: w.flow.state, ...extra }
  } finally {
    await runtime.stop?.()
  }
}

/** 跑游戏的测试脚本；支持 filter（单文件或关键字）、verbose（终态详情）与 update（写回 hash） */
async function testGame(dir, options = {}) {
  dir = path.resolve(dir)
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) return { ok: false, results: [], error: `${dir} 不是游戏目录` }
  if (!usesWorld(dir)) return { ok: false, results: [], error: 'pot-dev test 只支持用 defineGame 的游戏' }
  const scripts = readScripts(dir, options.filter)
  if (!scripts.length) {
    return { ok: false, results: [], error: `找不到匹配的测试脚本：${options.filter}` }
  }
  const results = []
  for (const { file, script } of scripts) {
    const r = await runScript(dir, script, loadGame, { verbose: !!options.verbose })
    const name = script.name ?? (file ? path.basename(file) : SMOKE.name)
    if (options.update && file && r.hash && !script.invalid) {
      const failures = r.failures.filter((f) => !/^hash：/.test(f))
      if (!failures.length) {
        script.expect = { ...(script.expect ?? {}), hash: r.hash }
        fs.writeFileSync(file, JSON.stringify(script, null, 2) + '\n', 'utf8')
      }
      r.failures = failures
    }
    const ok = r.failures.length === 0
    results.push({
      name,
      file: file && path.relative(dir, file),
      ok,
      failures: r.failures,
      ...(r.hash ? { hash: r.hash, tick: r.tick, flow: r.flow } : {}),
      ...((options.verbose || !ok) && r.vars ? { vars: r.vars } : {}),
      ...(options.verbose && r.entities ? { entityCount: r.entityCount, entities: r.entities } : {}),
      ...(options.verbose && r.logs ? { logs: r.logs } : {}),
    })
  }
  return { ok: results.every((r) => r.ok), results }
}

module.exports = { testGame, runScript, stripBom }
