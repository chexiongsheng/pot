/**
 * 房间对战示例（004 第 23.12 节）：标题 → 大厅（选地图、房间）→ 对局 → 记分板 → 回房间或再来一局。
 *
 * - 对应 CS 这类“先选图开房间，开始后进入那张图”的组织方式：
 *   lobby 是父状态（顶栏常驻），子状态 maps、room 只换界面；
 *   match 以参数接收地图名与 bot 数（goto('match', { map, bots })），场景按参数从 data/maps.json 搭；
 *   对局内 warmup（倒计时、屏蔽移动）→ live（先摸到旗子的赢）→ over（记分板，暂停状态）；
 *   paused 是顶层的暂停状态，resume 用 '^' 回到底下的状态。
 * - 选过的地图、bot 数和战绩存在游戏级 vars 里（相当于 UE 的 GameInstance），切状态不丢；
 *   状态 vars（warmup 的倒计时）进入时重置。
 * - 本示例不追求可玩性：bot 只会直线走向旗子，墙只是布景。
 */
import { defineBlock, defineGame, definePrefab } from '@pot/core'
import topdown from '@pot/kit/topdown'

interface MapDef {
  name: string
  background: string
  ground: string
  wall: string
  spawn: [number, number, number]
  flag: [number, number, number]
  /** [x, z, 宽, 深] */
  walls: [number, number, number, number][]
}

/** 地图表；界面每帧都要读，缓存一份 */
let MAPS: Record<string, MapDef> | undefined
const maps = (data: { load(path: string): any }): Record<string, MapDef> => (MAPS ??= data.load('maps.json'))

/** bot：只在对局进行中直线走向旗子 */
const botRun = defineBlock({
  name: 'botRun',
  about: 'bot 在 match.live 时直线走向旗子',
  props: { speed: 1.5 },
  step(me, e, w) {
    if (!w.flow.path.includes('match.live')) return
    const flag = w.query('flag')[0]
    if (!flag) return
    const dx = flag.pos[0] - e.pos[0]
    const dz = flag.pos[2] - e.pos[2]
    const d = Math.hypot(dx, dz)
    if (d < 0.01) return
    const s = Math.min(d, me.speed * w.dt) / d
    e.pos[0] += dx * s
    e.pos[2] += dz * s
  },
})

const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', scale: 0.8, color: '#4fc3f7' }, trigger: { radius: 0.3 }, moveTopdown: true, cameraFollow: true })
const Bot = definePrefab('bot', { tags: ['bot'], shape: { kind: 'cube', scale: 0.7, color: '#ef5350' }, trigger: { radius: 0.3 }, botRun: true })
const Flag = definePrefab('flag', { tags: ['flag'], shape: { kind: 'cylinder', scale: [0.3, 1.5, 0.3], color: '#ffd54f' }, trigger: { radius: 0.6 } })

const Menu = (p: { title: string; children?: any }) =>
  <panel at="center" w={360} align="stretch" gap={12} pad={24}>
    <text size={32} bold align="center">{p.title}</text>
    {p.children}
  </panel>

const GREY = '#555a66'
const BLUE = '#3b82f6'

export default defineGame({
  kits: [topdown],
  blocks: [botRun],
  // 跨状态保留的选择与战绩（GameInstance）
  vars: { map: 'dust', bots: 2, winner: '', wins: 0, played: 0 },
  controls: { actions: { pause: 'escape' } },
  // 常驻层：菜单状态没有场景，用这个 stage；对局里由地图的 stage 覆盖
  scene: () => <stage background="#1e2230" camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />,
  flow: {
    start: 'title',
    states: {
      title: {
        ui: (w) => <Menu title="插旗对战">
          <text align="center" color="#ffffffaa">先摸到旗子的赢</text>
          <button emit="start">进入大厅</button>
          <button emit="quick" payload={{ map: w.vars.map, bots: w.vars.bots }} bg={GREY}>快速开始（上次的设置）</button>
        </Menu>,
        on: { start: 'lobby', quick: 'match' },
      },

      // 大厅：父状态的顶栏在两个子状态里都在，切子状态不重建
      lobby: {
        start: 'maps',
        scene: () => <>
          <rule on="pick" do={(w, p: { map: string }) => { w.vars.map = p.map }} />
          <rule on="addBot" do={(w, p: { d: number }) => { w.vars.bots = Math.max(0, Math.min(5, w.vars.bots + p.d)) }} />
        </>,
        ui: (w, ui) => <row at="top-left" gap={16} align="center">
          <text size={24} bold>大厅</text>
          <text>地图 {maps(ui.data)[w.vars.map]?.name}</text>
          <text>bot {w.vars.bots}</text>
          <text color="#ffffffaa">战绩 {w.vars.wins}/{w.vars.played}</text>
        </row>,
        on: { back: 'title' },
        states: {
          maps: {
            ui: (w, ui) => <Menu title="选择地图">
              {Object.entries(maps(ui.data)).map(([id, m]) =>
                <button key={id} emit="pick" payload={{ map: id }} bg={id === w.vars.map ? BLUE : GREY}>{m.name}</button>)}
              <row gap={8} justify="center">
                <button emit="back" bg={GREY}>返回</button>
                <button emit="next">下一步</button>
              </row>
            </Menu>,
            on: { next: 'room' },
          },
          room: {
            ui: (w, ui) => <Menu title="房间">
              <text align="center">地图：{maps(ui.data)[w.vars.map]?.name}</text>
              <row gap={8} justify="center" align="center">
                <button emit="addBot" payload={{ d: -1 }} bg={GREY}>-</button>
                <text>bot × {w.vars.bots}</text>
                <button emit="addBot" payload={{ d: 1 }} bg={GREY}>+</button>
              </row>
              <button emit="start" payload={{ map: w.vars.map, bots: w.vars.bots }}>开始</button>
              <button emit="maps" bg={GREY}>换地图</button>
            </Menu>,
            // start 从 lobby.room 往外解析到顶层的 match，载荷成为 match 的参数
            on: { start: 'match', maps: 'maps' },
          },
        },
      },

      // 对局：参数 map、bots；pot check 不带参数求值，所以都有缺省值
      match: {
        start: 'warmup',
        enter: (w) => {
          const p = w.flow.params
          if (typeof p.map === 'string') w.vars.map = p.map
          if (typeof p.bots === 'number') w.vars.bots = p.bots
          w.vars.winner = ''
        },
        scene: (s) => {
          const all = maps(s.data)
          const m = all[s.params.map] ?? all.dust
          const bots: number = s.params.bots ?? 2
          const [sx, sy, sz] = m.spawn
          return <>
            <stage background={m.background} sun={{ rot: [50, -30, 0], intensity: 1.1 }} />
            <entity key="ground" scale={3} shape={{ kind: 'plane', color: m.ground }} />
            {m.walls.map(([x, z, wd, dp], i) =>
              <entity key={`wall${i}`} at={[x, 0.75, z]} scale={[wd, 1.5, dp]} shape={{ kind: 'cube', color: m.wall }} />)}
            <Flag key="flag" at={m.flag} />
            <Player key="p" at={m.spawn} />
            {Array.from({ length: bots }, (_, i) =>
              <Bot key={`bot${i}`} at={[sx + (i % 2 ? -1 : 1) * 1.2 * (Math.floor(i / 2) + 1), sy, sz]} />)}
          </>
        },
        ui: (w, ui) => <row at="top-left" gap={16} align="center">
          <text size={24} bold>{maps(ui.data)[w.vars.map]?.name}</text>
          <text>bot × {w.vars.bots}</text>
          <text color="#ffffffaa">Esc 暂停</text>
        </row>,
        states: {
          warmup: {
            vars: { count: 3 },
            controls: { axes: { move: '' } },
            scene: () => <rule on="every" seconds={1} do={(w) => { if (--w.vars.count <= 0) w.emit('go') }} />,
            ui: (w) => <text at="center" size={64} bold>{w.vars.count}</text>,
            on: { go: 'live' },
          },
          live: {
            scene: () => <>
              <rule on="touch" a={Player} b={Flag} do={(w) => { w.vars.winner = 'you'; w.vars.wins++; w.vars.played++; w.emit('finish') }} />
              <rule on="touch" a={Bot} b={Flag} do={(w) => { if (w.vars.winner) return; w.vars.winner = 'bot'; w.vars.played++; w.emit('finish') }} />
              <rule on="every" seconds={1 / 60} do={(w) => { if (w.cmd().pressed('pause')) w.emit('pause') }} />
            </>,
            on: { finish: 'over', pause: 'paused' },
          },
          over: {
            pause: true,
            ui: (w) => <Menu title={w.vars.winner === 'you' ? '你赢了！' : 'bot 先到了'}>
              <text align="center">战绩 {w.vars.wins} 胜 / {w.vars.played} 局</text>
              <button emit="rematch" payload={{ map: w.vars.map, bots: w.vars.bots }}>再来一局</button>
              <button emit="room" bg={GREY}>回房间</button>
            </Menu>,
            // 暂停状态的 w.flow.params 是它自己的，所以“再来一局”的参数从游戏级 vars 取
            on: { rematch: 'match', room: 'lobby.room' },
          },
        },
      },

      // 暂停放在顶层：match.live 的 pause 往外解析到这里；'^' 回到底下的状态（match.live），是恢复而不是重新进入
      paused: {
        pause: true,
        ui: () => <Menu title="暂停">
          <button emit="resume">继续</button>
          <button emit="leave" bg={GREY}>退出到房间</button>
        </Menu>,
        on: { resume: '^', leave: 'lobby.room' },
      },
    },
  },
})
