/**
 * WorldService（ctx.world）：实体数据、挂载与对比、固定步调度、事件与规则、指令、触发检测、流程。
 * 见 004 第 15.5 至 15.9 节、16.2 节。表现（15.10）在 view.ts，由这里的 update 驱动。
 *
 * - 持久数据只放 state 的 'world' 条目，每次进入 fixed-update / update 都重新 get，不跨帧缓存引用。
 * - 内存表（规则、事件队列、上一步变换、指令）丢了可以重建。
 * - 服务方法里 this.ctx 是调用方的 ctx（cordis 4），挂载与 w.on 据此随调用单元回收；
 *   服务自己创建的东西一律用构造时的 _root，避免被单元回收。
 */
import { Context, Service } from 'cordis'
import { unitOf } from '../units'
import { makeNode } from './node'
import type { PotChild, Prefab, SourcePos } from './node'
import { Registry, clone, isPlainObject, merge } from './registry'
import type { BlockDef } from './registry'
import { evaluate } from './tree'
import type { EntitySpec, RuleSpec, StageSpec, TreeResult } from './tree'
import { applyPatches, mergePatches, treeView } from './inspect'
import type { BlockDataOf, VarsOf } from './types'
import { BodyTable, bodyCollider, bodyEntry, overlappingPairs } from './collide'
import type { BodyEntry, Collider, Mover, MoveOptions, MoveResult, OverlapShape } from './collide'
import { WorldView } from './view'
import { BUILTIN_BLOCKS } from './blocks'
import { BUILTIN_PREFABS } from './prefabs'
import { NativeBlocks } from './native'
import type { NativeMode } from './native'
import { verifyNative } from './verify'
import type { VerifyOptions, VerifyResult } from './verify'
import type { Host, Vec3 } from '../host'
import type { TouchControls } from '../touch'
import { BACK, chainOf, descend, indexFlow, initialFlow, resolveState } from './flow'
import type { FlowData, FlowDef, FlowIndex } from './flow'
import { checkControls, foldControls } from './controls'

declare module 'cordis' {
  interface Context {
    world: WorldService
  }
}

/** cordis 4 追踪代理上取原对象的键（symbols.original） */
import { raw } from '../proxy'

export { ORIGINAL, raw } from '../proxy'

/**
 * 纯读的热点方法（query、matches 等）内部改用原对象。经 ctx.world 拿到的是追踪代理，方法里的 this 也是代理：
 * 每访问一次方法或 getter 都要 ctx.extend 一个 shadow 再包一层 Proxy（约 10µs）。query 对每个实体调 matches、chain，
 * saltline 的 582 个实体一次就要 6.6ms，改用原对象后 0.06ms（004 第 22.5 节）。
 * 只用于不看调用方 ctx 的方法；on、mount 等要随调用单元回收的方法仍走代理。
 */

export interface EntityData {
  id: number
  prefab: string
  /** 所属挂载 id；w.spawn 生成的为 null */
  mount: string | null
  path: string | null
  name?: string
  tags: string[]
  pos: Vec3
  rot: Vec3
  scale: Vec3
  /** 每个积木一个对象：属性与状态放在一起（me） */
  b: BlockDataOf
  /** w.spawn 的覆盖参数，用于重建 */
  spawn?: Record<string, any>
  /** w.spawn 时状态链上最深的、带 scene 的状态（23.6）；离开它时删除 */
  scope?: string
}

export interface MountRecord {
  id: number
  dead: boolean
  /** 上次应用的 EntitySpec 规范化 JSON */
  last: string
  /** 进入新的流程状态时保留（标签上的 keep） */
  keep?: true
}

export interface MountData {
  keys: Record<string, MountRecord>
  /** 首次挂载或流程重进时的起始模拟步（为 0 时省略以保持初始哈希不变） */
  tick?: number
}

export interface WorldData {
  nextId: number
  /** 已执行的模拟步数 */
  tick: number
  /** w.rand 的 uint32 状态 */
  seed: number
  vars: Record<string, any>
  entities: Record<string, EntityData>
  mounts: Record<string, MountData>
  /** 正在重叠的实体对，键为 '小id:大id' */
  contacts: Record<string, true>
  /** 流程状态（16.2）；没有设置过 flow 时不存在 */
  flow?: FlowData
}

export type SpawnProps = Record<string, any> & { at?: number[]; rot?: number[]; scale?: number | number[]; name?: string; tags?: string[] }
export type Handler = (w: World, ...args: any[]) => any

/** w.move 的选项：dt 缺省为 w.dt */
export type WorldMoveOptions = MoveOptions
/** w.raycast、w.overlap 的选项：layers 省略时为全部层；ignore 为要跳过的实体或 id；solid 为 true 时只看 solid 的碰撞体 */
export interface QueryOptions {
  layers?: string[]
  ignore?: EntityData | number | null
  solid?: boolean
}
export interface RayHit {
  point: [number, number, number]
  normal: [number, number, number]
  dist: number
  entity: EntityData
}

export interface Cmd {
  axis(name: string): { x: number; y: number }
  down(action: string): boolean
  /** 本步刚按下 */
  pressed(action: string): boolean
}

/** 一步的指令（16.10）：轴、按下的动作、界面事件。录制与 pot test 都用这个形状 */
export interface StepCommand {
  axes: Record<string, { x: number; y: number }>
  down: Record<string, boolean>
  events: { name: string; payload?: any }[]
}

/** 接管第 1 步的指令采样：每个固定步调用一次（暂停状态下也调用），tick 为当前 World 的步数；返回 null 时照常从 ctx.input 采样 */
export type CommandSource = (tick: number) => StepCommand | null

export interface Controls {
  /** 指令轴名到 ctx.input.axis 的名字 */
  axes?: Record<string, string>
  /** 动作名到键（任一按住即为按下） */
  actions?: Record<string, string | string[]>
  /** 动作按下边沿直接触发的自定义模拟事件名；'' 或 null 取消上层继承的映射 */
  emit?: Record<string, string | null>
  /** 屏蔽继承的输入：true 屏蔽全部轴与动作（及缺省摇杆），字符串数组按名字屏蔽轴或动作；本层显式项仍生效 */
  mute?: boolean | string[]
  /** 触屏布局：摇杆、视角拖动与屏幕按钮（6.6）；按钮的 action 按 actions 换成键 */
  touch?: TouchControls | null
}

export interface ResolvedControls {
  axes: Record<string, string>
  actions: Record<string, string | string[]>
  emit: Record<string, string>
  touch: TouchControls | null
}

export const DEFAULT_CONTROLS: ResolvedControls = {
  axes: { move: 'move', look: 'look' },
  actions: { jump: ['space'], fire: ['mouse0'] },
  emit: {},
  touch: null,
}

export const DEFAULT_SEED = 0x2f6b9d31
/** 增量类输入源（本帧的增量，如鼠标移动）：按帧累积，每帧只交给第一个固定步（17.5） */
export const DELTA_INPUTS = new Set(['look'])
/** 第 6、7 步（事件、延迟销毁）最多循环的轮数 */
export const MAX_EVENT_ROUNDS = 8

interface QueuedEvent {
  name: string
  args: any[]
}

interface HandlerEntry {
  event: string
  filter?: string
  fn: Handler
}

interface MountInfo {
  unit: string
  token: object
  /** 挂载时调用方的 fiber：同一 fiber 重复挂载不再注册回收 */
  fiber: unknown
}

interface FlowOwner {
  unit: string
  token: object
  def: FlowDef<any>
  index: FlowIndex
}

interface GotoRequest {
  name: string
  params: Record<string, any> | undefined
  /** 经 '^' 从暂停状态恢复到底下的 base */
  resume?: boolean
  /** 不论进入暂停状态还是恢复，一律按“进入”处理 */
  force?: boolean
}

function initData(): WorldData {
  return { nextId: 1, tick: 0, seed: DEFAULT_SEED, vars: {}, entities: {}, mounts: {}, contacts: {} }
}

/** EntitySpec 中参与对比的部分（规范化后 JSON 化存进 last） */
function normalize(spec: EntitySpec) {
  return { prefab: spec.prefab, at: spec.at, rot: spec.rot, scale: spec.scale, name: spec.name ?? null, tags: spec.tags, blocks: spec.blocks }
}

const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)

/** 链上前 n 层的参数合并（23.10）：上层在前，下层覆盖同名键 */
function mergedParams(f: FlowData, n: number): Record<string, any> {
  const chain = chainOf(f.base)
  const out: Record<string, any> = {}
  for (let i = 0; i < n && i < chain.length; i++) Object.assign(out, chain[i] === f.base ? f.baseParams : f.up?.[chain[i]])
  return out
}

/**
 * 积木钩子、规则、事件处理器、flow 的 enter、游戏界面拿到的 w（004 第 19.3 节 F）。
 * 只列游戏与套件该用的能力；挂载、流程定义、录制、补丁、原生调度等框架内部能力不在这里，要用时经 ctx.world（WorldService）。
 */
export interface World {
  /** 固定步长（秒） */
  readonly dt: number
  /** 已执行的模拟步数 */
  readonly tick: number
  /** tick * dt */
  readonly time: number
  readonly vars: VarsOf
  /** 当前流程状态；没有 flow 时 state 为 play。params 为当前状态参数（暂停状态时为它自己的），baseParams 始终为底层 base 链上合并的参数。path 为当前链（从顶层到 base，暂停状态激活时末尾加上它） */
  readonly flow: { state: string; params: Record<string, any>; base: string; baseParams: Record<string, any>; path: string[] }
  /** 当前处于暂停状态（如暂停） */
  readonly overlayActive: boolean
  /** 积木与预制体登记表 */
  readonly registry: Registry
  /** 上一步的变换（插值用） */
  readonly prev: ReadonlyMap<number, { pos: Vec3; rot: Vec3 }>
  /** 部件登记（表现层） */
  readonly view: Pick<WorldView, 'bindPart' | 'unbindPart' | 'partOf'>
  /**
   * 表现层或辅助逻辑按 World 实例存取跨帧本地状态（不进存档与录像、跨热重载保留、不受服务代理包装影响）。
   * 给了 init 时若尚无值则调用 init() 存入并返回；未给 init 时只读（不存在返回 undefined）。
   */
  local<T>(key: string | symbol, init: () => T): T
  local<T = any>(key: string | symbol): T | undefined
  /** 本步指令：按键、轴 */
  cmd(e?: EntityData): Cmd
  /** 确定性随机数：无参数时为 [0, 1)，否则为 [min, max) */
  rand(): number
  rand(min: number, max: number): number
  spawn(prefab: string | Prefab, props?: SpawnProps): EntityData
  destroy(target: EntityData | number): void
  get(id: number): EntityData | undefined
  matches(e: EntityData, filter?: string): boolean
  query(filter?: string): EntityData[]
  count(filter?: string): number
  move(e: EntityData, mover: Mover, options?: WorldMoveOptions): MoveResult
  raycast(from: readonly number[], dir: readonly number[], maxDist?: number, options?: QueryOptions): RayHit | null
  overlap(shape: OverlapShape, at: readonly number[], options?: QueryOptions): EntityData[]
  on(event: string, filter: string | Handler, fn?: Handler): () => void
  emit(name: string, payload?: any): void
  emitUI(name: string, payload?: any): void
  goto(name: string, params?: Record<string, any>): void
}

export class WorldService extends Service implements World {
  /** audio、gfx、data 给积木的 view 用（表现层要放音效、建材质、读资源）；它们都在 world 之前装好 */
  static inject = ['clock', 'state', 'input', 'scene', 'ui', 'audio', 'gfx', 'data']
  readonly registry = new Registry()
  /** 表现（15.10） */
  readonly view: WorldView
  /** 构造时的 ctx：服务自己的东西挂在这里 */
  private _root: Context
  private _controls: ResolvedControls = DEFAULT_CONTROLS
  /** 挂载 id → 当前挂着它的单元（脱离后删除） */
  private _attached = new Map<string, MountInfo>()
  /** 已脱离、等待清扫的挂载 id */
  private _detached = new Set<string>()
  /** 本次运行里挂载过的 id（冷重启清扫用） */
  private _mountedThisRun = new Set<string>()
  /** 流程重进刚重置过、待下次 _applyMount 刷新起始 tick 的挂载 id */
  private _resetMounts = new Set<string>()
  private _coldChecked = false
  /** 挂载 id → 规则表（按挂载先后，每次挂载整体替换） */
  private _rules = new Map<string, RuleSpec[]>()
  private _handlers: HandlerEntry[] = []
  private _queue: QueuedEvent[] = []
  private _pending: number[] = []
  private _pendingSet = new Set<number>()
  /** 上一步的变换（插值用）：id → { pos, rot } */
  readonly prev = new Map<number, { pos: Vec3; rot: Vec3 }>()
  /** 每走一次固定步（含暂停状态的步）加一：prev 换过一次。表现层据此判断本帧是否跨了步（006 第 4 节） */
  stepSerial = 0
  /** 每次非恢复的流程切换加一：表现层据此把当前 <stage> 的相机复位 */
  flowSerial = 0
  /** 跨帧本地状态槽（不进存档、跨热重载保留） */
  private _locals = new Map<string | symbol, any>()
  private _axes: Record<string, { x: number; y: number }> = {}
  private _down: Record<string, boolean> = {}
  private _prevDown: Record<string, boolean> = {}
  /** 增量输入源 → 没有固定步的帧里累积的增量 */
  private _deltaAcc: Record<string, { x: number; y: number }> = {}
  /** 最近一次采样增量输入的 clock.frame */
  private _deltaFrame = -1
  private _chains = new Map<string, string[]>()
  private _chainVersion = -1
  private _reported = new Set<string>()
  private _stepping = false
  /** 当前 stage（由挂载给出，最后一个带 stage 的挂载生效） */
  private _stages = new Map<string, StageSpec>()
  /** 实体 id → 积木属性被挂载对比改过的次数（表现据此重做 enter；内存表，丢了只会多重建一次） */
  private _revs = new Map<number, number>()
  /** 当前流程定义及其所属单元 */
  private _flowOwner: FlowOwner | null = null
  /** 待应用的流程切换 */
  private _goto: GotoRequest | null = null
  /** 进入流程状态后调用的钩子（defineGame 用它重建场景） */
  private _enterHooks: (() => void)[] = []
  /** 界面事件：等下一步采样时进入指令 */
  private _uiEvents: QueuedEvent[] = []
  /** 本步指令里的事件（第 6 步分发） */
  private _cmdEvents: QueuedEvent[] = []
  /** 有焦点控件的单元：非空时不采样键盘与轴 */
  private _captures = new Set<string>()
  /** 挂载 id → 最近一次挂载的树与覆盖层（运行期补丁重新求值用） */
  private _inputs = new Map<string, { tree: PotChild; overrides?: Record<string, any> }>()
  /** 挂载 id → 最近一次求值结果（树视图用） */
  private _results = new Map<string, TreeResult>()
  /** 挂载 id → 运行期补丁（pot world set），只在内存里 */
  private _patches = new Map<string, Record<string, any>>()
  /** 指令源（pot test）；不设时从 ctx.input 采样 */
  private _source: CommandSource | null = null
  /** 录制：每一步的指令 */
  private _recording: { start: number; steps: StepCommand[] } | null = null
  /** 碰撞表（17.4）：不进 World 数据，按需刷新 */
  private _bodies = new BodyTable()
  /** 实体增删、挂载对比改动时加一，碰撞表据此在同一步内也刷新 */
  private _bodyVer = 0
  private _bodySync: { tick: number; ver: number; data: WorldData | null } = { tick: -1, ver: -1, data: null }

  /** 原生积木（18.4、18.5） */
  private _native: NativeBlocks
  /** 碰撞层名到位号（18.3 的 layers、18.6 的碰撞体缓冲区），最多 32 层 */
  private _layerBits = new Map<string, number>()

  constructor(ctx: Context, private _host?: Host) {
    super(ctx, 'world')
    this._root = ctx
    // state、clock 是 init 时在根上装一次的核心服务，本运行时内不会换（冷重启整个重建）；存原对象，步外的 w.data、w.dt 不再每次经上下文代理解析服务
    this._state = raw(ctx.state)
    this._clock = raw(ctx.clock)
    // 构造函数里的 this 是原始实例（cordis 的 Service 构造返回它自己）
    const self = this
    this.stepNow = () => self._step()
    this.verifyNative = (block, options = {}) => verifyNative(self, self._root.state, block, options)
    this._native = new NativeBlocks({
      registry: this.registry,
      warn: (m) => this._warnOnce(m),
      dt: () => this.dt,
      tick: () => this.data.tick,
      cmd: (e) => this.cmd(e),
      layerMask: (names) => this.layerMask(names),
      syncBodies: () => this._syncNativeBodies(),
    }, _host)
    // 官方积木与预制件垫在栈底，游戏的同名登记覆盖它们
    for (const block of BUILTIN_BLOCKS) this.registry.addBlock(block, 'system')
    for (const prefab of BUILTIN_PREFABS) this.registry.addPrefab(prefab, 'system')
    // 构造时 define 一次占住归属（host）；冷重启的 importJSON 会整个替换，之后一律 get
    ctx.state.define<WorldData>('world', { init: initData })
    ctx.on('fixed-update', () => this._step())
    this.view = new WorldView(this, ctx, (what, fn) => this._guard(what, undefined, fn))
    ctx.on('update', () => {
      this._accumulateDeltas()
      this._sweep()
      this.view.frame()
    })
  }

  /**
   * 模拟步内的缓存（18.14 第 7 步）：步内 World 数据与步长不会变，`w.data`、`w.dt` 不再每次经 cordis 的上下文代理取 state、clock
   * （每次取都要几微秒，w.move 一次要取好几回）。步外（界面、热重载、verify 换数据）照旧每次重新取
   */
  private _stepData: WorldData | null = null
  private _stepDt = 0
  private _state: Context['state']
  private _clock: Context['clock']

  /** 当前的 World 数据（步外每次重新 get，不缓存数据本身：state.restore、importJSON 会整个替换） */
  get data(): WorldData {
    const self = raw(this)
    if (self._stepData) return self._stepData
    const state = self._state
    let data = state.get<WorldData>('world')
    if (!data) {
      state.set('world', initData())
      data = state.get<WorldData>('world')!
    }
    return data
  }

  get dt() {
    const self = raw(this)
    return self._stepData ? self._stepDt : self._clock.fixedStep
  }

  get tick() {
    return raw(this).data.tick
  }

  get time() {
    const self = raw(this)
    return self.data.tick * self.dt
  }

  get vars(): VarsOf {
    return raw(this).data.vars as any
  }

  local<T>(key: string | symbol, init: () => T): T
  local<T = any>(key: string | symbol): T | undefined
  local<T>(key: string | symbol, init?: () => T): T | undefined {
    const map = raw(this)._locals
    if (map.has(key)) return map.get(key)
    if (!init) return undefined
    const val = init()
    map.set(key, val)
    return val
  }

  /** 挂载 id 对应的单元（展示用）；w.spawn 生成的实体没有挂载，记为 (world) */
  unitOfMount(mount: string | null): string {
    if (mount === null) return '(world)'
    return this._attached.get(mount)?.unit ?? mount
  }

  /** 当前链上最深的、给了 stage 的状态挂载 id（23.6）；没有时为 null */
  private _stateStageId(): string | null {
    const owner = this._flowOwner
    const f = this.data.flow
    if (!owner || !f || !this._stages.size) return null
    const chain = chainOf(f.base)
    for (let i = chain.length - 1; i >= 0; i--) {
      const id = `${owner.unit}/${chain[i]}`
      if (this._stages.has(id)) return id
    }
    return null
  }

  /** 当前生效的 stage 所在的挂载 id；没有时为 null */
  get stageId(): string | null {
    const id = this._stateStageId()
    if (id !== null) return id
    let last: string | null = null
    for (const k of this._stages.keys()) last = k
    return last
  }

  /** 当前生效的 stage 来自哪个单元（展示用） */
  get stageUnit(): string {
    const id = this.stageId
    return id === null ? '(world)' : this.unitOfMount(id)
  }

  /** 当前生效的 stage：优先当前链上最深的状态挂载给的，否则多个挂载都给了时取最后挂载的 */
  get stage(): StageSpec | null {
    const id = this.stageId
    return id === null ? null : this._stages.get(id) ?? null
  }

  /** 当前生效的指令映射：游戏设的一层叠上当前链上各状态的 controls（23.7） */
  get controls(): ResolvedControls {
    this._syncControls()
    return this._controls
  }

  /** 游戏设的那层（setControls 的参数；没设过为 undefined） */
  get controlsBase(): Controls | undefined {
    return this._controlsBase
  }

  /** 设置指令映射（defineGame 的 controls）；触屏布局交给 ctx.input */
  setControls(controls: Controls | undefined) {
    if (controls !== undefined) checkControls(controls, 'world.setControls')
    this._controlsBase = controls
    this._refreshControls(true)
  }

  private _controlsBase: Controls | undefined = undefined
  /** 上次合成时的流程状态与 base（变了就重新合成） */
  private _controlsSig = ''
  /** 上次交给 ctx.input 的动作与触屏布局 */
  private _touchSig = ''

  private _syncControls() {
    const f = this.data.flow
    const sig = f ? `${f.state}\n${f.base}` : ''
    if (sig !== this._controlsSig) this._refreshControls(false)
  }

  /** 重新合成指令映射；只在动作或触屏布局变了（或 force）时交给 ctx.input */
  private _refreshControls(force: boolean) {
    const layers: Controls[] = []
    if (this._controlsBase) layers.push(this._controlsBase)
    const owner = this._flowOwner
    const f = this.data.flow
    this._controlsSig = f ? `${f.state}\n${f.base}` : ''
    if (owner && f) {
      for (const path of chainOf(f.base)) {
        const c = owner.index.states.get(path)?.def.controls
        if (c) layers.push(c)
      }
      if (f.state !== f.base) {
        const c = owner.index.states.get(f.state)?.def.controls
        if (c) layers.push(c)
      }
    }
    const resolved = foldControls(DEFAULT_CONTROLS, layers)
    this._controls = resolved
    const sig = JSON.stringify([resolved.touch, resolved.actions])
    if (!force && sig === this._touchSig) return
    this._touchSig = sig
    this._root.input.touchControls(resolved.touch, resolved.actions)
  }

  // ---------------------------------------------------------------- 流程（16.2、23）

  /** 当前流程状态（只读快照）；没有 flow 时为 play。params 为链上各层参数合并的结果（暂停状态时为它自己的），baseParams 始终为 base 链合并参数 */
  get flow(): { state: string; params: Record<string, any>; base: string; baseParams: Record<string, any>; path: string[] } {
    const f = raw(this).data.flow ?? initialFlow()
    const chain = chainOf(f.base)
    const baseParams = f.up ? mergedParams(f, chain.length) : clone(f.baseParams)
    if (f.state !== f.base) return { state: f.state, params: f.params, base: f.base, baseParams, path: [...chain, f.state] }
    return { state: f.state, params: f.up ? clone(baseParams) : f.params, base: f.base, baseParams, path: chain }
  }

  /** scene 求值用的叶子状态、整条链合并的参数，以及链上每层（从顶层合并到该层的参数） */
  get flowScene(): { state: string; params: Record<string, any>; chain: { path: string; params: Record<string, any> }[] } {
    const owner = this._flowOwner
    if (!owner) return { state: 'play', params: {}, chain: [] }
    const f = this.data.flow ?? initialFlow(descend(owner.index, owner.index.start))
    const chain = chainOf(f.base)
    return {
      state: f.base,
      params: clone(mergedParams(f, chain.length)),
      chain: chain.map((path, i) => ({ path, params: clone(mergedParams(f, i + 1)) })),
    }
  }

  /** flow 里定义的全部状态路径（含子状态与暂停状态；没有 flow 时为空）；pot check 用它逐个求值 */
  get flowStates(): string[] {
    return this._flowOwner ? [...this._flowOwner.index.states.keys()] : []
  }

  /** 流程状态索引（defineGame 按路径找状态的 scene、ui 用）；没有 flow 时为 null */
  get flowIndex(): FlowIndex | null {
    return this._flowOwner?.index ?? null
  }

  /** 设置流程定义（defineGame 的 flow），返回撤销函数。一个 World 同时只能有一个 flow */
  setFlow(def: FlowDef<any>, unit: string): () => void {
    const owner = this._flowOwner
    if (owner && owner.unit !== unit) throw new Error(`world.setFlow：流程已由单元 "${owner.unit}" 定义，一个 World 只能有一个 flow`)
    const token = {}
    const index = indexFlow(def)
    this._flowOwner = { unit, token, def, index }
    const data = this.data
    const start = descend(index, def.start)
    const valid = (f: FlowData) => {
      const s = index.states.get(f.state)
      const b = index.states.get(f.base)
      return !!s && !!b && !b.def.pause && !b.start && (f.state === f.base || !!s.def.pause)
    }
    if (!data.flow) data.flow = initialFlow(start)
    else if (!valid(data.flow)) {
      this._root.logger('world').warn('流程状态 %s 已不在 flow 里，进入 %s', data.flow.state, start)
      data.flow = initialFlow(start)
      this._goto = { name: def.start, params: undefined, force: true }
    }
    this._refreshControls(false)
    return () => {
      if (this._flowOwner?.token !== token) return
      this._flowOwner = null
      this._refreshControls(false)
    }
  }

  /** 请求切换流程状态（名字从当前状态出发解析，23.4；暂停状态激活时 '^' 回到底下的状态）：步内调用时在本步末尾应用，否则在下一步开始时应用；一步里多次调用以最后一次为准 */
  goto(name: string, params?: Record<string, any>) {
    const owner = this._flowOwner
    if (!owner) throw new Error('w.goto：游戏没有定义 flow')
    if (name === BACK) {
      if (!this._overlay()) throw new Error("w.goto('^')：只有暂停状态激活时才能回到底下的状态")
      if (params !== undefined) throw new Error("w.goto('^') 是恢复，不能带参数")
      this._goto = { name: this.data.flow!.base, params: undefined, resume: true }
      return
    }
    const from = this.data.flow?.state
    const path = typeof name === 'string' ? resolveState(owner.index, from && owner.index.states.has(from) ? from : null, name) : null
    if (!path) throw new Error(`w.goto：没有状态 "${name}"，可用 ${[...owner.index.states.keys()].join('、')}`)
    if (params !== undefined && !isPlainObject(params)) throw new Error('w.goto 的参数必须是普通对象')
    this._goto = { name: path, params: params === undefined ? undefined : clone(params) }
  }

  /** 注册“进入流程状态后”的钩子（随调用单元回收） */
  onFlowEnter(fn: () => void): () => void {
    return this.ctx.effect(() => {
      this._enterHooks.push(fn)
      return () => {
        const i = this._enterHooks.indexOf(fn)
        if (i >= 0) this._enterHooks.splice(i, 1)
      }
    }, 'world.onFlowEnter')
  }

  /** 当前是否处于暂停状态（模拟暂停） */
  private _overlay() {
    const owner = this._flowOwner
    const f = this.data.flow
    return !!owner && !!f && !!owner.index.states.get(f.state)?.def.pause
  }

  /** 自定义事件触发的流程切换：非暂停状态从叶子往上找声明了它的状态，暂停状态只看自己（23.4） */
  private _flowEvent(name: string, payload: any) {
    const owner = this._flowOwner
    const f = this.data.flow
    if (!owner || !f) return
    const index = owner.index
    const list = index.states.get(f.state)?.def.pause ? [f.state] : chainOf(f.base).reverse()
    for (const p of list) {
      const target = index.states.get(p)?.def.on?.[name]
      if (target === undefined) continue
      if (target === BACK) {
        this._goto = { name: f.base, params: undefined, resume: true }
        return
      }
      const path = resolveState(index, p, target)
      if (path) this._goto = { name: path, params: isPlainObject(payload) ? clone(payload) : undefined }
      return
    }
  }

  private _applyGoto() {
    const req = this._goto
    if (!req) return
    this._goto = null
    const owner = this._flowOwner
    if (!owner) return
    const index = owner.index
    const data = this.data
    const cur = data.flow ?? (data.flow = initialFlow(descend(index, index.start)))
    if (req.resume) {
      if (index.states.get(cur.state)?.def.pause) {
        cur.state = cur.base
        cur.params = clone(cur.baseParams)
        this._refreshControls(false)
      }
      return
    }
    const node = index.states.get(req.name)
    if (!node) return
    if (!req.force && node.def.pause) {
      cur.state = req.name
      cur.params = req.params ?? {}
      this._refreshControls(false)
      return
    }
    // 23.5：保留新旧链公共前缀里 T 以上的层，其余离开、进入
    const leaf = descend(index, req.name)
    const oldChain = chainOf(cur.base)
    const newChain = chainOf(leaf)
    let common = 0
    while (common < oldChain.length && common < newChain.length && oldChain[common] === newChain[common]) common++
    const k = req.force ? 0 : Math.min(common, newChain.indexOf(req.name))
    const exited = oldChain.slice(k)
    const entered = newChain.slice(k)
    if (!req.force) {
      for (let i = exited.length - 1; i >= 0; i--) {
        const exit = index.states.get(exited[i])?.def.exit
        if (exit) this._guard(`flow 状态 ${exited[i]} 的 exit`, undefined, () => exit(this as any))
      }
    }
    this._enterCleanup(data, owner.unit, k, exited, entered, newChain.slice(0, k))
    const params = req.params ?? {}
    const own = leaf === req.name ? params : {}
    const next: FlowData = { state: leaf, params: own, base: leaf, baseParams: clone(own) }
    if (newChain.length > 1) {
      const up: Record<string, Record<string, any>> = {}
      for (let i = 0; i < newChain.length - 1; i++) {
        const p = newChain[i]
        up[p] = i < k ? clone(cur.up?.[p] ?? {}) : p === req.name ? clone(params) : {}
      }
      next.up = up
    }
    data.flow = next
    this.flowSerial++
    this._refreshControls(false)
    for (const p of entered) {
      const vars = index.states.get(p)!.def.vars
      if (vars) for (const key of Object.keys(vars)) data.vars[key] = clone(vars[key])
    }
    for (const hook of [...this._enterHooks]) this._guard(`进入流程状态 ${leaf} 时重建场景`, undefined, hook)
    for (const p of entered) {
      const enter = index.states.get(p)!.def.enter
      if (enter) this._guard(`flow 状态 ${p} 的 enter`, undefined, () => enter(this as any))
    }
  }

  /**
   * 进入流程状态前的清理（16.2、23.6）。k 为保留的层数，kept 为保留链。
   * - k 为 0：销毁 w.spawn 的实体与游戏挂载的实体（标了 keep 的保留，随后的重新挂载照常对比），清空接触表。
   * - k 大于 0：只销毁归属不在保留链上的 w.spawn 实体；游戏挂载不动；接触表去掉涉及已删除实体的条目。
   * - 状态挂载：重新进入的只保留 keep 记录，离开且不再进入的整个删除。
   */
  private _enterCleanup(data: WorldData, unit: string, k: number, exited: string[], entered: string[], kept: string[]) {
    for (const key of Object.keys(data.entities)) {
      const e = data.entities[key]
      if (!e || e.mount !== null) continue
      if (k === 0 || (e.scope !== undefined && !kept.includes(e.scope))) this._remove(data, e, false)
    }
    if (k === 0) this._keepOnly(data, unit)
    const again = new Set(entered)
    for (const path of new Set([...exited, ...entered])) {
      const id = `${unit}/${path}`
      if (again.has(path)) this._keepOnly(data, id)
      else this._dropMount(data, id)
    }
    if (k === 0) {
      data.contacts = {}
      return
    }
    for (const key of Object.keys(data.contacts)) {
      const [a, b] = key.split(':')
      if (!data.entities[a] || !data.entities[b]) delete data.contacts[key]
    }
  }

  /** 挂载只保留标了 keep 的记录，其余实体销毁；标记待重新记录挂载起始步 */
  private _keepOnly(data: WorldData, id: string) {
    const mount = data.mounts[id]
    if (!mount) return
    const kept: Record<string, MountRecord> = {}
    for (const [path, rec] of Object.entries(mount.keys)) {
      const e = !rec.dead && data.entities[rec.id]
      if (e && rec.keep) kept[path] = rec
      else if (e) this._remove(data, e, false)
    }
    data.mounts[id] = { keys: kept }
    this._resetMounts.add(id)
  }

  /** 整个删除一个挂载（实体、记录、规则、stage）；单元的挂载登记保留，重新进入时同一 fiber 照常挂载 */
  private _dropMount(data: WorldData, id: string) {
    const mount = data.mounts[id]
    if (mount) {
      for (const rec of Object.values(mount.keys)) {
        const e = !rec.dead && data.entities[rec.id]
        if (e) this._remove(data, e, false)
      }
      delete data.mounts[id]
    }
    this._resetMounts.delete(id)
    this._rules.delete(id)
    this._stages.delete(id)
    this._inputs.delete(id)
    this._results.delete(id)
  }

  /** w.spawn 的归属：状态链上最深的、带 scene 的状态（23.6）；没有时为 null */
  private _spawnScope(): string | null {
    const owner = this._flowOwner
    const f = this.data.flow
    if (!owner || !f) return null
    const chain = chainOf(f.base)
    for (let i = chain.length - 1; i >= 0; i--) {
      if (owner.index.states.get(chain[i])?.def.scene) return chain[i]
    }
    return null
  }

  /** 合并 vars：没有的键补初值，已有的保留 */
  mergeVars(vars: Record<string, any> | undefined) {
    if (!vars) return
    const target = this.data.vars
    for (const key of Object.keys(vars)) {
      if (!(key in target)) target[key] = clone(vars[key])
    }
  }

  // ---------------------------------------------------------------- 挂载与对比（15.6）

  /** overrides：覆盖层（按 key 路径的属性补丁，16.7），叠在求值结果上再对比 */
  mount(tree: PotChild, options: { id?: string; overrides?: Record<string, any> } = {}) {
    const unit = unitOf(this.ctx) ?? '(host)'
    const id = options.id ?? unit
    const current = this._attached.get(id)
    if (current && current.unit !== unit) {
      throw new Error(`world.mount：挂载 id "${id}" 已被单元 "${current.unit}" 使用，请换一个 id`)
    }
    const result = evaluate(tree, this.registry)
    for (const prefab of result.prefabs) {
      if (this.registry.prefab(prefab.prefab) !== prefab) this.ctx.effect(() => this.registry.addPrefab(prefab), `world.prefab(${prefab.prefab})`)
    }
    this._inputs.set(id, { tree, overrides: options.overrides })
    this._applyMount(id, result)
    this._detached.delete(id)
    this._mountedThisRun.add(id)
    const fiber = (this.ctx as any).fiber
    // 同一单元实例重复挂载（流程切换）：沿用已注册的回收
    if (current && current.fiber === fiber) return
    const token = {}
    this._attached.set(id, { unit, token, fiber })
    this.ctx.effect(() => () => {
      if (this._attached.get(id)?.token !== token) return
      this._attached.delete(id)
      this._detached.add(id)
    }, `world.mount(${id})`)
  }

  private _applyMount(id: string, result: TreeResult) {
    const input = this._inputs.get(id)
    const patches = mergePatches(input?.overrides, this._patches.get(id))
    const entities = patches ? applyPatches(result.entities, patches, this.registry, (m) => this._warnOnce(`挂载 ${id}：${m}`)) : result.entities
    for (const warning of result.warnings) this._warnOnce(warning)
    this._results.set(id, result)
    const data = this.data
    const isNew = !data.mounts[id]
    const wasReset = this._resetMounts.delete(id)
    const hadTimed = this._rules.get(id)?.some((r) => r.on === 'every' || r.on === 'after') ?? false
    const coldRestored = !isNew && !this._mountedThisRun.has(id)
    this._diff(data, id, entities)
    const mount = data.mounts[id]
    const hasTimed = result.rules.some((r) => r.on === 'every' || r.on === 'after')
    if (!hasTimed) {
      delete mount.tick
    } else if (!coldRestored && (isNew || wasReset || !hadTimed)) {
      if (data.tick > 0) mount.tick = data.tick
      else delete mount.tick
    }
    this._rules.set(id, result.rules)
    if (result.stage) this._stages.set(id, result.stage)
    else this._stages.delete(id)
  }

  private _remount(id: string) {
    const input = this._inputs.get(id)
    if (!input) return
    this._applyMount(id, evaluate(input.tree, this.registry))
  }

  private _warnOnce(message: string) {
    if (this._reported.has(message)) return
    if (this._reported.size > 1000) this._reported.clear()
    this._reported.add(message)
    this._root.logger('world').warn(message)
  }

  // ---------------------------------------------------------------- 开发工具（16.6、16.7）

  /** 树视图：给了挂载 id 只返回它的，否则按挂载 id 返回全部 */
  treeView(id?: string) {
    if (id !== undefined) {
      const result = this._results.get(id)
      if (!result) throw new Error(`没有挂载 "${id}"，现有 ${[...this._results.keys()].join('、') || '（无）'}`)
      return treeView(result)
    }
    const out: Record<string, ReturnType<typeof treeView>> = {}
    for (const [key, result] of this._results) out[key] = treeView(result)
    return out
  }

  /** World 数据的检视：tick、流程、vars、使用原生实现的积木、（筛选后的）实体 */
  inspect(filter?: string) {
    const data = this.data
    return { tick: data.tick, flow: this.flow, vars: clone(data.vars), native: this._native.activeNames(), entities: this.query(filter).map((e) => clone(e)) }
  }

  /** 原生积木的开关（18.4）：auto 有就用，off 一律用 TS */
  get native(): NativeMode {
    return this._native.mode
  }

  set native(mode: NativeMode) {
    if (mode !== 'auto' && mode !== 'off') throw new Error(`w.native 只能是 auto 或 off，收到 ${JSON.stringify(mode)}`)
    this._native.mode = mode
  }

  /** 原生积木调度器（verify 与工具用） */
  get nativeBlocks(): NativeBlocks {
    return this._native
  }

  /** 层名数组换成位掩码；null 为全部层。新层名按出现顺序分配位号，超过 32 层的告警并忽略 */
  layerMask(names: string[] | null): number {
    if (!names) return 0xffffffff
    let mask = 0
    for (const name of names) {
      const bit = this.layerBit(name)
      if (bit >= 0) mask |= 1 << bit
    }
    return mask >>> 0
  }

  /** 层名的位号；超过 32 层返回 -1 */
  layerBit(name: string): number {
    let bit = this._layerBits.get(name)
    if (bit === undefined) {
      if (this._layerBits.size >= 32) {
        this._warnOnce(`碰撞层超过 32 个，${name} 在原生积木里不参与碰撞`)
        return -1
      }
      bit = this._layerBits.size
      this._layerBits.set(name, bit)
    }
    return bit
  }

  /**
   * 立即执行一个模拟步（verify 用；平时由 fixed-update 驱动）。
   * 在构造时绑定原始实例：经 ctx.world（cordis 的代理）调用方法时 this 是代理，World 内部的每次属性访问都要过代理，慢一个数量级
   */
  readonly stepNow: () => void

  /** 当前的指令来源（录像回放、pot test、verify 设置的）；没有时为 null */
  get commandSource(): CommandSource | null {
    return this._source
  }

  /** 是否处于暂停状态（模拟不走） */
  get overlayActive(): boolean {
    return !!raw(this)._overlay()
  }

  /** 两种实现跑同一段输入并比较（18.8）；只恢复 World 数据，别的 state 不管。同 stepNow，绑定原始实例 */
  readonly verifyNative: (block: string, options?: VerifyOptions) => VerifyResult

  private _nativeBodies = { table: -1, pending: '' }

  /** 碰撞表或等待销毁的集合变了就发给原生侧（18.6）；与 TS 的 w.move 用同一时刻的碰撞表 */
  private _syncNativeBodies() {
    const table = this._table()
    const pending = [...this._pendingSet].sort((a, b) => a - b)
    const key = pending.join(',')
    const sent = this._nativeBodies
    if (sent.table === table.version && sent.pending === key) return
    this._host?.nativeBodies?.(table.exportNative((name) => this.layerBit(name), pending))
    sent.table = table.version
    sent.pending = key
  }

  /** 运行期补丁：按 key 路径叠加属性，立即重新挂载；冷重启后丢失 */
  setPatch(mount: string, path: string, patch: Record<string, any>) {
    if (!this._inputs.has(mount)) throw new Error(`没有挂载 "${mount}"，现有 ${[...this._inputs.keys()].join('、') || '（无）'}`)
    if (typeof path !== 'string' || !path) throw new Error('world set 需要 key 路径')
    if (!isPlainObject(patch)) throw new Error('world set 的补丁必须是对象，写法与标签属性相同')
    const all = this._patches.get(mount) ?? {}
    all[path] = all[path] ? merge(all[path], patch) : clone(patch)
    this._patches.set(mount, all)
    this._remount(mount)
  }

  /** 清掉运行期补丁（不给挂载 id 时清全部） */
  clearPatches(mount?: string) {
    const ids = mount === undefined ? [...this._patches.keys()] : [mount]
    for (const id of ids) {
      if (!this._patches.delete(id)) continue
      this._remount(id)
    }
  }

  /** 当前的运行期补丁 */
  patches() {
    const out: Record<string, any> = {}
    for (const [id, all] of this._patches) out[id] = clone(all)
    return out
  }

  private _diff(data: WorldData, id: string, specs: EntitySpec[]) {
    const mount = (data.mounts[id] ??= { keys: {} })
    const seen = new Set<string>()
    const inits: { e: EntityData; names: string[] }[] = []
    for (const spec of specs) {
      seen.add(spec.path)
      const last = JSON.stringify(normalize(spec))
      const rec = mount.keys[spec.path]
      if (!rec) {
        const e = this._create(data, spec, id, spec.path, true)
        mount.keys[spec.path] = spec.keep ? { id: e.id, dead: false, last, keep: true } : { id: e.id, dead: false, last }
        const names = Object.keys(e.b)
        if (names.length) inits.push({ e, names })
        continue
      }
      if (rec.dead) continue
      if (spec.keep) rec.keep = true
      else delete rec.keep
      const e = data.entities[rec.id]
      if (!e) {
        rec.dead = true
        continue
      }
      const old = JSON.parse(rec.last)
      if (old.prefab !== spec.prefab) {
        this._remove(data, e, false)
        const fresh = this._create(data, spec, id, spec.path, true)
        mount.keys[spec.path] = spec.keep ? { id: fresh.id, dead: false, last, keep: true } : { id: fresh.id, dead: false, last }
        const names = Object.keys(fresh.b)
        if (names.length) inits.push({ e: fresh, names })
        continue
      }
      if (last === rec.last) continue
      this._bodyVer++
      if (!same(old.at, spec.at)) e.pos = [...spec.at]
      if (!same(old.rot, spec.rot)) e.rot = [...spec.rot]
      if (!same(old.scale, spec.scale)) e.scale = [...spec.scale]
      if (old.name !== (spec.name ?? null)) {
        if (spec.name === undefined) delete e.name
        else e.name = spec.name
      }
      if (!same(old.tags, spec.tags)) e.tags = [...spec.tags]
      const added: string[] = []
      let changed = false
      for (const name of Object.keys(spec.blocks)) {
        const props = spec.blocks[name]
        if (!e.b[name]) {
          e.b[name] = this._blockData(name, props)
          added.push(name)
        } else if (!same(old.blocks?.[name], props)) {
          Object.assign(e.b[name], clone(props))
          changed = true
        }
      }
      if (changed) this._revs.set(e.id, (this._revs.get(e.id) ?? 0) + 1)
      for (const name of Object.keys(e.b)) {
        if (!(name in spec.blocks)) delete e.b[name]
      }
      if (added.length) inits.push({ e, names: added })
      rec.last = last
    }
    for (const path of Object.keys(mount.keys)) {
      if (seen.has(path)) continue
      const rec = mount.keys[path]
      const e = !rec.dead && data.entities[rec.id]
      if (e) this._remove(data, e, false)
      delete mount.keys[path]
    }
    for (const item of inits) {
      if (this._alive(item.e)) this._init(item.e, item.names)
    }
  }

  /** 清扫已脱离的挂载：销毁它们的实体、删除记录。fixed-update 与 update 先到的一处执行 */
  private _sweep() {
    if (!this._coldChecked) {
      this._coldChecked = true
      // 冷重启带回的、本次运行里还没挂载过的记录一律视为脱离
      for (const id of Object.keys(this.data.mounts)) {
        if (!this._mountedThisRun.has(id) && !this._attached.has(id)) this._detached.add(id)
      }
    }
    if (!this._detached.size) return
    const data = this.data
    for (const id of this._detached) {
      const mount = data.mounts[id]
      if (mount) {
        for (const rec of Object.values(mount.keys)) {
          const e = !rec.dead && data.entities[rec.id]
          if (e) this._remove(data, e, false)
        }
        delete data.mounts[id]
      }
      this._rules.delete(id)
      this._stages.delete(id)
      this._inputs.delete(id)
      this._results.delete(id)
    }
    this._detached.clear()
  }

  // ---------------------------------------------------------------- 实体

  private _blockData(name: string, props: Record<string, any>) {
    const block = this.registry.block(name)
    return { ...clone(block?.state ?? {}), ...clone(props) }
  }

  private _create(data: WorldData, spec: EntitySpec, mount: string | null, path: string | null, deferInit = false): EntityData {
    const id = data.nextId++
    const e: EntityData = {
      id, prefab: spec.prefab, mount, path, tags: [...spec.tags],
      pos: [...spec.at], rot: [...spec.rot], scale: [...spec.scale], b: {} as BlockDataOf,
    }
    if (spec.name !== undefined) e.name = spec.name
    for (const name of Object.keys(spec.blocks)) e.b[name] = this._blockData(name, spec.blocks[name])
    data.entities[id] = e
    this._bodyVer++
    if (!deferInit) this._init(e, Object.keys(e.b))
    return e
  }

  /** 按执行顺序对指定积木调用 init */
  private _init(e: EntityData, names: string[]) {
    if (!names.length) return
    for (const block of this.registry.ordered()) {
      if (!block.init || !names.includes(block.name) || !e.b[block.name]) continue
      this._guard(`积木 ${block.name}.init`, undefined, () => block.init!(e.b[block.name], e, this))
    }
  }

  /** 立即移除实体；gameplay 为真时把挂载记录标为 dead */
  private _remove(data: WorldData, e: EntityData, gameplay: boolean) {
    delete data.entities[e.id]
    this._bodyVer++
    this.prev.delete(e.id)
    this._revs.delete(e.id)
    if (this._pendingSet.delete(e.id)) this._pending = this._pending.filter((id) => id !== e.id)
    if (gameplay && e.mount !== null && e.path !== null) {
      const rec = data.mounts[e.mount]?.keys[e.path]
      if (rec && rec.id === e.id) rec.dead = true
    }
  }

  private _alive(e: EntityData | undefined): e is EntityData {
    return !!e && !this._pendingSet.has(e.id) && this.data.entities[e.id] === e
  }

  /** 实体的积木属性修订号：挂载对比改了已有积木的属性时加一，表现据此重做 view.enter */
  revision(id: number) {
    return this._revs.get(id) ?? 0
  }

  spawn(prefab: string | Prefab, props: SpawnProps = {}): EntityData {
    if (typeof prefab !== 'string' && this.registry.prefab(prefab.prefab) !== prefab) {
      // 句柄直接生成：补登记（不随单元撤销，重建要靠名字找到它）
      if (!this.registry.prefab(prefab.prefab)) this.registry.addPrefab(prefab)
    }
    if (!isPlainObject(props)) throw new Error('w.spawn 的属性必须是普通对象')
    const { key, children, ...rest } = props as any
    let saved: Record<string, any>
    try {
      saved = JSON.parse(JSON.stringify(rest))
    } catch {
      throw new Error('w.spawn 的属性必须可序列化（热重载与读档要靠它重建）')
    }
    const { entities } = evaluate(makeNode(prefab, rest, null), this.registry)
    const e = this._create(this.data, entities[0], null, null)
    e.spawn = saved
    const scope = this._spawnScope()
    if (scope !== null) e.scope = scope
    return e
  }

  /** 延迟到本步末尾销毁（不在步内调用时，到下一步末尾） */
  destroy(target: EntityData | number) {
    const id = typeof target === 'number' ? target : target?.id
    const e = this.data.entities[id]
    if (!e || this._pendingSet.has(id)) return
    this._pendingSet.add(id)
    this._pending.push(id)
  }

  get(id: number): EntityData | undefined {
    const self = raw(this)
    const e = self.data.entities[id]
    return e && !self._pendingSet.has(id) ? e : undefined
  }

  /** 预制件链上的名字（按登记表版本缓存） */
  chain(prefab: string) {
    const self = raw(this)
    if (self._chainVersion !== self.registry.version) {
      self._chains.clear()
      self._chainVersion = self.registry.version
    }
    let chain = self._chains.get(prefab)
    if (!chain) self._chains.set(prefab, chain = self.registry.chain(prefab))
    return chain
  }

  /** filter 匹配实体的标签，或它预制件链上的任一名字；省略时匹配全部 */
  matches(e: EntityData, filter?: string) {
    if (filter === undefined) return true
    return e.tags.includes(filter) || raw(this).chain(e.prefab).includes(filter)
  }

  query(filter?: string): EntityData[] {
    const self = raw(this)
    const out: EntityData[] = []
    const entities = self.data.entities
    const pending = self._pendingSet
    for (const key in entities) {
      const e = entities[key]
      if (!pending.has(e.id) && self.matches(e, filter)) out.push(e)
    }
    return out
  }

  count(filter?: string) {
    return raw(this).query(filter).length
  }

  // ---------------------------------------------------------------- 事件

  // ---------------------------------------------------------------- 碰撞（17.4）

  /** 碰撞表：每个固定步第一次查询时刷新，实体增删、挂载改动后也刷新 */
  private _table() {
    const data = this.data
    const s = this._bodySync
    if (s.tick !== data.tick || s.ver !== this._bodyVer || s.data !== data) {
      s.tick = data.tick
      s.ver = this._bodyVer
      s.data = data
      this._bodies.sync(Object.values(data.entities))
    }
    return this._bodies
  }

  private _bodyFilter(layers: string[] | undefined, skip: number | null, solidOnly: boolean) {
    if (layers !== undefined && !Array.isArray(layers)) throw new Error('layers 必须是层名数组')
    return (b: BodyEntry) => (!solidOnly || b.solid) && b.id !== skip && (!layers || layers.includes(b.layer)) && !this._pendingSet.has(b.id)
  }

  /** 运动学角色移动（saltline Collision.move 的通用版）：改 e.pos、mover.vel、mover.grounded */
  move(e: EntityData, mover: Mover, options: WorldMoveOptions = {}): MoveResult {
    if (!e || !Array.isArray(e.pos)) throw new Error('w.move 的第一个参数必须是实体')
    if (!mover || !Array.isArray(mover.vel)) throw new Error('w.move 的 mover 必须是 { vel: [x, y, z], grounded }')
    const opts = { ...options, dt: options.dt ?? this.dt }
    return this._table().move(e.pos, mover, opts, this._bodyFilter(options.layers, e.id, true))
  }

  /** 射线：最近的碰撞体，或 null；起点在碰撞体内部时忽略它 */
  raycast(from: number[], dir: number[], maxDist = Infinity, options: QueryOptions = {}): RayHit | null {
    const skip = options.ignore == null ? null : typeof options.ignore === 'number' ? options.ignore : options.ignore.id
    const hit = this._table().raycast(from, dir, maxDist, this._bodyFilter(options.layers, skip, !!options.solid))
    if (!hit) return null
    return { point: hit.point, normal: hit.normal, dist: hit.dist, entity: this.data.entities[hit.id] }
  }

  /** 与给定形状重叠的实体，按 id 升序 */
  overlap(shape: OverlapShape, at: number[], options: QueryOptions = {}): EntityData[] {
    const skip = options.ignore == null ? null : typeof options.ignore === 'number' ? options.ignore : options.ignore.id
    const ids = this._table().overlap(shape, at, this._bodyFilter(options.layers, skip, !!options.solid))
    return ids.map((id) => this.data.entities[id])
  }

  on(event: string, filter: string | Handler, fn?: Handler): () => void {
    const entry: HandlerEntry = typeof filter === 'function' ? { event, fn: filter } : { event, filter, fn: fn! }
    if (typeof entry.fn !== 'function') throw new Error('w.on 需要处理函数')
    return this.ctx.effect(() => {
      this._handlers.push(entry)
      return () => {
        const i = this._handlers.indexOf(entry)
        if (i >= 0) this._handlers.splice(i, 1)
      }
    }, `world.on(${event})`)
  }

  emit(name: string, payload?: any) {
    this._queue.push({ name, args: [payload] })
  }

  /** 界面事件（ui.emit）：进入下一步的指令，在那一步的第 6 步按自定义事件分发 */
  emitUI(name: string, payload?: any) {
    if (typeof name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) throw new Error(`ui.emit：事件名必须是标识符，收到 ${JSON.stringify(name)}`)
    let value: any
    try {
      value = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload))
    } catch {
      throw new Error('ui.emit 的 payload 必须可序列化（要进指令和录像）')
    }
    this._uiEvents.push({ name, args: [value] })
  }

  /** 接管指令采样（pot test），返回撤销函数 */
  setCommandSource(source: CommandSource | null) {
    this._source = source
    return () => {
      if (this._source === source) this._source = null
    }
  }

  /** 开始录制：从下一个固定步起记下每一步的指令（暂停状态下的步也记） */
  startRecording() {
    this._recording = { start: this.data.tick, steps: [] }
  }

  /** 停止录制，返回起始步号与每一步的指令；没有在录时返回 null */
  stopRecording() {
    const rec = this._recording
    this._recording = null
    return rec
  }

  get recording() {
    return !!this._recording
  }

  /** 界面有焦点控件时屏蔽指令里的键盘与轴（按单元记） */
  setUICapture(unit: string, captured: boolean) {
    if (captured) this._captures.add(unit)
    else this._captures.delete(unit)
  }

  cmd(_e?: EntityData): Cmd {
    return {
      axis: (name) => {
        const got = this._axes[name]
        if (got) return got
        const src = this._controls.axes[name] ?? name
        return this._source || src === '' ? { x: 0, y: 0 } : this._root.input.axis(src)
      },
      down: (action) => !!this._down[action],
      pressed: (action) => !!this._down[action] && !this._prevDown[action],
    }
  }

  rand(): number
  rand(min: number, max: number): number
  rand(min?: number, max?: number) {
    const data = this.data
    // mulberry32
    let t = (data.seed = (data.seed + 0x6d2b79f5) >>> 0)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296
    return min === undefined ? r : min + r * ((max ?? 1) - min)
  }

  /** 打印一次（同一来源同一信息只打印一次），不中断其余部分 */
  private _guard(what: string, source: SourcePos | undefined, fn: () => void) {
    try {
      fn()
    } catch (error: any) {
      const where = source ? `${source.file}:${source.line} ` : ''
      const message = `${where}${what} 出错：${error?.stack ?? error?.message ?? error}`
      const key = `${where}${what}:${error?.message ?? error}`
      if (this._reported.has(key)) return
      if (this._reported.size > 1000) this._reported.clear()
      this._reported.add(key)
      this._root.logger('world').error(message)
    }
  }

  private *_allRules(on: string) {
    for (const rules of this._rules.values()) {
      for (const rule of rules) if (rule.on === on) yield rule
    }
  }

  private _dispatch(event: QueuedEvent) {
    if (event.name === 'touch') {
      const [x, y] = event.args as [EntityData, EntityData]
      if (!this._alive(x) || !this._alive(y)) return
      for (const rule of this._allRules('touch')) {
        if (this.matches(x, rule.a) && this.matches(y, rule.b)) this._guard(`<rule on="touch">`, rule.source, () => rule.do(this, x, y))
        else if (this.matches(y, rule.a) && this.matches(x, rule.b)) this._guard(`<rule on="touch">`, rule.source, () => rule.do(this, y, x))
      }
      for (const h of [...this._handlers]) {
        if (h.event !== 'touch') continue
        if (this.matches(x, h.filter)) this._guard('w.on("touch")', undefined, () => h.fn(this, x, y))
        else if (this.matches(y, h.filter)) this._guard('w.on("touch")', undefined, () => h.fn(this, y, x))
      }
      return
    }
    if (event.name === 'death') {
      const [e] = event.args as [EntityData]
      for (const rule of this._allRules('death')) {
        if (this.matches(e, rule.a)) this._guard(`<rule on="death">`, rule.source, () => rule.do(this, e))
      }
      for (const h of [...this._handlers]) {
        if (h.event === 'death' && this.matches(e, h.filter)) this._guard('w.on("death")', undefined, () => h.fn(this, e))
      }
      return
    }
    for (const rule of this._allRules(event.name)) {
      this._guard(`<rule on="${event.name}">`, rule.source, () => rule.do(this, ...event.args))
    }
    for (const h of [...this._handlers]) {
      if (h.event === event.name) this._guard(`w.on("${event.name}")`, undefined, () => h.fn(this, ...event.args))
    }
    this._flowEvent(event.name, event.args[0])
  }

  // ---------------------------------------------------------------- 每一步（15.8）

  /** 本帧没有跑固定步时，把增量输入累积到下一个固定步（17.5） */
  private _accumulateDeltas() {
    if (this._deltaFrame === this._root.clock.frame || this._source || this._captures.size > 0) return
    const input = this._root.input
    const seen = new Set<string>()
    for (const src of Object.values(this._controls.axes)) {
      if (!DELTA_INPUTS.has(src) || seen.has(src)) continue
      seen.add(src)
      const v = input.axis(src)
      if (!v.x && !v.y) continue
      const a = this._deltaAcc[src] ?? (this._deltaAcc[src] = { x: 0, y: 0 })
      a.x += v.x
      a.y += v.y
    }
  }

  private _step() {
    if (this._stepping) return
    this._stepping = true
    try {
      this._sweep()
      // 步外请求的流程切换在步开始时应用
      this._applyGoto()
      // 读档、热重载换了流程数据时重新合成指令映射
      this._syncControls()
      const data = this.data
      this._stepDt = this._root.clock.fixedStep
      this._stepData = data
      // 1. 采样指令
      this._prevDown = this._down
      this._down = {}
      this._axes = {}
      const injected = this._source?.(data.tick) ?? null
      if (injected) {
        const { axes, actions } = this._controls
        for (const name of Object.keys(axes)) this._axes[name] = { x: 0, y: 0 }
        for (const [name, v] of Object.entries(injected.axes ?? {})) this._axes[name] = { x: Number(v?.x) || 0, y: Number(v?.y) || 0 }
        for (const [action, on] of Object.entries(injected.down ?? {})) this._down[action] = !!on
        // 状态屏蔽的轴（映射为 ''）与动作（映射为 []）：注入的指令同样不起作用（23.7）
        for (const name of Object.keys(axes)) if (axes[name] === '') this._axes[name] = { x: 0, y: 0 }
        for (const action of Object.keys(actions)) {
          const keys = actions[action]
          if (Array.isArray(keys) && !keys.length) this._down[action] = false
        }
        this._uiEvents = []
        this._cmdEvents = (injected.events ?? []).map((e) => ({ name: e.name, args: [e.payload] }))
      } else {
        const input = this._root.input
        const captured = this._captures.size > 0
        const frame = this._root.clock.frame
        const first = this._deltaFrame !== frame
        this._deltaFrame = frame
        const acc = this._deltaAcc
        if (first) this._deltaAcc = {}
        const deltas: Record<string, { x: number; y: number }> = {}
        for (const name of Object.keys(this._controls.axes)) {
          const src = this._controls.axes[name]
          if (captured || src === '') this._axes[name] = { x: 0, y: 0 }
          else if (!DELTA_INPUTS.has(src)) this._axes[name] = input.axis(src)
          else if (!first) this._axes[name] = { x: 0, y: 0 }
          else {
            // 同一输入源只读一次，多个指令名映射到它时取同一个值
            if (!deltas[src]) {
              const v = input.axis(src)
              const a = acc[src]
              deltas[src] = a ? { x: v.x + a.x, y: v.y + a.y } : v
            }
            this._axes[name] = { ...deltas[src] }
          }
        }
        for (const action of Object.keys(this._controls.actions)) {
          const keys = this._controls.actions[action]
          this._down[action] = !captured && (Array.isArray(keys) ? keys : [keys]).some((k) => input.key(k))
        }
        this._cmdEvents = this._uiEvents.splice(0)
      }
      if (this._recording) {
        this._recording.steps.push({
          axes: clone(this._axes),
          down: Object.fromEntries(Object.entries(this._down).filter(([, on]) => on)),
          events: this._cmdEvents.map((e) => (e.args[0] === undefined ? { name: e.name } : { name: e.name, payload: clone(e.args[0]) })),
        })
      }
      for (const [action, eventName] of Object.entries(this._controls.emit)) {
        if (eventName && this._down[action] && !this._prevDown[action]) {
          this._cmdEvents.push({ name: eventName, args: [undefined] })
        }
      }
      // 暂停状态：只处理事件与延迟销毁，tick 不走；插值的上一步等于当前
      if (this._overlay()) {
        this.prev.clear()
        this.stepSerial++
        this._queue.unshift(...this._cmdEvents)
        this._cmdEvents = []
        this._drain(data)
        this._applyGoto()
        return
      }
      // 2. 上一步变换
      this.prev.clear()
      this.stepSerial++
      for (const key in data.entities) {
        const e = data.entities[key]
        this.prev.set(e.id, { pos: [...e.pos], rot: [...e.rot] })
      }
      // 3. 积木 step（本步开始时存活的实体；本步生成的下一步起参加）
      const alive = Object.values(data.entities)
      const isAlive = (e: EntityData) => this._alive(e)
      for (const block of this.registry.ordered()) {
        if (!block.step) continue
        if (this._native.run(block, alive, isAlive)) continue
        const timing = this._native.timing
        const t0 = timing ? this._native.now() : 0
        for (const e of alive) {
          const me = e.b[block.name]
          if (!me || !this._alive(e)) continue
          this._guard(`积木 ${block.name}.step`, undefined, () => block.step!(me, e, this))
        }
        if (timing) timing.set(block.name, (timing.get(block.name) ?? 0) + this._native.now() - t0)
      }
      // 4. 触发检测
      const touches = this._detect(data)
      // 5. every / after（相对所属挂载的起始步计时，24.2）
      for (const [mountId, rules] of this._rules) {
        const elapsed = data.tick + 1 - (data.mounts[mountId]?.tick ?? 0)
        if (elapsed <= 0) continue
        for (const rule of rules) {
          if (rule.on === 'every') {
            const n = Math.max(1, Math.round(rule.seconds! / this.dt))
            if (elapsed % n === 0) this._guard('<rule on="every">', rule.source, () => rule.do(this))
          } else if (rule.on === 'after') {
            const n = Math.max(1, Math.round(rule.seconds! / this.dt))
            if (elapsed === n) this._guard('<rule on="after">', rule.source, () => rule.do(this))
          }
        }
      }
      // 6、7. 事件队列与延迟销毁
      this._queue.unshift(...this._cmdEvents, ...touches)
      this._cmdEvents = []
      this._drain(data)
      // 8.
      data.tick++
      this._applyGoto()
    } finally {
      this._stepping = false
      this._stepData = null
    }
  }

  private _drain(data: WorldData) {
    let rounds = 0
    while (this._queue.length || this._pending.length) {
      if (++rounds > MAX_EVENT_ROUNDS) {
        const dropped = this._queue.map((e) => e.name)
        this._queue = []
        this._root.logger('world').error('事件与销毁连锁超过 %d 轮，本步剩余的事件已丢弃：%s', MAX_EVENT_ROUNDS, dropped.join('、') || '（death）')
        for (const id of this._pending.splice(0)) {
          const e = data.entities[id]
          this._pendingSet.delete(id)
          if (e) this._remove(data, e, true)
        }
        return
      }
      const batch = this._queue.splice(0)
      for (const event of batch) this._dispatch(event)
      const pending = this._pending.splice(0)
      for (const id of pending) {
        this._pendingSet.delete(id)
        const e = data.entities[id]
        if (!e) continue
        this._remove(data, e, true)
        this._queue.push({ name: 'death', args: [e] })
      }
    }
  }

  private _detect(data: WorldData): QueuedEvent[] {
    const colliders: Collider[] = []
    for (const key in data.entities) {
      const e = data.entities[key]
      const t = e.b.trigger
      if (!t || this._pendingSet.has(e.id)) continue
      const body = e.b.body ? bodyEntry(e) : null
      if (body) {
        colliders.push(bodyCollider(body))
        continue
      }
      const [sx, sy, sz] = e.scale.map(Math.abs)
      const box = Array.isArray(t.box) ? [t.box[0] * sx, t.box[1] * sy, t.box[2] * sz] as [number, number, number] : null
      colliders.push({ id: e.id, x: e.pos[0], y: e.pos[1], z: e.pos[2], r: (Number(t.radius) || 0) * Math.max(sx, sy, sz), box })
    }
    const now = new Set<string>()
    const events: QueuedEvent[] = []
    for (const [a, b] of overlappingPairs(colliders)) {
      const key = `${a.id}:${b.id}`
      now.add(key)
      if (!data.contacts[key]) {
        data.contacts[key] = true
        events.push({ name: 'touch', args: [data.entities[a.id], data.entities[b.id]] })
      }
    }
    for (const key of Object.keys(data.contacts)) {
      if (!now.has(key)) delete data.contacts[key]
    }
    return events
  }

  /** 测试与开发工具用：当前规则表 */
  rules(): RuleSpec[] {
    return [...this._rules.values()].flat()
  }

  /** 测试与开发工具用：挂载状态 */
  mounts() {
    return { attached: [...this._attached.keys()], detached: [...this._detached] }
  }
}

export type { BlockDef }
