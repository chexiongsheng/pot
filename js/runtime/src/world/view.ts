/**
 * World 的表现（004 第 15.10 节）：在 update 里把 World 数据同步到场景。
 *
 * - stage：与上次应用的值比较，变了才调用 scene。平行光由这里持有。
 * - 积木的 view.enter / update / exit：按实体和积木记录 enter 返回的场景对象；积木定义被替换（热重载）时重做 exit 与 enter。
 * - 变换：enter 返回的对象跟随实体，位置按 clock.fixedAlpha 插值、旋转球面插值、缩放乘以对象创建时的缩放。
 *   宿主实现了插值表（Engine.setTransformTargets / interpolate，006 第 4 节）时，只在实体位姿变了时登记目标，
 *   插值由宿主每帧做，静止的对象不再提交；否则一帧调用一次 scene.setTransforms。
 *
 * 场景对象一律用 WorldService 构造时的 ctx 创建，不挂在调用单元上，单元重载时不会被误回收。
 * 生命周期归内核，但 scene.objects 里的 unit 改记为实体所属挂载的单元（w.spawn 的为 (world)），
 * 这样 pot query objects <单元> 能按单元查到；unit 只用于展示，不参与回收。
 */
import type { Context } from 'cordis'
import { Entity, eulerToQuaternion, slerpQuaternion } from '../scene'
import type { Quat } from '../scene'
import type { BlockDef } from './registry'
import type { StageSpec } from './tree'
import type { EntityData, WorldService } from './world'

interface BlockView {
  def: BlockDef
  /** 最近一次的 me（积木从实体上去掉后 exit 仍要用） */
  me: Record<string, any>
  objs: Entity[]
  /** 每个对象创建时的缩放 */
  scales: number[][]
  /** enter 时实体的积木属性修订号（world.revision） */
  rev: number
}

interface EntityView {
  e: EntityData
  blocks: Map<string, BlockView>
  /** 各积木对象数之和（积木进出时重算） */
  n: number
  /** 对象有增减，下一帧要重新登记插值目标 */
  dirty: boolean
  /**
   * 宿主插值路径上次登记的值（15 个数）：本步位置 3、欧拉角 3、实体缩放 3，上一步位置 3、欧拉角 3。
   * 只做数值比较，判断要不要再提交
   */
  sent: Float64Array | null
}

interface Sun {
  rot: number[]
  intensity: number
  color: any
}

type Guard = (what: string, fn: () => void) => void

const json = (v: unknown) => (v === undefined ? undefined : JSON.stringify(v))

function normalizeSun(sun: any): Sun | null {
  if (sun === undefined || sun === null || sun === false) return null
  if (Array.isArray(sun)) return { rot: sun, intensity: 1, color: '#ffffff' }
  return { rot: sun.rot ?? [50, -30, 0], intensity: sun.intensity ?? 1, color: sun.color ?? '#ffffff' }
}

export class WorldView {
  private _entities = new Map<number, EntityView>()
  private _ids = new Int32Array(64)
  private _buf = new Float32Array(640)
  private _qa: Quat = [0, 0, 0, 1]
  private _qb: Quat = [0, 0, 0, 1]
  private _q: Quat = [0, 0, 0, 1]
  /** 宿主插值路径（null 表示还没判断宿主能力） */
  private _hostInterp: boolean | null = null
  private _targets = new Float32Array(64 * 20)
  /** 上一帧看到的 world.stepSerial */
  private _serial = -1
  /** 宿主插值表里的目标数（上次调用的返回值） */
  private _active = 0
  private _background: string | undefined
  private _sunKey: string | undefined
  private _sun: Entity | null = null
  private _camera: string | undefined
  private _stageId: string | null = null
  private _flowSerial = 0
  /** 场景对象 id 到实体（部件登记，见 bindPart） */
  private _parts = new Map<number, { entity: number; tag?: string }>()

  constructor(private _world: WorldService, private _root: Context, private _guard: Guard) {}

  /**
   * 部件登记（004 第 19.5 节第 7 步）：把积木表现建的场景对象（如命中体）记到实体上，
   * 别的积木做场景射线后用 partOf 知道打中了谁。实体的表现退出时自动注销。tag 'weak' 约定为弱点。
   */
  bindPart(objectId: number, entity: EntityData | number, tag?: string) {
    const id = typeof entity === 'number' ? entity : entity?.id
    if (typeof objectId !== 'number' || typeof id !== 'number') throw new Error('w.view.bindPart(场景对象 id, 实体或实体 id, tag?)')
    this._parts.set(objectId, tag === undefined ? { entity: id } : { entity: id, tag })
  }

  unbindPart(objectId: number) {
    this._parts.delete(objectId)
  }

  /** 场景对象属于哪个实体；没登记或实体已不在时为 null */
  partOf(objectId: number): { entity: EntityData; tag?: string } | null {
    const part = this._parts.get(objectId)
    if (!part) return null
    const e = this._world.data.entities[part.entity]
    return e ? { entity: e, tag: part.tag } : null
  }

  /** 当前登记的场景对象数（测试与开发工具用） */
  get objectCount() {
    let n = 0
    for (const v of this._entities.values()) n += v.n
    return n
  }

  /** 每个游戏帧调用一次 */
  frame() {
    const w = this._world
    this._applyStage(w.stage, w.stageId, w.flowSerial)
    const data = w.data
    const registry = w.registry
    const ordered = registry.ordered()
    const ctx = this._root
    const seen = new Set<number>()
    // 1. 出现、替换、消失的积木
    for (const key in data.entities) {
      const e = data.entities[key]
      seen.add(e.id)
      let v = this._entities.get(e.id)
      if (!v) this._entities.set(e.id, (v = { e, blocks: new Map(), n: 0, dirty: true, sent: null }))
      this._enter(v, e, ordered)
    }
    for (const [id, v] of this._entities) {
      if (seen.has(id)) continue
      for (const rec of v.blocks.values()) this._exit(rec, v.e)
      this._entities.delete(id)
      this._dropParts(id)
    }
    // 2. view.update
    for (const def of ordered) {
      const update = def.view?.update
      if (!update) continue
      for (const v of this._entities.values()) {
        const rec = v.blocks.get(def.name)
        if (rec) this._guard(`积木 ${def.name}.view.update`, () => update(rec.me, v.e, rec.objs, ctx, w))
      }
    }
    // 3. 变换同步
    this._sync()
  }

  /** 启动加载期预热前应用 stage，保证顺序与 frame() 一致（先 stage，再实体 view.enter） */
  warmStage() {
    const w = this._world
    this._applyStage(w.stage, w.stageId, w.flowSerial)
  }

  /**
   * 启动加载期的预热（004 第 17.13 节）：提前建好实体的表现，第一帧不再重复 enter。
   * 返回本次新建了表现的积木数（没有带 view 的积木时为 0）。
   */
  warm(e: EntityData): number {
    this.warmStage()
    let v = this._entities.get(e.id)
    if (!v) this._entities.set(e.id, (v = { e, blocks: new Map(), n: 0, dirty: true, sent: null }))
    const before = v.blocks.size
    this._enter(v, e, this._world.registry.ordered())
    return v.blocks.size - before
  }

  /** 实体是否有要建表现的积木 */
  hasView(e: EntityData): boolean {
    for (const name in e.b) if (e.b[name] && this._world.registry.block(name)?.view) return true
    return false
  }

  /** 建表现的相对耗时：带表现的积木的 view.cost 之和（缺省各 1），没有表现为 0 */
  viewCost(e: EntityData): number {
    let cost = 0
    for (const name in e.b) {
      const view = e.b[name] && this._world.registry.block(name)?.view
      if (!view) continue
      const c = Number(view.cost)
      cost += Number.isFinite(c) && c > 0 ? c : 1
    }
    return cost
  }

  /** 出现、替换、消失的积木：按积木顺序 enter，定义或属性修订号变了的先 exit */
  private _enter(v: EntityView, e: EntityData, ordered: BlockDef[]) {
    const w = this._world
    const registry = w.registry
    const ctx = this._root
    v.e = e
    const rev = w.revision(e.id)
    let changed = false
    for (const [name, rec] of v.blocks) {
      if (e.b[name] && registry.block(name) === rec.def && rec.rev === rev) continue
      this._exit(rec, e)
      v.blocks.delete(name)
      changed = true
    }
    for (const def of ordered) {
      const me = e.b[def.name]
      if (!def.view || !me) continue
      const rec = v.blocks.get(def.name)
      if (rec) {
        rec.me = me
        continue
      }
      const created: BlockView = { def, me, objs: [], scales: [], rev }
      v.blocks.set(def.name, created)
      changed = true
      if (def.view.enter) {
        this._guard(`积木 ${def.name}.view.enter`, () => {
          const out = def.view!.enter!(me, e, ctx, w)
          const list = out === undefined || out === null ? [] : Array.isArray(out) ? out : [out]
          const unit = w.unitOfMount(e.mount)
          for (const obj of list) {
            if (!(obj instanceof Entity)) continue
            created.objs.push(obj)
            created.scales.push(obj.scale)
            this._label(obj.id, unit)
          }
        })
      }
    }
    if (changed) {
      let n = 0
      for (const b of v.blocks.values()) n += b.objs.length
      v.n = n
      v.dirty = true
    }
  }

  /** 注销实体的全部部件 */
  private _dropParts(entity: number) {
    if (!this._parts.size) return
    for (const [obj, part] of this._parts) if (part.entity === entity) this._parts.delete(obj)
  }

  /** 改记场景对象的展示归属 */
  private _label(id: number, unit: string) {
    const info = this._root.scene.objects.get(id)
    if (info) info.unit = unit
  }

  private _exit(rec: BlockView, e: EntityData) {
    const exit = rec.def.view?.exit
    if (exit) this._guard(`积木 ${rec.def.name}.view.exit`, () => exit(rec.me, e, rec.objs, this._root, this._world))
    for (const obj of rec.objs) {
      try {
        obj.destroy()
      } catch {
        // 已被别处销毁
      }
    }
    rec.objs = []
    rec.scales = []
  }

  private _sync() {
    if (this._hostInterp === null) this._hostInterp = this._root.scene.canInterpolate
    if (this._hostInterp) this._syncHost()
    else this._syncAll()
  }

  /**
   * 宿主插值路径：只登记位姿变了的实体（按实体比较，登记时带上它的全部对象）。
   * 宿主侧每个目标存 (上一步, 本步)：跨了步的帧里没登记的目标收敛成 (本步, 本步)，
   * 所以期望的宿主状态是：本帧跨步时为 (sent 本步, sent 本步)，否则为 (sent 上一步, sent 本步)。
   * 当前 (上一步, 本步) 与期望相同就不提交。表空时整帧没有桥调用。
   */
  private _syncHost() {
    const w = this._world
    const serial = w.stepSerial
    const step = serial !== this._serial
    this._serial = serial
    let total = 0
    for (const v of this._entities.values()) total += v.n
    if (this._ids.length < total) {
      let size = this._ids.length
      while (size < total) size *= 2
      this._ids = new Int32Array(size)
      this._buf = new Float32Array(size * 10)
    }
    if (this._targets.length < total * 20) this._targets = new Float32Array(this._ids.length * 20)
    const ids = this._ids
    const out = this._targets
    const qa = this._qa
    const qb = this._qb
    let k = 0
    for (const v of this._entities.values()) {
      if (!v.n) {
        v.sent = null
        v.dirty = false
        continue
      }
      const e = v.e
      const prev = w.prev.get(e.id)
      const c = e.pos
      const cr = e.rot
      const cs = e.scale
      const p = prev?.pos ?? c
      const pr = prev?.rot ?? cr
      let s = v.sent
      if (s && !v.dirty) {
        const o = step ? 0 : 9
        if (
          s[0] === c[0] && s[1] === c[1] && s[2] === c[2] &&
          s[3] === cr[0] && s[4] === cr[1] && s[5] === cr[2] &&
          s[6] === cs[0] && s[7] === cs[1] && s[8] === cs[2] &&
          s[o] === p[0] && s[o + 1] === p[1] && s[o + 2] === p[2] &&
          s[o + 3] === pr[0] && s[o + 4] === pr[1] && s[o + 5] === pr[2]
        ) {
          if (step) s.copyWithin(9, 0, 6)
          continue
        }
      }
      if (!s) s = v.sent = new Float64Array(15)
      s[0] = c[0]; s[1] = c[1]; s[2] = c[2]
      s[3] = cr[0]; s[4] = cr[1]; s[5] = cr[2]
      s[6] = cs[0]; s[7] = cs[1]; s[8] = cs[2]
      s[9] = p[0]; s[10] = p[1]; s[11] = p[2]
      s[12] = pr[0]; s[13] = pr[1]; s[14] = pr[2]
      v.dirty = false
      eulerToQuaternion(cr[0], cr[1], cr[2], qb)
      eulerToQuaternion(pr[0], pr[1], pr[2], qa)
      for (const b of v.blocks.values()) {
        for (let i = 0; i < b.objs.length; i++) {
          const sc = b.scales[i]
          const at = k * 20
          ids[k] = b.objs[i].id
          out[at] = c[0]
          out[at + 1] = c[1]
          out[at + 2] = c[2]
          out[at + 3] = qb[0]
          out[at + 4] = qb[1]
          out[at + 5] = qb[2]
          out[at + 6] = qb[3]
          out[at + 7] = cs[0] * sc[0]
          out[at + 8] = cs[1] * sc[1]
          out[at + 9] = cs[2] * sc[2]
          out[at + 10] = p[0]
          out[at + 11] = p[1]
          out[at + 12] = p[2]
          out[at + 13] = qa[0]
          out[at + 14] = qa[1]
          out[at + 15] = qa[2]
          out[at + 16] = qa[3]
          out[at + 17] = out[at + 7]
          out[at + 18] = out[at + 8]
          out[at + 19] = out[at + 9]
          k++
        }
      }
    }
    const scene = this._root.scene
    // 只传用到的部分：宿主（Puerts）收 ArrayBuffer 时会复制整块
    if (k || (step && this._active)) this._active = scene.setTransformTargets(ids.subarray(0, k), out.subarray(0, k * 20), k, step)
    if (this._active) this._active = scene.interpolate(this._root.clock.fixedAlpha)
  }

  /** 回退路径：宿主没有插值表时，每帧把全部对象的插值结果交给 scene.setTransforms */
  private _syncAll() {
    let count = 0
    for (const v of this._entities.values()) count += v.n
    if (!count) return
    if (this._ids.length < count) {
      let size = this._ids.length
      while (size < count) size *= 2
      this._ids = new Int32Array(size)
      this._buf = new Float32Array(size * 10)
    }
    const alpha = this._root.clock.fixedAlpha
    const ids = this._ids
    const buf = this._buf
    let k = 0
    for (const v of this._entities.values()) {
      const e = v.e
      const prev = this._world.prev.get(e.id)
      const p0 = prev?.pos ?? e.pos
      const x = p0[0] + (e.pos[0] - p0[0]) * alpha
      const y = p0[1] + (e.pos[1] - p0[1]) * alpha
      const z = p0[2] + (e.pos[2] - p0[2]) * alpha
      const r1 = e.rot
      const r0 = prev?.rot ?? r1
      eulerToQuaternion(r1[0], r1[1], r1[2], this._qb)
      const q = r0 === r1 || (r0[0] === r1[0] && r0[1] === r1[1] && r0[2] === r1[2])
        ? this._qb
        : slerpQuaternion(eulerToQuaternion(r0[0], r0[1], r0[2], this._qa), this._qb, alpha, this._q)
      for (const b of v.blocks.values()) {
        for (let i = 0; i < b.objs.length; i++) {
          const s = b.scales[i]
          const at = k * 10
          ids[k] = b.objs[i].id
          buf[at] = x
          buf[at + 1] = y
          buf[at + 2] = z
          buf[at + 3] = q[0]
          buf[at + 4] = q[1]
          buf[at + 5] = q[2]
          buf[at + 6] = q[3]
          buf[at + 7] = e.scale[0] * s[0]
          buf[at + 8] = e.scale[1] * s[1]
          buf[at + 9] = e.scale[2] * s[2]
          k++
        }
      }
    }
    this._root.scene.setTransforms(ids, buf, { count: k })
  }

  private _applyStage(stage: StageSpec | null, stageId: string | null, flowSerial: number) {
    const scene = this._root.scene
    const switched = stageId !== this._stageId || flowSerial !== this._flowSerial
    this._stageId = stageId
    this._flowSerial = flowSerial
    const background = json(stage?.background)
    if (background === undefined) {
      this._background = undefined
    } else if (background !== this._background || switched) {
      this._background = background
      this._guard('<stage background>', () => scene.background(stage!.background))
    }
    const sun = normalizeSun(stage?.sun)
    const sunKey = json(sun)
    if (sunKey !== this._sunKey) {
      this._sunKey = sunKey
      if (this._sun) {
        const old = this._sun
        this._sun = null
        try {
          old.destroy()
        } catch {
          // 已销毁
        }
      }
      if (sun) {
        this._guard('<stage sun>', () => {
          this._sun = scene.light({ type: 'directional', name: 'sun', rotation: sun.rot as any, intensity: sun.intensity, color: sun.color })
          this._label(this._sun.id, this._world.stageUnit)
        })
      }
    }
    const camera = stage?.camera
    const cameraKey = json(camera ? { at: camera.at, look: camera.look } : undefined)
    if (cameraKey === undefined) {
      this._camera = undefined
    } else if (cameraKey !== this._camera || switched) {
      this._camera = cameraKey
      this._guard('<stage camera>', () => {
        const cam = scene.camera
        if (camera!.at) cam.position = camera!.at
        if (camera!.look) cam.lookAt(camera!.look)
      })
    }
  }
}
