/**
 * pot profile：连 Runner 的 V8 inspector（Runner 以 -potJsDebug=<端口> 或 POT_JS_DEBUG 启动），
 * 用 CDP 的 Profiler 采一段 JS CPU profile，存成 .cpuprofile（可拖进 Chrome DevTools 的 Performance 面板看火焰图），
 * 并汇总：自身耗时、包含耗时、库内耗时按最近的项目调用方归并，以及 --focus 指定函数的调用链。
 * core.cjs 的行号按 esbuild 的分段注释（// runtime/src/xxx.ts）标出源文件。004 第 22.6 节。
 */
const fs = require('fs')
const path = require('path')
const WebSocket = require('ws')

const CORE_FILE = path.resolve(__dirname, '../../packages/com.pot.core/Runtime/Resources/pot/core.cjs')
const SPECIAL = new Set(['(root)', '(program)', '(idle)', '(garbage collector)'])

/** core.cjs 的分段：[{ line（1 起）, file }]，按行升序 */
function coreSegments(file = CORE_FILE) {
  if (!fs.existsSync(file)) return []
  const out = []
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,4}\/\/ ((?:node_modules\/|runtime\/|devtools\/|\.\.\/)\S+\.(?:tsx?|m?js|cjs))\s*$/.exec(lines[i])
    if (m) out.push({ line: i + 1, file: m[1] })
  }
  return out
}

function segmentOf(segments, line) {
  let lo = 0, hi = segments.length - 1, hit = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].line <= line) { hit = segments[mid]; lo = mid + 1 } else hi = mid - 1
  }
  return hit?.file ?? null
}

/** 连 inspector 采样 ms 毫秒；interval 为采样间隔（微秒）。onStarted 在开始采样后调用（用来同时跑 pot perf） */
function sample({ host = '127.0.0.1', port, ms = 3000, interval = 100, onStarted }) {
  return new Promise((resolve, reject) => {
    const url = `ws://${host}:${port}`
    const ws = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: 512 * 1024 * 1024 })
    let id = 0
    const pending = new Map()
    const send = (method, params = {}) => new Promise((ok, fail) => {
      const i = ++id
      pending.set(i, { ok, fail })
      ws.send(JSON.stringify({ id: i, method, params }))
    })
    ws.on('message', (data) => {
      let m
      try { m = JSON.parse(data) } catch { return }
      const p = m.id && pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      m.error ? p.fail(new Error(`${m.error.message ?? JSON.stringify(m.error)}`)) : p.ok(m.result)
    })
    ws.on('error', (e) => reject(new Error(`连不上 V8 inspector ${url}：${e.message}。确认 Runner 以 -potJsDebug=${port} 启动，且没有别的调试器（如 Chrome DevTools）占着连接`)))
    ws.on('open', async () => {
      try {
        await send('Profiler.enable')
        await send('Profiler.setSamplingInterval', { interval })
        await send('Profiler.start')
        const side = onStarted ? Promise.resolve().then(onStarted).catch((e) => ({ ok: false, error: String(e?.message ?? e) })) : null
        await new Promise((r) => setTimeout(r, ms))
        const { profile } = await send('Profiler.stop')
        await send('Profiler.disable').catch(() => {})
        resolve({ profile, side: side ? await side : null })
      } catch (e) {
        reject(e)
      } finally {
        try { ws.close() } catch {}
      }
    })
  })
}

/**
 * 汇总 profile。frames 为同一时间窗的帧数（来自 pot perf），有时按每帧毫秒给出。
 * 返回 { totalMs, samples, frames, idleMs, gcMs, self, total, libCallers, focus }
 */
function analyze(profile, { top = 25, focus, frames, segments = coreSegments() } = {}) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id)
  const info = new Map()
  const infoOf = (nid) => {
    let v = info.get(nid)
    if (v) return v
    const f = nodes.get(nid).callFrame
    const name = f.functionName || '(anonymous)'
    const url = String(f.url || '').replace(/\\/g, '/')
    const line = f.lineNumber + 1
    const base = url.replace(/^.*\//, '')
    const src = /(^|\/)core\.cjs$/.test(url) ? segmentOf(segments, line) : null
    const special = SPECIAL.has(name) && !url
    const lib = !special && (!url || /(^|\/)node_modules\//.test(src ?? url) || /\/vendor\//.test(url) || /^puerts/i.test(url))
    const at = url ? `${base || url}:${line}${src ? ` (${src})` : ''}` : ''
    v = { key: at ? `${name} ${at}` : name, name, at, lib, special }
    info.set(nid, v)
    return v
  }
  const selfUs = new Map()
  const deltas = profile.timeDeltas || []
  for (let i = 0; i < profile.samples.length; i++) {
    const nid = profile.samples[i]
    selfUs.set(nid, (selfUs.get(nid) || 0) + (deltas[i + 1] ?? 0))
  }
  const totalUs = profile.endTime - profile.startTime
  const self = new Map(), incl = new Map(), libBy = new Map(), focusBy1 = new Map(), focusBy3 = new Map()
  let idleUs = 0, gcUs = 0, focusUs = 0
  const add = (m, k, us) => m.set(k, (m.get(k) || 0) + us)
  for (const [nid, us] of selfUs) {
    const leaf = infoOf(nid)
    if (leaf.name === '(idle)' || leaf.name === '(program)') idleUs += us
    if (leaf.name === '(garbage collector)') gcUs += us
    add(self, leaf.key, us)
    const seen = new Set()
    for (let x = nid; x !== undefined; x = parent.get(x)) {
      const k = infoOf(x).key
      if (seen.has(k)) continue
      seen.add(k)
      add(incl, k, us)
    }
    // 库内（cordis、vendor、Puerts 胶水）耗时归到最近的项目调用方
    if (leaf.lib) {
      let x = parent.get(nid)
      while (x !== undefined && (infoOf(x).lib || infoOf(x).special)) x = parent.get(x)
      add(libBy, x === undefined ? '(没有项目调用方)' : infoOf(x).key, us)
    }
    if (focus) {
      let x = nid
      while (x !== undefined && !infoOf(x).key.includes(focus)) x = parent.get(x)
      if (x === undefined) continue
      focusUs += us
      let up = parent.get(x)
      while (up !== undefined && infoOf(up).key.includes(focus)) up = parent.get(up)
      const chain = []
      for (let y = up; y !== undefined && chain.length < 3; y = parent.get(y)) {
        const v = infoOf(y)
        if (v.lib || v.special) continue
        chain.push(v.key)
      }
      add(focusBy1, chain[0] ?? '(无)', us)
      add(focusBy3, chain.join(' <- ') || '(无)', us)
    }
  }
  const row = ([key, us]) => {
    const r = { ms: round(us / 1000), pct: round(us / totalUs * 100, 1), fn: key }
    if (frames) r.perFrame = round(us / 1000 / frames, 3)
    return r
  }
  const rank = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(row)
  return {
    totalMs: round(totalUs / 1000),
    samples: profile.samples.length,
    frames: frames ?? null,
    idleMs: round(idleUs / 1000),
    gcMs: round(gcUs / 1000),
    jsMs: round((totalUs - idleUs) / 1000),
    self: rank(self, top),
    total: rank([...incl].filter(([k]) => !SPECIAL.has(k)), top),
    libCallers: rank(libBy, Math.min(top, 15)),
    focus: focus ? { match: focus, ms: round(focusUs / 1000), callers: rank(focusBy1, 15), chains: rank(focusBy3, 15) } : null,
  }
}

function round(v, digits = 2) {
  const k = 10 ** digits
  return Math.round(v * k) / k
}

/** 文字报告（CLI 缺省输出、MCP 返回） */
function format(result) {
  const a = result.analysis
  const lines = []
  const per = a.frames ? `，${a.frames} 帧` : ''
  lines.push(`采样 ${a.totalMs}ms（${a.samples} 个样本${per}），JS 执行 ${a.jsMs}ms，JS 外（C# 与等待）${a.idleMs}ms，GC ${a.gcMs}ms`)
  if (result.perf?.ok) {
    const p = result.perf.data
    lines.push(`同期 pot perf：${p.fps} 帧/秒，帧 ${p.frameMs.avg}ms，JS tick ${p.tickMs.avg}ms（UI 提交 ${p.uiMs.avg}ms），tick 之外 ${p.otherMs}ms`)
    for (const h of p.hints ?? []) lines.push(`  提示：${h}`)
  } else if (result.perf) lines.push(`（同期 pot perf 失败：${result.perf.error}）`)
  lines.push(`profile 已存：${result.file}（可拖进 Chrome DevTools 的 Performance 面板）`)
  const table = (title, rows) => {
    if (!rows?.length) return
    lines.push('', `--- ${title}`)
    for (const r of rows) lines.push(`${String(r.pct).padStart(5)}% ${String(r.ms).padStart(9)}ms${r.perFrame !== undefined ? ` ${String(r.perFrame).padStart(8)}ms/帧` : ''}  ${r.fn}`)
  }
  table('自身耗时', a.self)
  table('包含耗时（含被调用函数，递归只算一次）', a.total)
  table('库内耗时（cordis、vendor、Puerts 胶水）按最近的项目调用方归并', a.libCallers)
  if (a.focus) {
    lines.push('', `--- 匹配“${a.focus.match}”的函数（含其下全部耗时）共 ${a.focus.ms}ms`)
    table('直接调用方（跳过库内帧）', a.focus.callers)
    table('三层调用链', a.focus.chains)
  }
  return lines.join('\n')
}

/**
 * 完整流程：找 inspector 地址 → 采样（同时跑 pot perf 拿帧数）→ 存文件 → 汇总。
 * options：ms、interval、top、focus、out、host、inspect（inspector 端口；缺省取 Runner 上报的 jsDebugPort）、perf（缺省 true）
 */
async function runProfile(api, options = {}) {
  const ms = Math.max(200, Math.min(60000, Number(options.ms ?? 3000) || 3000))
  let status = null
  try { status = await api.status() } catch {}
  const runner = status?.runner?.connected ? status.runner : null
  const port = Number(options.inspect ?? runner?.jsDebugPort ?? 0)
  if (!(port > 0)) {
    const why = runner ? 'Runner 没有打开 V8 inspector' : 'Runner 没有连到 Dev Server，也没有用 --inspect 指定 inspector 端口'
    return { ok: false, error: `${why}。关掉 Runner，加启动参数 -potJsDebug=9229（或设环境变量 POT_JS_DEBUG=9229）重新启动；端口只在启动时生效` }
  }
  const host = options.host ?? runner?.address ?? '127.0.0.1'
  const usePerf = options.perf !== false && !!runner
  let sampled
  try {
    sampled = await sample({
      host, port, ms, interval: Number(options.interval ?? 100),
      onStarted: usePerf ? () => api.call({ type: 'perf', ms: Math.max(200, ms - 100), timeout: ms + 20000 }) : null,
    })
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
  const out = path.resolve(options.out ?? 'profile.cpuprofile')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(sampled.profile))
  const perf = sampled.side
  const analysis = analyze(sampled.profile, { top: Number(options.top ?? 25), focus: options.focus, frames: perf?.ok ? perf.data.frames : undefined })
  const result = { file: out, inspector: `ws://${host}:${port}`, analysis, perf }
  return { ok: true, data: result, text: format(result) }
}

/** pot perf 的文字报告 */
function formatPerf(p) {
  const s = (x) => `均值 ${x.avg}，p50 ${x.p50}，p95 ${x.p95}，最大 ${x.max}`
  const lines = [
    `采样 ${p.ms}ms，${p.frames} 帧，${p.fps} 帧/秒`,
    `帧间隔 ms：${s(p.frameMs)}`,
    `JS tick ms：${s(p.tickMs)}（占帧时间 ${p.jsShare}%）`,
    `其中 UI 提交 ms：${s(p.uiMs)}`,
    `tick 之外（C#、渲染提交、等待）均值 ${p.otherMs}ms`,
  ]
  const h = p.host
  if (h && !h.error) {
    lines.push(`宿主：${h.width}x${h.height}，画质 ${h.quality}，帧率上限 ${h.targetFrameRate}，vSync ${h.vSync}，${h.gpu} / ${h.api}${h.multithreaded ? '（多线程渲染）' : ''}，窗口${h.focused ? '已激活' : '未激活'}`)
    if (h.gfx) {
      const [draws, fetches, hits] = String(h.gfx).split(',')
      lines.push(`gfx（上一次渲染）：${draws} 个 draw，取原生指针 ${fetches} 次，缓存命中 ${hits} 次`)
    }
    lines.push(h.jsDebugPort > 0 ? `V8 inspector：端口 ${h.jsDebugPort}（可用 pot profile）` : 'V8 inspector 未开（pot profile 需要 Runner 以 -potJsDebug=9229 启动）')
  } else if (h?.error) lines.push(`宿主快照失败：${h.error}`)
  for (const x of p.hints ?? []) lines.push(`提示：${x}`)
  return lines.join('\n')
}

module.exports = { runProfile, sample, analyze, format, formatPerf, coreSegments }
