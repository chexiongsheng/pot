/**
 * 闯关示例（004 第 23.12 节）：标题 → 三关 → 结束。
 *
 * - 每关是一个带 scene、ui、controls、vars 的状态，用 level() 模板生成同样的子状态：
 *   intro（横幅，屏蔽移动，1 秒后自动开始）、play、clear（结算）、paused（暂停菜单），这两个都是暂停状态。
 * - 子状态里的 'play'、'clear' 按作用域解析到本关的，所以三关共用一个模板。
 * - 关卡变量 lvlTime、lvlMiss 进入本关时重置；游戏变量 totalTime、totalMiss 跨关累计。
 * - 第三关换成坦克式操控：屏蔽 move 轴，改用 left/right/fwd/back 四个动作，带自己的触屏按钮。
 */
import { defineBlock, defineGame, definePrefab } from '@pot/core'
import type { FlowStateDef, PotChild } from '@pot/core'
import topdown from '@pot/kit/topdown'

/** 坦克式操控：left、right 原地转向，fwd、back 沿朝向前后走 */
const tank = defineBlock({
  name: 'tank',
  about: '坦克式操控：动作 left/right 转向，fwd/back 沿朝向前后移动',
  props: { speed: 4, turn: 120 },
  step(me, e, w) {
    const c = w.cmd(e)
    const turn = (c.down('right') ? 1 : 0) - (c.down('left') ? 1 : 0)
    const move = (c.down('fwd') ? 1 : 0) - (c.down('back') ? 1 : 0)
    if (turn) e.rot[1] = (e.rot[1] + turn * me.turn * w.dt + 360) % 360
    if (!move) return
    const a = e.rot[1] * Math.PI / 180
    e.pos[0] += Math.sin(a) * move * me.speed * w.dt
    e.pos[2] += Math.cos(a) * move * me.speed * w.dt
  },
})

const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', scale: 0.8, color: '#4fc3f7' }, trigger: { radius: 0.3 }, cameraFollow: true })
const Goal = definePrefab('goal', { tags: ['goal'], shape: { kind: 'sphere', color: '#66bb6a' }, trigger: { radius: 0.8 }, spin: true })
const Hazard = definePrefab('hazard', { tags: ['hazard'], shape: { kind: 'cube', color: '#e53935' }, trigger: { box: [0.5, 10, 0.5] } })

const Menu = (p: { title: string; children?: any }) =>
  <panel at="center" w={340} align="stretch" gap={12} pad={24}>
    <text size={34} bold align="center">{p.title}</text>
    {p.children}
  </panel>

interface LevelSpec {
  n: number
  name: string
  hint: string
  /** 下一关的状态名；最后一关为 end */
  next: string
  background: string
  ground: string
  start: [number, number, number]
  goal: [number, number, number]
  /** 本关额外的实体与规则 */
  extra?: () => PotChild
  /** 本关额外的键位（叠在游戏与关卡模板之上） */
  controls?: FlowStateDef['controls']
  /** 玩家身上的移动积木 */
  mover: Record<string, any>
}

const fmt = (t: number) => t.toFixed(1)

/** 关卡模板：一关的场景、界面、键位、变量与子状态 */
function level(L: LevelSpec): FlowStateDef {
  return {
    vars: { lvlTime: 0, lvlMiss: 0 },
    controls: { actions: { retry: 'r', pause: 'escape' }, ...L.controls },
    on: { retry: `level${L.n}` },
    scene: () => <>
      <stage background={L.background} sun={{ rot: [50, -30, 0], intensity: 1.1 }} />
      <entity key="ground" scale={3} shape={{ kind: 'plane', color: L.ground }} />
      <Player key="p" at={L.start} {...L.mover} />
      <Goal key="goal" at={L.goal} />
      {L.extra?.()}
      <rule on="touch" a={Player} b={Goal} do={(w) => {
        w.vars.totalTime = Math.round((w.vars.totalTime + w.vars.lvlTime) * 10) / 10
        w.vars.totalMiss += w.vars.lvlMiss
        w.emit('goal')
      }} />
      <rule on="every" seconds={1 / 60} do={(w) => {
        if (w.cmd().pressed('retry')) w.emit('retry')
        if (w.cmd().pressed('pause')) w.emit('pause')
      }} />
    </>,
    ui: (w) => <row at="top-left" gap={16} align="center">
      <text size={26} bold>第 {L.n} 关 · {L.name}</text>
      <text>用时 {fmt(w.vars.lvlTime)}</text>
      <text>失误 {w.vars.lvlMiss}</text>
      <text color="#ffffff88">R 重开  Esc 暂停</text>
    </row>,
    states: {
      intro: {
        vars: { introT: 0 },
        // 开场横幅期间不能动：轴映射为空串、动作映射为空数组即屏蔽（23.7）
        controls: { axes: { move: '' }, actions: { fwd: [], back: [], left: [], right: [] } },
        scene: () => <rule on="every" seconds={0.1} do={(w) => { if (++w.vars.introT >= 10) w.emit('go') }} />,
        ui: () => <Menu title={`第 ${L.n} 关`}>
          <text align="center" size={20}>{L.name}</text>
          <text align="center" color="#ffffffaa">{L.hint}</text>
        </Menu>,
        on: { go: 'play' },
      },
      play: {
        scene: () => <rule on="every" seconds={0.1} do={(w) => { w.vars.lvlTime = Math.round((w.vars.lvlTime + 0.1) * 10) / 10 }} />,
        on: { goal: 'clear', pause: 'paused' },
      },
      clear: {
        pause: true,
        ui: (w) => <Menu title="过关！">
          <text align="center">用时 {fmt(w.vars.lvlTime)} 秒，失误 {w.vars.lvlMiss} 次</text>
          <button emit="next">{L.next === 'end' ? '看结果' : '下一关'}</button>
        </Menu>,
        on: { next: L.next },
      },
      paused: {
        pause: true,
        ui: () => <Menu title="暂停">
          <button emit="resume">继续</button>
          <button emit="retry" bg="#555a66">重开本关</button>
          <button emit="quit" bg="#555a66">回标题</button>
        </Menu>,
        // '^' 回到底下的状态（本关的 play）：恢复而不是重新进入
        on: { resume: '^', retry: `level${L.n}`, quit: 'title' },
      },
    },
  }
}

/** 迷宫关的危险地砖：三排，每排留一个缺口 */
const ROWS: [number, number][] = [[-2, 2], [1, -4], [4, 4]]
const tiles = ROWS.flatMap(([z, gap]) => [-6, -4, -2, 0, 2, 4, 6].filter((x) => x !== gap).map((x) => [x, z] as const))

export default defineGame({
  kits: [topdown],
  blocks: [tank],
  vars: { totalTime: 0, totalMiss: 0 },
  // 常驻层：游戏级 stage 在标题、结束这些没有场景的状态里生效；进了关卡由关卡的 stage 覆盖
  scene: () => <stage background="#1e2230" camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />,
  ui: (w) => w.flow.path.some((p) => p.startsWith('level'))
    ? <text at="top-right" color="#ffffffaa">累计 {fmt(w.vars.totalTime)} 秒 · 失误 {w.vars.totalMiss}</text>
    : null,
  flow: {
    start: 'title',
    states: {
      title: {
        enter: (w) => { w.vars.totalTime = 0; w.vars.totalMiss = 0 },
        ui: () => <Menu title="三关挑战">
          <text align="center" color="#ffffffaa">走到绿色的球就过关</text>
          <button emit="start">开始</button>
          <row gap={8} justify="center">
            <button emit="l2" bg="#555a66">第 2 关</button>
            <button emit="l3" bg="#555a66">第 3 关</button>
          </row>
        </Menu>,
        on: { start: 'level1', l2: 'level2', l3: 'level3' },
      },
      level1: level({
        n: 1, name: '草地', hint: 'WASD 移动', next: 'level2',
        background: '#87b5e0', ground: '#4a7a3a', start: [0, 0.5, -4], goal: [0, 0.5, 4],
        mover: { moveTopdown: true },
      }),
      level2: level({
        n: 2, name: '雷区', hint: '踩到红砖回起点、失误加一', next: 'level3',
        background: '#2b1d24', ground: '#3a3a40', start: [0, 0.5, -5], goal: [0, 0.5, 6.5],
        mover: { moveTopdown: true },
        extra: () => <>
          {tiles.map(([x, z]) => <Hazard key={`${x},${z}`} at={[x, 0.05, z]} scale={[1.9, 0.1, 0.9]} />)}
          <rule on="touch" a={Player} b={Hazard} do={(w, p) => {
            p.pos = [0, 0.5, -5]
            w.vars.lvlMiss++
          }} />
        </>,
      }),
      level3: level({
        n: 3, name: '坦克', hint: 'A/D 转向，W/S 前后（触屏用按钮）', next: 'end',
        background: '#d9c9a3', ground: '#a08a5a', start: [-4, 0.5, -4], goal: [4, 0.5, 4],
        mover: { tank: true },
        // 换一套控制：屏蔽 move 轴与摇杆，用四个动作和屏幕按钮
        controls: {
          axes: { move: '' },
          actions: { left: ['a', 'leftarrow'], right: ['d', 'rightarrow'], fwd: ['w', 'uparrow'], back: ['s', 'downarrow'], retry: 'r', pause: 'escape' },
          touch: {
            show: 'always',
            stick: false,
            buttons: {
              left: { action: 'left', label: '左转', at: [60, -80] },
              right: { action: 'right', label: '右转', at: [140, -80] },
              fwd: { action: 'fwd', label: '前进', at: [-80, -150] },
              back: { action: 'back', label: '后退', at: [-80, -70] },
            },
          },
        },
      }),
      end: {
        ui: (w) => <Menu title="通关！">
          <text align="center">总用时 {fmt(w.vars.totalTime)} 秒，总失误 {w.vars.totalMiss} 次</text>
          <button emit="again">回标题</button>
        </Menu>,
        on: { again: 'title' },
      },
    },
  },
})
