const test = require('node:test')
const assert = require('node:assert/strict')
const { startGame, frames } = require('./helpers')

const GAME = 'src/plugins/game.tsx'

function source(extra = '') {
  return `import { defineGame, definePrefab } from '@pot/core'
import topdown from '@pot/kit/topdown'

const Player = definePrefab('player', { tags: ['player'], moveTopdown: true })
const log = (w, s) => { w.vars.log.push(s) }

const level = (n: number, next: string) => ({
  vars: { lvlTime: 0 },
  scene: (s) => <>
    <entity key="floor" name={'floor' + n + ':' + (s.params.seed ?? '-')} />
    <Player key="p" at={[0, 0.5, 0]} />
  </>,
  ui: () => <text>关 {n}</text>,
  controls: { actions: { dash: 'leftshift' } },
  enter: (w) => log(w, 'enter' + n),
  exit: (w) => log(w, 'exit' + n),
  on: { retry: 'level' + n },
  states: {
    intro: {
      controls: { axes: { move: '' } },
      ui: () => <text>准备</text>,
      on: { go: 'play' },
      enter: (w) => log(w, 'intro' + n),
      exit: (w) => log(w, 'xintro' + n),
    },
    play: { on: { goal: 'clear', pause: 'paused' }, enter: (w) => log(w, 'play' + n), exit: (w) => log(w, 'xplay' + n) },
    clear: { pause: true, ui: () => <text>过关</text>, on: { next } },
    paused: { pause: true, on: { resume: '^' } },
  },
})

export default defineGame({
  kits: [topdown],
  vars: { total: 0, log: [] as string[] },
  scene: (s) => <entity key="sky" name={'sky:' + s.state} />,
  ui: (w) => <text at="top-right">总 {w.vars.total}</text>,
  flow: {
    start: 'title',
    states: {
      title: { ui: () => <text>标题</text>, on: { start: 'level1' } },
      level1: level(1, 'level2'),
      level2: level(2, 'title'),
      ${extra}
    },
  },
})
`
}

const files = (src = source()) => new Map([
  ['manifest.json', JSON.stringify({ id: 'flow.nested', plugins: ['game'] })],
  [GAME, src],
])

async function start(src, options) {
  const ctx = await startGame(files(src), options)
  assert.deepEqual(ctx.runtime.failures, [])
  return ctx
}

const w = (runtime) => runtime.root.world
const names = (runtime) => w(runtime).query().map((e) => e.name ?? e.prefab).sort()
const player = (runtime) => w(runtime).query('player')[0]
const step = (runtime, n = 1) => frames(runtime, n)
const texts = (engine) => engine.ui.split('\u001e').map((s) => s.split('\u001f')).filter((t) => t[0] === 't').map((t) => t[9])

test('嵌套流程：进入父状态下降到 start 子状态；路径、path、flowStates', async () => {
  const { runtime } = await start()
  step(runtime)
  assert.deepEqual(w(runtime).flow, { state: 'title', params: {}, base: 'title', baseParams: {}, path: ['title'] })
  assert.deepEqual(names(runtime), ['sky:title'])
  w(runtime).emit('start')
  step(runtime)
  assert.deepEqual(w(runtime).flow, { state: 'level1.intro', params: {}, base: 'level1.intro', baseParams: {}, path: ['level1', 'level1.intro'] })
  assert.deepEqual(names(runtime), ['floor1:-', 'player', 'sky:level1.intro'])
  assert.deepEqual(w(runtime).vars.log, ['enter1', 'intro1'], '自上而下 enter')
  assert.deepEqual(w(runtime).flowStates, ['title', 'level1', 'level1.intro', 'level1.play', 'level1.clear', 'level1.paused', 'level2', 'level2.intro', 'level2.play', 'level2.clear', 'level2.paused'])
  assert.ok(w(runtime).data.mounts['game/level1'], '状态挂载 id 为 单元名/路径')
})

test('嵌套流程：子状态之间切换保留父状态（不重建、不重置 vars、不调父的 enter/exit）', async () => {
  const { runtime } = await start()
  w(runtime).goto('level1')
  step(runtime)
  const p = player(runtime).id
  const spark = w(runtime).spawn('entity', { name: 'spark' })
  assert.equal(spark.scope, 'level1')
  w(runtime).vars.lvlTime = 5
  w(runtime).vars.log.length = 0
  w(runtime).emit('go')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.play')
  assert.deepEqual(w(runtime).vars.log, ['xintro1', 'play1'])
  assert.equal(w(runtime).vars.lvlTime, 5)
  assert.equal(player(runtime).id, p, '父状态的场景只是对比，实体不重建')
  assert.ok(w(runtime).get(spark.id), '归属在保留链上的 spawn 实体保留')
})

test('嵌套流程：重开本关（goto 父状态）全部重新进入；换关时旧关挂载整个删除', async () => {
  const { runtime } = await start()
  w(runtime).goto('level1')
  step(runtime)
  w(runtime).emit('go')
  step(runtime)
  const p = player(runtime).id
  w(runtime).vars.lvlTime = 7
  w(runtime).vars.log.length = 0
  w(runtime).emit('retry')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.intro')
  assert.deepEqual(w(runtime).vars.log, ['xplay1', 'exit1', 'enter1', 'intro1'], 'exit 自下而上，enter 自上而下')
  assert.equal(w(runtime).vars.lvlTime, 0, '进入时重置状态 vars')
  assert.notEqual(player(runtime).id, p, '重新进入的状态挂载重建')
  const title = w(runtime).spawn('entity', { name: 'spark' })
  w(runtime).goto('level2', { seed: 3 })
  step(runtime)
  assert.equal(w(runtime).get(title.id), undefined)
  assert.equal(w(runtime).data.mounts['game/level1'], undefined, '离开的状态挂载删除')
  assert.deepEqual(names(runtime), ['floor2:3', 'player', 'sky:level2.intro'])
  assert.deepEqual(w(runtime).flow.params, { seed: 3 }, '子状态里读得到父状态的参数')
  assert.deepEqual(w(runtime).data.flow.up, { level2: { seed: 3 } })
  w(runtime).emit('go')
  step(runtime)
  assert.deepEqual(w(runtime).flow.params, { seed: 3 }, '保留的祖先沿用原来的参数')
})

test('嵌套流程：事件从叶子往上冒泡；暂停状态只看自己的 on；名字按作用域解析到本关', async () => {
  const { runtime } = await start()
  w(runtime).goto('level1.play')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.play')
  w(runtime).emit('goal')
  step(runtime)
  assert.deepEqual(w(runtime).flow, { state: 'level1.clear', params: {}, base: 'level1.play', baseParams: {}, path: ['level1', 'level1.play', 'level1.clear'] })
  assert.ok(w(runtime).overlayActive)
  w(runtime).emit('retry')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.clear', '暂停状态不冒泡到父状态')
  w(runtime).emit('next')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level2.intro')
  w(runtime).goto('play')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level2.play', 'w.goto 从当前状态解析兄弟')
  w(runtime).emit('pause')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level2.paused')
  w(runtime).vars.log.length = 0
  w(runtime).emit('resume')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level2.play')
  assert.deepEqual(w(runtime).vars.log, [], '回到 base 是恢复，不是进入')
  assert.throws(() => w(runtime).goto('nope'), /没有状态 "nope"/)
})

test('嵌套流程：状态 controls 叠在游戏之上，轴映射为空串时屏蔽（注入的指令也屏蔽）', async () => {
  const { runtime, engine } = await start()
  assert.equal(w(runtime).controls.actions.dash, undefined)
  w(runtime).goto('level1')
  step(runtime)
  assert.equal(w(runtime).controls.axes.move, '')
  assert.equal(w(runtime).controls.actions.dash, 'leftshift')
  engine.axes.move = [1, 0]
  step(runtime, 10)
  assert.equal(player(runtime).pos[0], 0, 'intro 里不能动')
  const undo = w(runtime).setCommandSource(() => ({ axes: { move: { x: 1, y: 0 } }, down: {}, events: [] }))
  step(runtime, 5)
  assert.equal(player(runtime).pos[0], 0, '注入的指令同样屏蔽')
  undo()
  w(runtime).emit('go')
  step(runtime, 10)
  assert.equal(w(runtime).controls.axes.move, 'move')
  assert.ok(player(runtime).pos[0] > 0, 'play 里能动')
  engine.axes.move = [0, 0]
  w(runtime).goto('title')
  step(runtime)
  assert.equal(w(runtime).controls.actions.dash, undefined, '离开后撤掉')
})

test('嵌套流程：动作映射为空数组时屏蔽，对应的触屏按钮也不显示', async () => {
  const src = source()
    .replace("controls: { actions: { dash: 'leftshift' } },", "controls: { actions: { dash: 'leftshift' }, touch: { buttons: { dash: { action: 'dash', at: [-60, -60] } } } },")
    .replace("controls: { axes: { move: '' } },", "controls: { axes: { move: '' }, actions: { dash: [] } },")
  const { runtime } = await start(src)
  w(runtime).goto('level1')
  step(runtime)
  assert.deepEqual(w(runtime).controls.actions.dash, [])
  assert.deepEqual(Object.keys(w(runtime).controls.touch.buttons), [], 'intro 里 dash 按钮隐藏')
  w(runtime).emit('go')
  step(runtime)
  assert.equal(w(runtime).controls.actions.dash, 'leftshift')
  assert.deepEqual(Object.keys(w(runtime).controls.touch.buttons), ['dash'], 'play 里恢复')
})

test('嵌套流程：ui 按层叠加（游戏级、链上各状态、暂停状态）', async () => {
  const { runtime, engine } = await start()
  step(runtime)
  assert.deepEqual(texts(engine), ['总 0', '标题'])
  w(runtime).goto('level1')
  step(runtime, 2)
  assert.deepEqual(texts(engine), ['总 0', '关 1', '准备'])
  w(runtime).goto('play')
  step(runtime)
  w(runtime).emit('goal')
  step(runtime, 2)
  assert.deepEqual(texts(engine), ['总 0', '关 1', '过关'])
})

test('嵌套流程：冷重启保留子状态、参数与状态挂载', async () => {
  const { runtime, engine } = await start()
  w(runtime).goto('level2', { seed: 4 })
  step(runtime)
  w(runtime).emit('go')
  step(runtime)
  engine.axes.move = [0, 1]
  step(runtime, 10)
  engine.axes.move = [0, 0]
  const pos = [...player(runtime).pos]
  const cold = await start(source(), { state: runtime.state.exportJSON() })
  step(cold.runtime)
  assert.equal(w(cold.runtime).flow.state, 'level2.play')
  assert.deepEqual(w(cold.runtime).flow.params, { seed: 4 })
  assert.deepEqual(player(cold.runtime).pos, pos)
  assert.deepEqual(names(cold.runtime), ['floor2:4', 'player', 'sky:level2.play'])
})

test('嵌套流程：定义校验', async () => {
  const bad = async (extra, re) => {
    const ctx = await startGame(files(source(extra)))
    assert.match(JSON.stringify(ctx.runtime.failures), re)
  }
  await bad(`p: { pause: true, scene: () => null },`, /暂停状态/)
  await bad(`q: { vars: { total: 1 } },`, /与游戏或套件的变量同名/)
  await bad(`r: { states: { a: { on: { x: 'zzz' } } } },`, /zzz/)
  await bad(`s: { on: { back: '^' } },`, /只有暂停状态（pause）才能回到底下的状态/)
})

test("嵌套流程：顶层暂停状态用 '^' 回到任意 base（恢复，不重新进入），且 baseParams 保留底层合并参数", async () => {
  const menu = `menu: { pause: true, ui: () => <text>菜单</text>, on: { back: '^', quit: 'title' } },`
  const { runtime, engine } = await start(source(menu).replace("on: { goal: 'clear', pause: 'paused' }", "on: { goal: 'clear', pause: 'paused', menu: 'menu' }"))
  w(runtime).goto('level1', { seed: 7 })
  step(runtime)
  w(runtime).goto('play', { wave: 2 })
  step(runtime)
  const p = player(runtime).id
  w(runtime).vars.log.length = 0
  w(runtime).emit('menu', { reason: 'esc' })
  step(runtime, 2)
  assert.deepEqual(w(runtime).flow, {
    state: 'menu',
    params: { reason: 'esc' },
    base: 'level1.play',
    baseParams: { seed: 7, wave: 2 },
    path: ['level1', 'level1.play', 'menu'],
  })
  assert.deepEqual(texts(engine), ['总 0', '关 1', '菜单'])
  w(runtime).emit('back', { x: 1 })
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.play')
  assert.deepEqual(w(runtime).flow.params, { seed: 7, wave: 2 }, '恢复后还原底层合并参数且载荷忽略')
  assert.deepEqual(w(runtime).flow.baseParams, { seed: 7, wave: 2 })
  assert.deepEqual(w(runtime).vars.log, [], '恢复，不调 enter/exit')
  assert.equal(player(runtime).id, p, '不重建')
  assert.throws(() => w(runtime).goto('^'), /只有暂停状态激活时才能回到底下的状态/)
  w(runtime).goto('level2')
  step(runtime)
  w(runtime).goto('menu')
  step(runtime)
  assert.equal(w(runtime).flow.base, 'level2.intro')
  assert.throws(() => w(runtime).goto('^', { a: 1 }), /不能带参数/)
  w(runtime).goto('^')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level2.intro', "w.goto('^') 回到 base")
  assert.ok(!w(runtime).overlayActive)
})

test('controls.emit：按键边沿直转事件，长按不连跳，暂停态可恢复，录像不重复写派生事件且回放一致', async () => {
  const game = `import { defineGame } from '@pot/core'
export default defineGame({
  vars: { pings: 0 },
  controls: { actions: { pause: 'escape', ping: 'e' }, emit: { pause: 'pause', ping: 'ping' } },
  scene: () => <rule on="ping" do={(w) => { w.vars.pings++ }} />,
  flow: {
    start: 'play',
    states: {
      play: { on: { pause: 'paused' } },
      paused: { pause: true, controls: { emit: { pause: 'resume', ping: null } }, on: { resume: '^' } },
    },
  },
})
`
  const { runtime, engine, pot } = await startGame(files(game))
  w(runtime).startRecording()
  engine.keys.add('e')
  step(runtime, 3)
  assert.equal(w(runtime).vars.pings, 1, '按住 3 步只触发一次边沿')
  engine.keys.delete('e')
  step(runtime, 1)

  // 按住 Escape 多步：第 1 步进 paused，后续步虽然 paused 里 emit 变成 resume，因未松开不会反弹回 play
  engine.keys.add('escape')
  step(runtime, 4)
  assert.equal(w(runtime).flow.state, 'paused')
  engine.keys.add('e')
  step(runtime, 2)
  assert.equal(w(runtime).vars.pings, 1, 'paused 里 ping: null 取消了映射')
  engine.keys.delete('e')
  engine.keys.delete('escape')
  step(runtime, 1)

  // 再按一次 Escape：从暂停态直接恢复回 play
  engine.keys.add('escape')
  step(runtime, 1)
  assert.equal(w(runtime).flow.state, 'play')
  engine.keys.delete('escape')
  step(runtime, 1)

  const rec = w(runtime).stopRecording()
  assert.ok(rec.steps.every((s) => s.events.length === 0), '派生事件不写入录像 events')
  const expectedHash = pot.worldHash(w(runtime).data)

  const replayCtx = await startGame(files(game))
  const next = pot.expandScript({ steps: rec.steps.length, input: pot.compressRecording(rec.steps) })
  let stepIdx = 0
  replayCtx.runtime.root.world.setCommandSource(() => next(stepIdx++))
  step(replayCtx.runtime, rec.steps.length)
  assert.equal(replayCtx.runtime.root.world.flow.state, 'play')
  assert.equal(replayCtx.runtime.root.world.vars.pings, 1)
  assert.equal(pot.worldHash(replayCtx.runtime.root.world.data), expectedHash)
})

test('controls.mute：mute: true 一键屏蔽轴、动作、摇杆与按钮并允许显式保留指定键，离开后恢复', async () => {
  const src = source()
    .replace(
      "controls: { actions: { dash: 'leftshift' } },",
      "controls: { actions: { dash: 'leftshift', skip: 'space' }, emit: { skip: 'go' }, touch: { stick: { zone: 0.5 }, buttons: { dash: { action: 'dash', at: [-60, -60] } } } },"
    )
    .replace(
      "controls: { axes: { move: '' } },",
      "controls: { mute: true, actions: { skip: 'space' }, emit: { skip: 'go' } },"
    )
  const { runtime, engine } = await start(src)
  w(runtime).goto('level1')
  step(runtime)
  assert.equal(w(runtime).controls.axes.move, '')
  assert.deepEqual(w(runtime).controls.actions.dash, [])
  assert.equal(w(runtime).controls.touch.stick, false, 'move 被 mute 时缺省隐藏摇杆')
  assert.deepEqual(Object.keys(w(runtime).controls.touch.buttons), [], '被屏蔽动作的触屏按钮隐藏')
  assert.equal(w(runtime).controls.actions.skip, 'space', '本层显式保留的动作仍生效')

  engine.keys.add('space')
  step(runtime)
  assert.equal(w(runtime).flow.state, 'level1.play', '显式保留的 skip 动作触发 go 进 play')
  assert.equal(w(runtime).controls.axes.move, 'move')
  assert.equal(w(runtime).controls.actions.dash, 'leftshift')
  assert.deepEqual(w(runtime).controls.touch.stick, { zone: 0.5 }, '离开 mute 状态后摇杆恢复')
  assert.deepEqual(Object.keys(w(runtime).controls.touch.buttons), ['dash'], '按钮恢复')
})

test('状态挂载相对计时：非整秒步切入状态时 every 与 after 按进入该挂载的步数触发，重开状态重新计时', async () => {
  const game = `import { defineGame } from '@pot/core'
export default defineGame({
  vars: { beats: 0, done: false },
  flow: {
    start: 'title',
    states: {
      title: { on: { start: 'stage' } },
      stage: {
        vars: { localBeats: 0 },
        scene: () => <>
          <rule on="every" seconds={0.5} do={(w) => { w.vars.beats++; w.vars.localBeats++ }} />
          <rule on="after" seconds={1} do={(w) => { w.vars.done = true }} />
        </>,
        on: { retry: 'stage' },
      },
    },
  },
})
`
  const { runtime } = await startGame(files(game))
  // 在第 17 步才切入 stage（若按全局 tick % 30 算，再过 13 步就会抢跑！）
  step(runtime, 17)
  w(runtime).emit('start')
  step(runtime, 1)
  assert.equal(w(runtime).flow.state, 'stage')
  step(runtime, 29)
  assert.equal(w(runtime).vars.localBeats, 0, '进入后 29 步尚未满 0.5s，不抢跑')
  step(runtime, 1)
  assert.equal(w(runtime).vars.localBeats, 1, '进入后整满 30 步触发第一次 every(0.5s)')
  step(runtime, 20)
  assert.equal(w(runtime).vars.done, false)
  // 中途重开 stage：挂载 tick 重置，after(1s) 从头重新算 60 步
  w(runtime).emit('retry')
  step(runtime, 1)
  step(runtime, 59)
  assert.equal(w(runtime).vars.done, false, '重开后走 59 步未满 1s')
  step(runtime, 1)
  assert.equal(w(runtime).vars.done, true, '重开后满 60 步触发 after(1s)')
})

