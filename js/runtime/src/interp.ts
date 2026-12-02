/**
 * 宿主侧的变换插值表（006 第 4 节，第 1 项）：Web 宿主直接用，Unity 宿主在 PotScene.cs 里按同一算法实现。
 *
 * 协议（Engine.setTransformTargets / interpolate）：
 * - set(ids, data, count, step)：data 每个对象 20 个 Float32，前 10 个为本步位姿（位置 xyz、四元数 xyzw、缩放 xyz），
 *   后 10 个为上一步位姿（缩放不插值，后 3 个只占位）。step 为 true 表示又走了一个固定步：
 *   本次没登记的旧目标收敛到本步位姿（上一步 := 本步）。返回表里的目标数。
 * - interpolate(alpha)：每个目标写一次世界位姿，位置线性插值、旋转短弧球面插值、缩放取本步；
 *   上一步等于本步的目标写完后移出表。返回剩下的目标数（为 0 时调用方可以不再每帧调用）。
 */
import { slerpQuaternion } from './scene'
import type { Quat } from './scene'

export type ApplyTransforms = (ids: Int32Array, data: Float32Array, count: number) => void

export class TransformTargets {
  private _ids = new Int32Array(64)
  private _data = new Float32Array(64 * 20)
  private _mark = new Uint32Array(64)
  private _index = new Map<number, number>()
  private _n = 0
  private _stamp = 0
  private _outIds = new Int32Array(64)
  private _out = new Float32Array(64 * 10)
  private _qa: Quat = [0, 0, 0, 1]
  private _qb: Quat = [0, 0, 0, 1]
  private _q: Quat = [0, 0, 0, 1]

  constructor(private _apply: ApplyTransforms, private _exists: (id: number) => boolean) {}

  get size() {
    return this._n
  }

  set(ids: ArrayLike<number>, data: ArrayLike<number>, count: number, step: boolean): number {
    count = Math.max(0, Math.min(count, ids.length, Math.floor(data.length / 20)))
    if (++this._stamp > 0xfffffff0) {
      this._stamp = 1
      this._mark.fill(0)
    }
    const stamp = this._stamp
    for (let i = 0; i < count; i++) {
      const id = ids[i]
      let slot = this._index.get(id)
      if (slot === undefined) {
        slot = this._grow()
        this._ids[slot] = id
        this._index.set(id, slot)
      }
      const src = i * 20
      const dst = slot * 20
      for (let k = 0; k < 20; k++) this._data[dst + k] = data[src + k]
      this._mark[slot] = stamp
    }
    if (step) {
      const d = this._data
      for (let s = 0; s < this._n; s++) {
        if (this._mark[s] === stamp) continue
        const at = s * 20
        for (let k = 0; k < 10; k++) d[at + 10 + k] = d[at + k]
      }
    }
    return this._n
  }

  interpolate(alpha: number): number {
    const n = this._n
    if (!n) return 0
    if (this._outIds.length < n) {
      let size = this._outIds.length
      while (size < n) size *= 2
      this._outIds = new Int32Array(size)
      this._out = new Float32Array(size * 10)
    }
    const d = this._data
    const out = this._out
    const outIds = this._outIds
    const qa = this._qa, qb = this._qb
    let k = 0
    for (let s = 0; s < this._n; ) {
      const id = this._ids[s]
      if (!this._exists(id)) {
        this._removeAt(s)
        continue
      }
      const at = s * 20
      const o = k * 10
      const settled = d[at] === d[at + 10] && d[at + 1] === d[at + 11] && d[at + 2] === d[at + 12]
        && d[at + 3] === d[at + 13] && d[at + 4] === d[at + 14] && d[at + 5] === d[at + 15] && d[at + 6] === d[at + 16]
      outIds[k] = id
      if (settled) {
        for (let j = 0; j < 7; j++) out[o + j] = d[at + j]
      } else {
        out[o] = d[at + 10] + (d[at] - d[at + 10]) * alpha
        out[o + 1] = d[at + 11] + (d[at + 1] - d[at + 11]) * alpha
        out[o + 2] = d[at + 12] + (d[at + 2] - d[at + 12]) * alpha
        qa[0] = d[at + 13]; qa[1] = d[at + 14]; qa[2] = d[at + 15]; qa[3] = d[at + 16]
        qb[0] = d[at + 3]; qb[1] = d[at + 4]; qb[2] = d[at + 5]; qb[3] = d[at + 6]
        const q = slerpQuaternion(qa, qb, alpha, this._q)
        out[o + 3] = q[0]; out[o + 4] = q[1]; out[o + 5] = q[2]; out[o + 6] = q[3]
      }
      out[o + 7] = d[at + 7]; out[o + 8] = d[at + 8]; out[o + 9] = d[at + 9]
      k++
      if (settled) this._removeAt(s)
      else s++
    }
    if (k) this._apply(outIds, out, k)
    return this._n
  }

  remove(id: number) {
    const slot = this._index.get(id)
    if (slot !== undefined) this._removeAt(slot)
  }

  clear() {
    this._index.clear()
    this._n = 0
  }

  private _grow(): number {
    if (this._n === this._ids.length) {
      const size = this._ids.length * 2
      const ids = new Int32Array(size)
      ids.set(this._ids)
      const data = new Float32Array(size * 20)
      data.set(this._data)
      const mark = new Uint32Array(size)
      mark.set(this._mark)
      this._ids = ids
      this._data = data
      this._mark = mark
    }
    return this._n++
  }

  /** 末尾的目标挪到 slot（顺序无关） */
  private _removeAt(slot: number) {
    const last = --this._n
    this._index.delete(this._ids[slot])
    if (slot === last) return
    const id = this._ids[last]
    this._ids[slot] = id
    this._index.set(id, slot)
    this._data.copyWithin(slot * 20, last * 20, last * 20 + 20)
    this._mark[slot] = this._mark[last]
  }
}
