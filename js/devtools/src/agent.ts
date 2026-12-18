/**
 * 开发通道的 JS 侧代理。
 * - changed(paths)：Runner 监听到游戏文件变化时由 C# 调用，触发热重载（不依赖 Dev Server）。
 * - handle(json)：Dev Server 转发来的、需要 JS 运行时参与的命令；
 *   C# 侧（PotDevClient / Runner 外壳）自己处理 open / cold / screenshot / input，其余转到这里。
 * 回复格式：{ type: 'result', id, ok, data | error }
 */
import type { Runtime } from '@pot/core'
import { bindEntry, currentRuntime, hostNow } from '@pot/core'
import { reload, ReloadResult } from './hmr'

export interface Message {
  id?: number | string
  type: string
  [key: string]: any
}

let attached: Runtime | undefined
let lastReload: ReloadResult | undefined

export function attach(runtime: Runtime) {
  attached = runtime
}

function runtime(): Runtime {
  const rt = attached ?? currentRuntime()
  if (!rt) throw new Error('运行时尚未启动')
  return rt
}

/** 转成可 JSON 化的值（限深度、去函数、去循环） */
export function toPlain(value: any, depth = 4, seen = new Set<any>()): any {
  if (value === null || value === undefined) return value ?? null
  const type = typeof value
  if (type === 'number') return Number.isFinite(value) ? value : String(value)
  if (type === 'string' || type === 'boolean') return value
  if (type === 'bigint' || type === 'symbol') return String(value)
  if (type === 'function') return `[Function ${value.name || 'anonymous'}]`
  if (value instanceof Error) return { error: value.message, stack: value.stack }
  if (seen.has(value)) return '[Circular]'
  if (depth <= 0) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]'
  seen.add(value)
  try {
    if (ArrayBuffer.isView(value)) return Array.from(value as any).slice(0, 64)
    if (Array.isArray(value)) return value.slice(0, 200).map((v) => toPlain(v, depth - 1, seen))
    if (value instanceof Map) return Object.fromEntries([...value].slice(0, 200).map(([k, v]) => [String(k), toPlain(v, depth - 1, seen)]))
    if (value instanceof Set) return [...value].slice(0, 200).map((v) => toPlain(v, depth - 1, seen))
    const result: any = {}
    for (const key of Object.keys(value).slice(0, 200)) result[key] = toPlain(value[key], depth - 1, seen)
    return result
  } finally {
    seen.delete(value)
  }
}

/** pot eval：本质就是动态执行代码，只在 Runner（桌面 V8）里可用；小游戏发布包不带 devtools */
function evaluate(code: string, rt: Runtime) {
  const args = ['runtime', 'ctx', 'pot']
  const values = [rt, rt.root, (globalThis as any).pot]
  let fn: Function
  try {
    // 优先当表达式求值
    fn = new Function(...args, `return (${code}\n)`)
  } catch {
    fn = new Function(...args, `return (async () => {\n${code}\n})()`)
  }
  return fn(...values)
}

type Handler = (msg: Message, rt: Runtime) => any

/** 一组耗时（毫秒）的均值、中位数、p95、最大值，保留两位小数 */
function spread(values: number[]) {
  if (!values.length) return { avg: 0, p50: 0, p95: 0, max: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const r = (v: number) => Math.round(v * 100) / 100
  return { avg: r(values.reduce((s, v) => s + v, 0) / values.length), p50: r(at(0.5)), p95: r(at(0.95)), max: r(sorted[sorted.length - 1]) }
}

/** pot perf 的结果：帧间隔、JS tick（含 UI 提交）、tick 之外的时间，附宿主快照与判读提示 */
function perfReport(rt: Runtime, wallMs: number, frames: number[], ticks: number[], uis: number[]) {
  let host: any = null
  try {
    const text = rt.host.perfStats?.()
    host = text ? JSON.parse(text) : null
  } catch (error: any) {
    host = { error: String(error?.message ?? error) }
  }
  const frame = spread(frames)
  const tick = spread(ticks)
  const ui = spread(uis)
  const fps = frames.length ? Math.round(frames.length / frames.reduce((s, v) => s + v, 0) * 10000) / 10 : 0
  const other = Math.round(Math.max(0, frame.avg - tick.avg) * 100) / 100
  const share = frame.avg > 0 ? Math.round(tick.avg / frame.avg * 100) : 0
  const hints: string[] = []
  const cap = Number(host?.targetFrameRate ?? 0)
  // 失焦本身不一定降速（Runner 开了 runInBackground），但 Windows 可能把后台窗口降到约 4 帧
  if (host?.focused === false && fps < (cap > 0 ? cap * 0.5 : 30)) hints.push(`Runner 窗口没有激活，帧率只有 ${fps}，可能被系统限速（后台窗口常降到约 4 帧），这次数据不能拿来比较；激活窗口后重测`)
  if (host?.vSync > 0) hints.push(`开了垂直同步（vSyncCount=${host.vSync}），帧率受屏幕刷新率限制`)
  if (cap > 0 && fps >= cap * 0.95) hints.push(`帧率已到上限 ${cap}，tick 之外的时间里有等待；比较优化效果看 tickMs，或用 pot profile`)
  if (share >= 50) hints.push(`JS tick 占帧时间 ${share}%（其中 UI 提交 ${ui.avg}ms），用 pot profile 找 JS 热点`)
  else if (!(cap > 0 && fps >= cap * 0.95)) hints.push(`JS tick 只占帧时间 ${share}%，主要开销在 tick 之外（C#、渲染提交、等渲染线程），用 Unity Profiler 看 PotGfx.* 等采样`)
  if (frame.p95 > frame.avg * 2 && frame.p95 > 20) hints.push(`帧时间抖动大（p95 ${frame.p95}ms，均值 ${frame.avg}ms），可能有 GC 或加载卡顿`)
  return {
    ms: Math.round(wallMs),
    frames: frames.length,
    fps,
    frameMs: frame,
    tickMs: tick,
    uiMs: ui,
    otherMs: other,
    jsShare: share,
    host,
    hints,
  }
}

/** 文件变化（相对游戏目录的路径）→ 找出受影响且已加载的单元做事务式热重载 */
async function applyChanges(rt: Runtime, paths: string[], checkLeaks = true): Promise<ReloadResult> {
  const names = new Set<string>()
  const force = new Set<string>()
  for (const path of paths) {
    const p = path.replace(/\\/g, '/')
    if (p.startsWith('data/') || (p.startsWith('@pot/kit/') && !/\.(tsx?|js)$/.test(p))) {
      rt.data.invalidate(p)
      for (const unit of rt.data.readers(p)) {
        names.add(unit)
        force.add(unit)
      }
    }
  }
  for (const unit of rt.plugins.loader?.invalidate?.(paths) ?? []) names.add(unit)
  // 只重载已加载过的单元；没加载过的下次 use 时自然拿到新代码
  const loaded = [...names].filter((n) => rt.plugins.units.has(n))
  const result = await reload(rt, loaded, { force, checkLeaks })
  const mounted = await retryFailures(rt)
  if (mounted.length) result.mounted = mounted
  return result
}

/** 启动时挂载失败的入口单元（如语法错误）：文件变化后重试挂载，修好代码即恢复，无需冷重启 */
async function retryFailures(rt: Runtime): Promise<string[]> {
  const manifest = rt.manifest
  if (!manifest || !rt.failures.length) return []
  const pending = rt.failures.splice(0)
  const mounted: string[] = []
  for (const failure of pending) {
    const item = manifest.plugins.find((i: any) => (typeof i === 'string' ? i : i.name) === failure.name)
    const entry = typeof item === 'string' ? { name: item, config: undefined } : item
    if (!entry || rt.plugins.units.has(entry.name)) continue
    try {
      await rt.root.plugins.use(entry.name, entry.config)
      mounted.push(entry.name)
    } catch (error: any) {
      rt.failures.push({ name: failure.name, error: error?.stack ?? String(error) })
    }
  }
  return mounted
}

function report(rt: Runtime, result: ReloadResult, paths: string[]) {
  const log = rt.root.logger('hmr')
  if (!result.ok) log.error('热重载失败（%s 阶段%s）：%s', result.phase, result.rolledBack ? '，已回滚' : '', result.error)
  else if (result.units.length) log.info('热重载 %s（%sms）', result.units.join(', '), result.durationMs)
  if (result.mounted?.length) log.info('已挂载之前启动失败的单元：%s', result.mounted.join(', '))
  if (rt.failures.length) log.error('仍有单元启动失败：%s', rt.failures.map((f) => `${f.name}：${f.error.split('\n')[0]}`).join('; '))
  if (result.leaks?.length) log.warn('可能的泄漏：%s', result.leaks.join('; '))
  try {
    rt.host.send?.(JSON.stringify({ type: 'event', name: 'reload', data: { ...result, paths } }))
  } catch {}
}

/**
 * Runner 监听到游戏文件变化时调用（C# 侧 PotRuntime.Call("devtools.changed", '["src/plugins/player.ts"]')）。
 * manifest.json 变化由 C# 侧直接冷重启，不走这里。
 */
export async function changed(pathsJson: string | string[]) {
  const rt = runtime()
  const paths: string[] = typeof pathsJson === 'string' ? JSON.parse(pathsJson) : pathsJson
  const result = await applyChanges(rt, paths)
  lastReload = result
  report(rt, result, paths)
  return result
}

const handlers: Record<string, Handler> = {
  /** 强制重载指定单元：{ units: ['player'] } */
  async reload(msg, rt) {
    const names: string[] = (msg.units ?? []).filter((n: string) => rt.plugins.units.has(n))
    rt.plugins.loader?.invalidate?.(names.map((n) => `src/plugins/${n}.ts`))
    lastReload = await reload(rt, names, { force: names, checkLeaks: msg.checkLeaks !== false })
    return lastReload
  },

  /** 模拟文件变化：{ paths: ['src/plugins/player.ts'] } */
  async changed(msg, rt) {
    lastReload = await applyChanges(rt, msg.paths ?? [], msg.checkLeaks !== false)
    return lastReload
  },

  async eval(msg, rt) {
    const value = await evaluate(String(msg.code ?? ''), rt)
    return toPlain(value, msg.depth ?? 4)
  },

  state(msg, rt) {
    const state = rt.state
    switch (msg.action ?? 'get') {
      case 'keys': return state.info()
      case 'get': return msg.key ? toPlain(state.get(msg.key), 8) : toPlain(state.snapshot(), 8)
      case 'set': state.set(msg.key, msg.value); return true
      case 'reset': state.reset(msg.key); return true
      default: throw new Error(`未知 state 操作：${msg.action}`)
    }
  },

  leaks(_msg, rt) {
    return {
      lastReload: lastReload ? { units: lastReload.units, leaks: lastReload.leaks ?? [] } : null,
      objects: rt.scene.objects.size,
      engineObjects: rt.host.engine.count(),
      timers: rt.clock.pending,
      units: rt.plugins.list().map((u) => ({ name: u.name, mounts: u.mounts.length })),
    }
  },

  plugins(_msg, rt) {
    return toPlain(rt.plugins.list(), 5)
  },

  /** pot perf（004 第 22.6 节）：采样 ms 毫秒（缺省 3000）的帧间隔与 JS tick 耗时。按宿主帧计，与游戏时钟暂停无关 */
  perf(msg, rt) {
    const ms = Math.max(200, Math.min(60000, Number(msg.ms ?? 3000) || 3000))
    if (rt.probe) throw new Error('已有一次 pot perf 正在采样')
    const now = hostNow(rt.host)
    const frames: number[] = [], ticks: number[] = [], uis: number[] = []
    let first: number | undefined
    let last = 0
    return new Promise((resolve, reject) => {
      rt.probe = (tickMs, uiMs) => {
        const t = now()
        if (first === undefined) first = t
        else frames.push(t - last)
        last = t
        ticks.push(tickMs)
        uis.push(uiMs)
        if (t - first < ms) return
        rt.probe = undefined
        try {
          resolve(perfReport(rt, t - first, frames, ticks, uis))
        } catch (error) {
          reject(error)
        }
      }
    })
  },

  query(msg, rt) {
    switch (msg.what ?? 'info') {
      case 'info': return rt.info()
      case 'objects': return rt.scene.list(msg.unit)
      case 'data': return rt.data.dependencies()
      case 'cache': return rt.cache.stats()
      case 'modules': return (rt.plugins.loader as any)?.info?.() ?? null
      case 'world': return toPlain(rt.root.world.inspect(msg.unit || undefined), 10)
      case 'tree': return rt.root.world.treeView(msg.unit || undefined)
      default: throw new Error(`未知查询：${msg.what}`)
    }
  },

  record(msg, rt) {
    const w = rt.root.world
    const pot = (globalThis as any).pot
    switch (msg.action) {
      case 'start':
        w.startRecording()
        return { recording: true, tick: w.tick }
      case 'stop': {
        const rec = w.stopRecording()
        if (!rec) throw new Error('没有在录制：先 pot record start')
        const vars = JSON.parse(JSON.stringify(w.vars))
        return {
          steps: rec.steps.length,
          input: pot.compressRecording(rec.steps),
          expect: { vars, flow: w.flow.state, hash: pot.worldHash(rt.state.get('world')) },
        }
      }
      case 'status': case undefined: return { recording: w.recording }
      default: throw new Error(`未知 record 操作：${msg.action}`)
    }
  },

  world(msg, rt) {
    const w = rt.root.world
    switch (msg.action) {
      case 'set': w.setPatch(msg.mount ?? 'game', msg.path, msg.patch); return w.patches()
      case 'clear': w.clearPatches(msg.mount); return w.patches()
      case 'list': case undefined: return w.patches()
      default: throw new Error(`未知 world 操作：${msg.action}`)
    }
  },

  /** pot block verify（004 第 18.8 节）：TS 与原生实现跑同一段输入并逐步比较 */
  verify(msg, rt) {
    if (!msg.block) throw new Error('用法：pot block verify <积木> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]')
    return rt.root.world.verifyNative(msg.block, {
      steps: msg.steps === undefined ? undefined : Number(msg.steps),
      script: msg.script ?? null,
      tolerance: msg.tolerance === undefined ? undefined : Number(msg.tolerance),
    })
  },

  async time(msg, rt) {
    const clock = rt.clock
    switch (msg.action) {
      case 'pause': clock.pause(); break
      case 'resume': clock.resume(); break
      case 'step': {
        // 等步进完成再回复，调用方随后读 state 或松开输入不会抢在中间
        const start = clock.frame
        clock.step(msg.frames ?? 1)
        for (let guard = 0; clock.pendingSteps > 0 && clock.paused && guard < 100000; guard++) await clock.waitFrames(1)
        if (clock.frame - start < (msg.frames ?? 1) && clock.pendingSteps > 0) throw new Error('time step 未完成（时钟被冻结？）')
        break
      }
      case 'scale': clock.scale = Number(msg.value ?? 1); break
      case undefined: case 'get': break
      default: throw new Error(`未知 time 操作：${msg.action}`)
    }
    return { time: clock.time, frame: clock.frame, paused: clock.paused, scale: clock.scale, frozen: clock.frozen }
  },
}

/** 处理一条消息；回复通过 host.send 发出，同时返回 Promise 便于测试 */
export async function handle(json: string | Message) {
  let msg: Message
  try {
    msg = typeof json === 'string' ? JSON.parse(json) : json
  } catch (error: any) {
    return { type: 'result', id: null, ok: false, error: `消息不是合法 JSON：${error?.message}` }
  }
  let reply: any
  try {
    const rt = runtime()
    const handler = handlers[msg.type]
    if (!handler) throw new Error(`JS 侧不支持的命令：${msg.type}`)
    const data = await handler(msg, rt)
    reply = { type: 'result', id: msg.id ?? null, ok: true, data }
  } catch (error: any) {
    reply = { type: 'result', id: msg.id ?? null, ok: false, error: String(error?.stack ?? error) }
  }
  try {
    const rt = attached ?? currentRuntime()
    rt?.host.send?.(JSON.stringify(reply))
  } catch {}
  return reply
}

function logError(what: string, error: any) {
  try {
    ;(attached ?? currentRuntime())?.root.logger('devtools').error('%s：%s', what, error?.stack ?? error)
  } catch {}
}

// C# 入口（PotRuntime.Call），不用 eval 拼代码
bindEntry('devtools.changed', (paths) => {
  changed(paths).catch((error) => logError('热重载出错', error))
})
bindEntry('devtools.handle', (json) => {
  handle(json).catch((error) => logError('处理开发命令出错', error))
})
