#!/usr/bin/env node
/**
 * 表现同步压测（006 第 5 节）：往运行中的游戏里加 N 个带 view 的实体，其中 ratio 比例每步移动、旋转，其余静止。
 * 用来测 WorldView 的变换同步（第 1 项：宿主插值、只提交变化）在不同宿主上的收益。
 *
 *   node js/scripts/view-stress.js 2000 0.25   # 2000 个，25% 运动
 *   node js/scripts/view-stress.js 0           # 清掉
 *   node js/pot-dev/cli.js perf 3              # 然后测
 *
 * 需要 Dev Server（pot-dev dev）和已连接的 Runner；游戏须处于 World 正在步进的状态（不是暂停菜单）。
 */
const { client } = require('../pot-dev/src/client')

const n = Math.max(0, Math.floor(Number(process.argv[2] ?? 2000)))
const ratio = Math.min(1, Math.max(0, Number(process.argv[3] ?? 0.25)))

const code = `(function (N, RATIO) {
  const w = ctx.world
  if (!globalThis.__bench) {
    w.registry.addBlock({
      name: 'benchBox',
      about: '表现同步压测',
      props: { move: 0, phase: 0 },
      state: { t: 0 },
      step(me, e) {
        if (!me.move) return
        me.t += 0.05
        e.pos[1] = 2 + Math.sin(me.t + me.phase)
        e.rot[1] = (me.t * 40 + me.phase) % 360
      },
      view: { enter(me, e, c) { return c.scene.spawn({ shape: 'cube', name: 'bench', scale: 0.25, collider: false, color: me.move ? '#e07040' : '#8090a0' }) } },
    })
    w.registry.addPrefab(pot.definePrefab('benchBox', { benchBox: {} }))
    globalThis.__bench = []
  }
  for (const id of globalThis.__bench) w.destroy(id)
  globalThis.__bench = []
  const side = Math.ceil(Math.sqrt(N))
  const moving = Math.round(N * RATIO)
  for (let i = 0; i < N; i++) {
    const x = 2 + (i % side) * 0.6
    const z = 4 + Math.floor(i / side) * 0.6
    globalThis.__bench.push(w.spawn('benchBox', { at: [x, 2, z], benchBox: { move: i < moving ? 1 : 0, phase: i } }).id)
  }
  return JSON.stringify({ spawned: N, moving })
})(${n}, ${ratio})`

client().call({ type: 'eval', code }).then((r) => {
  console.log(JSON.stringify(r, null, 2))
  process.exitCode = r && r.ok ? 0 : 1
}, (e) => {
  console.error(e.message)
  process.exitCode = 1
})
