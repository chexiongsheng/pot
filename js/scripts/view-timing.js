#!/usr/bin/env node
/**
 * WorldView 分段计时（006 第 5 节）：在运行中的游戏里给 view.frame 与 view._sync 套计时，采样若干帧后还原。
 *
 *   node js/scripts/view-timing.js [帧数=60] [路径=both|host|fallback]
 *
 * 输出每帧 frame（整个表现同步，含 enter 检查与 view.update）和 _sync（变换同步）的平均毫秒。
 * path 为 both 时先测回退路径（每帧 setTransforms）再测宿主插值路径。
 */
const { client } = require('../pot-dev/src/client')

const frames = Math.max(1, Math.floor(Number(process.argv[2] ?? 60)))
const mode = process.argv[3] ?? 'both'

const install = (host) => `(function () {
  const v = ctx.world.view
  const now = typeof performance !== 'undefined' && performance.now ? () => performance.now() : (ctx.host?.now ? () => ctx.host.now() : () => Date.now())
  if (globalThis.__vt) { v.frame = globalThis.__vt.frame; v._sync = globalThis.__vt.sync }
  const frame = v.frame, sync = v._sync
  const t = globalThis.__vt = { frame, sync, n: 0, f: 0, s: 0, res: now === Date.now ? 'Date.now' : 'hr' }
  v._hostInterp = ${host}
  v._active = 0
  v._serial = -1
  for (const e of v._entities.values()) e.dirty = true
  v._sync = function () { const a = now(); sync.call(this); t.s += now() - a }
  v.frame = function () { const a = now(); frame.call(this); t.f += now() - a; t.n++ }
  return t.res
})()`

const read = `(function () {
  const t = globalThis.__vt, v = ctx.world.view
  v.frame = t.frame; v._sync = t.sync
  delete globalThis.__vt
  return JSON.stringify({ frames: t.n, frameMs: +(t.f / t.n).toFixed(3), syncMs: +(t.s / t.n).toFixed(3), objects: v.objectCount, active: v._active, res: t.res })
})()`

async function measure(c, host) {
  const r = await c.call({ type: 'eval', code: install(host) })
  if (!r?.ok) throw new Error(JSON.stringify(r))
  // 粗略按 4 帧/秒等待（环境节流时），至少 3 秒
  const wait = Math.max(3000, frames * 300)
  await new Promise((ok) => setTimeout(ok, wait))
  const out = await c.call({ type: 'eval', code: read })
  if (!out?.ok) throw new Error(JSON.stringify(out))
  return { path: host ? 'host' : 'fallback', ...JSON.parse(out.data) }
}

;(async () => {
  const c = client()
  const list = mode === 'both' ? [false, true] : [mode === 'host']
  for (const host of list) console.log(JSON.stringify(await measure(c, host)))
  process.exit(0)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
