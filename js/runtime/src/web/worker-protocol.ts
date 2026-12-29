/**
 * 主线程与专用游戏 Worker 之间的通信协议、音频代理与存储快照桥（009 第 2.2、2.3 节）。
 * 纯数据与纯逻辑，不依赖 DOM，可在 Node 测试中直接模拟双端消息通道验证。
 */
import type { WebAudio, WebAudioLike } from './audio'
import type { CanvasLike } from './backend'
import type { WebStorage } from './host'
import type { WebInput } from './input'

export type WebBackendPref = 'auto' | 'webgl2' | 'webgpu'
export type WebWorkerPref = 'auto' | 'on' | 'off'

/** 解析 URL 查询参数中的 potWebBackend 与 potWebWorker */
export function readWebMode(search: string): { backend: WebBackendPref; worker: WebWorkerPref } {
  let q: URLSearchParams
  try {
    q = new URLSearchParams(search || '')
  } catch {
    q = new URLSearchParams()
  }
  const bRaw = (q.get('potWebBackend') ?? '').trim().toLowerCase()
  const backend: WebBackendPref = bRaw === 'webgl2' || bRaw === 'webgpu' ? bRaw : 'auto'
  const wRaw = q.get('potWebWorker')
  let worker: WebWorkerPref = 'auto'
  if (wRaw !== null && wRaw !== '') {
    const lw = wRaw.trim().toLowerCase()
    worker = lw === '0' || lw === 'false' ? 'off' : 'on'
  }
  return { backend, worker }
}

/** 构建期离线预转译的 WGSL 条目结构（globalThis.__potShaders 的值，009 第 3.2 节） */
export interface PrecompiledWgslEntry {
  vs: string
  fs: string
  ubSize: number
  /** uniform 名 → [byteOffset, comps, columns, arraySize, arrayStride, matrixStride, baseKind(0=f,1=i,2=u)] */
  uniforms: Record<string, number[]>
  /** [samplerName, texBinding, smpBinding, kind('2d' | 'cube' | 'depth2d')] */
  samplers: [string, number, number, string][]
  /** location("5".."15") → [attrName, comps, instanced] */
  inputs: Record<string, [string, number, boolean]>
  /** MRT 输出目标数（缺省 1） */
  outputs?: number
}

/** 紧凑输入事件（主线程采集，批量发往 Worker） */
export type CompactInputEvent =
  | { k: 'key'; code: string; down: boolean }
  | { k: 'text'; text: string }
  | { k: 'btn'; button: number; down: boolean }
  | { k: 'move'; x: number; y: number; dx: number; dy: number }
  | { k: 'touch'; op: 0 | 1 | 2; id: number; x: number; y: number }
  | { k: 'wheel'; deltaY: number; deltaMode: number }
  | { k: 'blur' }
  | { k: 'esc-unlock' }

/** 在 Worker 内把一批输入事件重放到 WebInput */
export function applyInputEvents(input: WebInput, events: CompactInputEvent[]): void {
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    switch (e.k) {
      case 'key':
        input.keyEvent(e.code, e.down)
        break
      case 'text':
        input.textEvent(e.text)
        break
      case 'btn':
        if (e.down) input.touchMode = false
        input.buttonEvent(e.button, e.down)
        break
      case 'move':
        input.moveEvent(e.x, e.y, e.dx, e.dy)
        break
      case 'touch':
        if (e.op === 0) input.touchStart(e.id, e.x, e.y)
        else if (e.op === 1) input.touchMove(e.id, e.x, e.y)
        else input.touchEnd(e.id)
        break
      case 'wheel':
        input.wheelEvent(e.deltaY, e.deltaMode)
        break
      case 'blur':
        input.blur()
        break
      case 'esc-unlock':
        input.press('escape', true)
        input.press('escape', false)
        break
    }
  }
}

/** 跨线程音频操作指令（Worker 每帧末随 frame 消息批量发送给主线程真实 WebAudio） */
export type AudioOp =
  | { op: 'clip'; name: string; rate: number; channels: number; pcm: string }
  | { op: 'play'; name: string; v: number; p: number; x: number; y: number; z: number; s: boolean }
  | { op: 'loop'; id: number; name: string; v: number; p: number }
  | { op: 'setLoop'; id: number; v: number; p: number; x: number; y: number; z: number; s: boolean }
  | { op: 'stop'; id: number }
  | { op: 'volume'; v: number }
  | { op: 'pause'; paused: boolean }
  | { op: 'clear' }

function validBase64Bytes(text: string): number {
  if (!text) return 0
  const g = globalThis as any
  try {
    if (typeof g.atob === 'function') return g.atob(text).length
    if (g.Buffer) return g.Buffer.from(text, 'base64').length
  } catch {
    return -1
  }
  return -1
}

/**
 * Worker 侧音频代理（009 第 2.2 节）：
 * 本地同步维护片段表与递增循环句柄（保证 audioHas / audioLoop 同步返回一致结果），
 * 将实际播放与状态变更压入本帧队列，帧末调用 flush() 合并发给主线程。
 */
export class WorkerAudioProxy implements WebAudioLike {
  readonly knownClips = new Set<string>()
  readonly activeLoops = new Set<number>()
  volume = 1
  paused = false
  warn: (text: string) => void = () => {}
  private nextLoop = 1
  private ops: AudioOp[] = []

  clip(name: string, rate: number, channels: number, pcm16Base64: string): boolean {
    const byteLen = validBase64Bytes(pcm16Base64 ?? '')
    if (byteLen < 0) {
      this.warn(`[pot] 注册音频 ${name} 失败：base64 无效`)
      return false
    }
    const ch = Math.max(1, Math.trunc(channels) || 1)
    const frames = Math.floor(Math.floor(byteLen / 2) / ch)
    if (frames <= 0) return false
    this.knownClips.add(name)
    this.ops.push({ op: 'clip', name, rate, channels: ch, pcm: pcm16Base64 })
    return true
  }

  has(name: string): boolean {
    return this.knownClips.has(name)
  }

  play(name: string, volume: number, pitch: number, x: number, y: number, z: number, spatial: boolean): void {
    if (!this.knownClips.has(name)) return
    this.ops.push({ op: 'play', name, v: volume, p: pitch, x, y, z, s: !!spatial })
  }

  loop(name: string, volume: number, pitch: number): number {
    if (!this.knownClips.has(name)) return 0
    const id = this.nextLoop++
    this.activeLoops.add(id)
    this.ops.push({ op: 'loop', id, name, v: volume, p: pitch })
    return id
  }

  setLoop(handle: number, volume: number, pitch: number, x: number, y: number, z: number, spatial: boolean): void {
    if (!this.activeLoops.has(handle)) return
    this.ops.push({ op: 'setLoop', id: handle, v: volume, p: pitch, x, y, z, s: !!spatial })
  }

  stop(handle: number): void {
    if (!this.activeLoops.delete(handle)) return
    this.ops.push({ op: 'stop', id: handle })
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1))
    this.ops.push({ op: 'volume', v: this.volume })
  }

  pause(paused: boolean): void {
    this.paused = !!paused
    this.ops.push({ op: 'pause', paused: this.paused })
  }

  clear(): void {
    this.activeLoops.clear()
    this.volume = 1
    this.paused = false
    this.ops.push({ op: 'clear' })
  }

  /** 供诊断条统计当前活跃循环声数 */
  get activeCount(): number {
    return this.activeLoops.size
  }

  /** 取出并清空本帧累计的音频操作队列 */
  flush(): AudioOp[] {
    if (this.ops.length === 0) return []
    const out = this.ops
    this.ops = []
    return out
  }
}

/** 主线程重放器：将 Worker 发来的 AudioOp[] 与监听者位姿应用到真实 WebAudio */
export class AudioReplayer {
  private readonly loopMap = new Map<number, number>()
  private readonly pos: [number, number, number] = [0, 0, 0]
  private readonly fwd: [number, number, number] = [0, 0, 1]
  private readonly up: [number, number, number] = [0, 1, 0]

  constructor(readonly audio: WebAudio) {}

  apply(ops: AudioOp[], listener?: number[]): void {
    const a = this.audio
    for (let i = 0; i < ops.length; i++) {
      const m = ops[i]
      switch (m.op) {
        case 'clip':
          a.clip(m.name, m.rate, m.channels, m.pcm)
          break
        case 'play':
          a.play(m.name, m.v, m.p, m.x, m.y, m.z, m.s)
          break
        case 'loop': {
          const realId = a.loop(m.name, m.v, m.p)
          if (realId > 0) this.loopMap.set(m.id, realId)
          break
        }
        case 'setLoop': {
          const realId = this.loopMap.get(m.id)
          if (realId) a.setLoop(realId, m.v, m.p, m.x, m.y, m.z, m.s)
          break
        }
        case 'stop': {
          const realId = this.loopMap.get(m.id)
          if (realId) {
            this.loopMap.delete(m.id)
            a.stop(realId)
          }
          break
        }
        case 'volume':
          a.setVolume(m.v)
          break
        case 'pause':
          a.pause(m.paused)
          break
        case 'clear':
          this.loopMap.clear()
          a.clear()
          break
      }
    }
    if (listener && listener.length >= 9) {
      this.pos[0] = listener[0]; this.pos[1] = listener[1]; this.pos[2] = listener[2]
      this.fwd[0] = listener[3]; this.fwd[1] = listener[4]; this.fwd[2] = listener[5]
      this.up[0] = listener[6]; this.up[1] = listener[7]; this.up[2] = listener[8]
      a.listen(this.pos, this.fwd, this.up)
    }
  }
}

/** 从主线程 localStorage 提取当前游戏前缀（pot:<gameId>:）的全部键值快照 */
export function extractStorageSnapshot(storage: any, files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!storage) return out
  let gameId = 'game'
  try {
    gameId = JSON.parse(files['manifest.json'] ?? '{}').id || 'game'
  } catch {}
  const prefix = `pot:${gameId}:`
  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i)
        if (typeof k === 'string' && k.startsWith(prefix)) {
          const v = storage.getItem(k)
          if (typeof v === 'string') out[k] = v
        }
      }
    } else if (storage.map instanceof Map) {
      for (const [k, v] of storage.map) {
        if (typeof k === 'string' && k.startsWith(prefix) && typeof v === 'string') out[k] = v
      }
    } else {
      for (const k of Object.keys(storage)) {
        if (k.startsWith(prefix)) {
          const v = storage.getItem ? storage.getItem(k) : storage[k]
          if (typeof v === 'string') out[k] = v
        }
      }
    }
  } catch {}
  return out
}

/** Worker 侧同步内存缓存桥：同步读内存表，写时同步改内存表并回调异步落盘 */
export class StorageSnapshotProxy implements WebStorage {
  readonly map = new Map<string, string>()

  constructor(initial: Record<string, string>, private readonly onWrite: (key: string, value: string) => void) {
    for (const [k, v] of Object.entries(initial ?? {})) {
      if (typeof v === 'string') this.map.set(k, v)
    }
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null
  }

  setItem(key: string, value: string): void {
    const s = String(value)
    this.map.set(key, s)
    this.onWrite(key, s)
  }
}

export type MainToWorkerMsg =
  | {
      type: 'init'
      canvas3d: CanvasLike
      canvasUi: CanvasLike
      files: Record<string, string>
      bundleSource: string
      shaders?: Record<string, PrecompiledWgslEntry>
      storageSnapshot: Record<string, string>
      viewport: { cssW: number; cssH: number; dpr: number; maxRatio: number; focused: boolean }
      search: string
      userAgent: string
      maxTouchPoints: number
      mobileCaps?: boolean
    }
  | { type: 'viewport'; cssW: number; cssH: number; dpr: number; focused: boolean; pointerLocked: boolean }
  | { type: 'input'; events: CompactInputEvent[] }
  | { type: 'stats-req'; reqId: number }
  | { type: 'stop' }

export type WorkerToMainMsg =
  | { type: 'loading'; progress: number; text: string }
  | { type: 'ready'; backend: 'webgpu' | 'webgl2'; statsJson: string }
  | { type: 'boot-error'; message: string }
  | { type: 'pointer-lock'; want: boolean }
  | { type: 'storage-set'; key: string; value: string }
  | { type: 'frame'; audioOps: AudioOp[]; listener?: number[]; fps: number; diagText?: string; statsJson?: string }
  | { type: 'stats-res'; reqId: number; json: string }
