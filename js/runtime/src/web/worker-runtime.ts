/**
 * 专用游戏 Worker 运行时（009 第 1、2 节）：
 * 在单个 Worker 内完整承载 Runtime + WebScene + WebPhysics + WebRenderBackend + WebUI，
 * 保持所有引擎查询（raycast / uiMeasure / canvasText / cacheRead）同步零拷贝，
 * 每帧仅通过轻量消息向主线程回传音频批次、监听者位姿与帧率诊断。
 */
import { BLOCKED_GLOBALS } from '../portable'
import { composeRenderStats, createText2DFactory, createUiImageSource, diagTagOf, CanvasLike, WebRenderBackend } from './backend'
import { FpsMeter, FrameDiag } from './fps'
import { WebRenderer } from './gl'
import { createWebHost, WebHost, WebPlatform } from './host'
import { WebInput } from './input'
import { rotateVectorInto } from './math'
import { isMobileDevice, readMobileCaps, RenderGovernor } from './render'
import { CAMERA_ID, WebScene } from './scene'
import { WebUI } from './ui'
import {
  applyInputEvents, MainToWorkerMsg, PrecompiledWgslEntry, readWebMode, StorageSnapshotProxy,
  WebBackendPref, WorkerAudioProxy, WorkerToMainMsg,
} from './worker-protocol'

export type WebGpuBackendFactory = (options: {
  canvas: CanvasLike
  shaders?: Record<string, PrecompiledWgslEntry>
  files?: Record<string, string>
  timeoutMs?: number
}) => Promise<WebRenderBackend | null>

let registeredWebGpuFactory: WebGpuBackendFactory | null = null

/** 由 wgpu.ts 模块加载时注册纯 TS WebGPU 后端工厂 */
export function registerWebGpuBackend(factory: WebGpuBackendFactory | null): void {
  registeredWebGpuFactory = factory
}

export function getWebGpuBackendFactory(): WebGpuBackendFactory | null {
  return registeredWebGpuFactory
}

/**
 * 按后端偏好（auto / webgpu / webgl2）创建渲染后端：
 * 注意：绝不在 WebGPU 适配器与设备就绪之前对 canvas 调用 getContext('webgpu')，
 * 确保失败时同一块画布仍能干净获取 webgl2 上下文平滑回退。
 */
export async function selectRenderBackend(
  canvas3d: CanvasLike,
  pref: WebBackendPref,
  shaders?: Record<string, PrecompiledWgslEntry>,
  files?: Record<string, string>,
): Promise<WebRenderBackend | null> {
  if ((pref === 'auto' || pref === 'webgpu') && registeredWebGpuFactory) {
    try {
      const wgpu = await registeredWebGpuFactory({ canvas: canvas3d, shaders, files, timeoutMs: 1500 })
      if (wgpu) return wgpu
    } catch (e) {
      console.warn('[pot] WebGPU 初始化失败，回退 WebGL2：', e)
    }
  }
  const gl = canvas3d.getContext('webgl2', { antialias: false, alpha: false })
  return gl ? new WebRenderer(gl) : null
}

/** 在 Worker 或测试环境中安装屏蔽了宿主全局对象的 __potBundle 工厂 */
export function installBundleFromSource(bundleSource: string): void {
  if (!bundleSource) return
  const g = globalThis as any
  if (typeof g.__potBundle === 'function') return
  const wrapped = `globalThis.__potBundle = (function (${BLOCKED_GLOBALS.join(', ')}) { return ${bundleSource}\n})();\n`
  if (typeof g.importScripts === 'function' && typeof g.Blob === 'function' && typeof g.URL?.createObjectURL === 'function') {
    const url = g.URL.createObjectURL(new g.Blob([wrapped], { type: 'text/javascript' }))
    try {
      g.importScripts(url)
    } finally {
      g.URL.revokeObjectURL(url)
    }
    return
  }
  const indirectEval = eval
  indirectEval(wrapped)
}

export interface WorkerSessionOptions {
  /** 自定义后端创建器（Node 测试用） */
  createBackend?: (canvas3d: CanvasLike, pref: WebBackendPref, shaders?: Record<string, PrecompiledWgslEntry>, files?: Record<string, string>) => Promise<WebRenderBackend | null>
  /** 自定义运行时工厂（缺省 globalThis.pot.createRuntime） */
  createRuntime?: (host: WebHost) => Promise<any> | any
  /** 是否在 init 完成后自动启动帧调度循环（缺省 true；Node 测试可设 false 手动 stepFrame） */
  autoLoop?: boolean
  /** 时钟函数（缺省 performance.now） */
  now?: () => number
}

const AXIS_F: [number, number, number] = [0, 0, 1]
const AXIS_U: [number, number, number] = [0, 1, 0]

export class WorkerSession {
  host: WebHost | null = null
  runtime: any = null
  renderer: WebRenderBackend | null = null
  scene: WebScene | null = null
  input: WebInput | null = null
  audio: WorkerAudioProxy | null = null
  storage: StorageSnapshotProxy | null = null

  private vp = { cssW: 1, cssH: 1, dpr: 1, maxRatio: 2, focused: true, pointerLocked: false }
  private wantLock = false
  private cssW = 0
  private cssH = 0
  private ratio = 0
  private canvas3d: CanvasLike | null = null
  private canvasUi: CanvasLike | null = null
  private uiCtx: any = null
  private ui: WebUI | null = null
  private governor: RenderGovernor | null = null
  private fpsMeter = new FpsMeter(null)
  private diag: FrameDiag | null = null
  private last = 0
  private clock = 0
  private frameHandle: any = 0
  private frameIndex = 0
  private stopped = false
  private failed = false
  private lisPos: [number, number, number] = [0, 0, 0]
  private lisFwd: [number, number, number] = [0, 0, 0]
  private lisUp: [number, number, number] = [0, 0, 0]
  private prevListener = new Float32Array(9)
  private hasPrevListener = false
  private readonly nowFn: () => number
  private readonly autoLoop: boolean

  constructor(private readonly post: (msg: WorkerToMainMsg) => void, private readonly opts: WorkerSessionOptions = {}) {
    const p = (globalThis as any).performance
    this.nowFn = opts.now ?? (p && typeof p.now === 'function' ? () => p.now() : () => Date.now())
    this.autoLoop = opts.autoLoop !== false
  }

  /** 处理来自主线程的单条消息 */
  async handleMessage(msg: MainToWorkerMsg): Promise<void> {
    switch (msg.type) {
      case 'init':
        await this.init(msg)
        break
      case 'viewport':
        this.updateViewport(msg)
        break
      case 'input':
        if (this.input) applyInputEvents(this.input, msg.events)
        break
      case 'stats-req':
        this.post({ type: 'stats-res', reqId: msg.reqId, json: this.statsJson() })
        break
      case 'stop':
        this.stop()
        break
    }
  }

  statsJson(): string {
    if (!this.scene) return '{}'
    return composeRenderStats(this.scene, this.renderer, true)
  }

  private fail(error: any): void {
    if (this.failed) return
    this.failed = true
    this.post({ type: 'boot-error', message: `启动失败：${error?.stack ?? error}` })
  }

  private async init(msg: Extract<MainToWorkerMsg, { type: 'init' }>): Promise<void> {
    const g = globalThis as any
    try {
      if (msg.shaders) g.__potShaders = msg.shaders
      if (msg.bundleSource) installBundleFromSource(msg.bundleSource)
    } catch (e) {
      this.fail(e)
      return
    }

    this.canvas3d = msg.canvas3d
    this.canvasUi = msg.canvasUi
    this.vp = {
      cssW: Math.max(1, msg.viewport.cssW),
      cssH: Math.max(1, msg.viewport.cssH),
      dpr: msg.viewport.dpr || 1,
      maxRatio: msg.viewport.maxRatio || 2,
      focused: msg.viewport.focused,
      pointerLocked: false,
    }

    const mode = readWebMode(msg.search)
    const createBackend = this.opts.createBackend ?? selectRenderBackend
    const renderer = await createBackend(msg.canvas3d, mode.backend, msg.shaders, msg.files)
    const uiCtx = msg.canvasUi.getContext('2d')
    if (!renderer || !uiCtx) {
      renderer?.dispose()
      this.post({ type: 'boot-error', message: '浏览器不支持 WebGL2 / WebGPU，无法运行' })
      return
    }
    if (this.stopped) {
      renderer.dispose()
      return
    }

    const scene = new WebScene()
    const mobile = msg.mobileCaps ?? isMobileDevice(msg.userAgent ?? '', msg.maxTouchPoints ?? 0)
    scene.render.caps = readMobileCaps(msg.search ?? '', mobile)

    const governor = new RenderGovernor(scene.render)
    const input = new WebInput()
    const audio = new WorkerAudioProxy()
    const storage = new StorageSnapshotProxy(msg.storageSnapshot, (key, value) => {
      this.post({ type: 'storage-set', key, value })
    })
    const ui = new WebUI(uiCtx, createUiImageSource(scene))

    const platform: WebPlatform = {
      screen: () => [Math.max(1, this.vp.cssW), Math.max(1, this.vp.cssH)],
      focused: () => this.vp.focused,
      cursor: (locked) => {
        const was = this.wantLock
        this.wantLock = !!locked
        if (this.wantLock && !was && !this.vp.pointerLocked) {
          this.post({ type: 'pointer-lock', want: true })
        } else if (!this.wantLock && (was || this.vp.pointerLocked)) {
          this.post({ type: 'pointer-lock', want: false })
        }
      },
      cursorLocked: () => this.vp.pointerLocked,
    }

    const host = createWebHost({
      files: msg.files,
      scene,
      input,
      audio,
      text2d: createText2DFactory(),
      ui,
      platform,
      storage,
      loading: (progress, text) => this.post({ type: 'loading', progress, text }),
      now: this.nowFn,
      gfx: renderer.gfx,
    })

    this.scene = scene
    this.renderer = renderer
    this.uiCtx = uiCtx
    this.ui = ui
    this.governor = governor
    this.input = input
    this.audio = audio
    this.storage = storage
    this.host = host
    this.diag = new FrameDiag(msg.search ?? '', null, diagTagOf(renderer.kind, true), true)
    this.last = this.nowFn()
    this.resize()

    this.post({ type: 'loading', progress: -1, text: '启动中' })
    const makeRuntime = this.opts.createRuntime ?? ((h: WebHost) => g.pot.createRuntime(h))
    try {
      Promise.resolve(makeRuntime(host))
        .then((r: any) => {
          this.runtime = r
          return r.start()
        })
        .then(() => {
          if (this.stopped) return
          const failures = this.runtime?.failures ?? []
          if (this.runtime?.status === 'failed' || failures.length) {
            this.fail(failures.map((f: any) => `${f.id ?? f.name ?? ''} ${f.error ?? f.message ?? ''}`).join('\n') || this.runtime?.status)
          } else {
            this.post({ type: 'ready', backend: renderer.kind, statsJson: this.statsJson() })
          }
        }, (err) => this.fail(err))
    } catch (err) {
      this.fail(err)
    }

    if (this.autoLoop) this.scheduleNext()
  }

  private updateViewport(msg: Extract<MainToWorkerMsg, { type: 'viewport' }>): void {
    const wasFocused = this.vp.focused
    const wasLocked = this.vp.pointerLocked
    this.vp.cssW = Math.max(1, msg.cssW)
    this.vp.cssH = Math.max(1, msg.cssH)
    this.vp.dpr = msg.dpr || 1
    this.vp.focused = msg.focused
    this.vp.pointerLocked = msg.pointerLocked
    if (wasFocused && !msg.focused) this.input?.blur()
    // 浏览器按 Esc 退出指针锁时页面收不到 keydown：补一次 escape 边沿触发暂停
    if (this.wantLock && wasLocked && !msg.pointerLocked) {
      this.input?.press('escape', true)
      this.input?.press('escape', false)
      this.wantLock = false
    }
  }

  private resize(): void {
    const scene = this.scene
    const c3d = this.canvas3d
    const cui = this.canvasUi
    const ui = this.ui
    if (!scene || !c3d || !cui || !ui) return
    const w = Math.max(1, this.vp.cssW)
    const h = Math.max(1, this.vp.cssH)
    const cap = scene.render.pixelRatioCap
    const dpr = Math.min(this.vp.maxRatio, cap, this.vp.dpr || 1)
    if (w === this.cssW && h === this.cssH && dpr === this.ratio) return
    this.cssW = w
    this.cssH = h
    this.ratio = dpr
    c3d.width = Math.round(w * dpr)
    c3d.height = Math.round(h * dpr)
    cui.width = Math.round(w * dpr)
    cui.height = Math.round(h * dpr)
    this.uiCtx?.setTransform?.(dpr, 0, 0, dpr, 0, 0)
    ui.invalidate()
  }

  private scheduleNext(): void {
    if (this.stopped) return
    const g = globalThis as any
    if (typeof g.requestAnimationFrame === 'function') {
      this.frameHandle = g.requestAnimationFrame((t: number) => {
        if (this.stopped) return
        this.scheduleNext()
        this.stepFrame(t)
      })
    } else {
      this.frameHandle = setTimeout(() => {
        if (this.stopped) return
        this.scheduleNext()
        this.stepFrame(this.nowFn())
      }, 16)
    }
  }

  /** 执行单拍帧推进（供 Worker rAF 循环及单元测试确定性步进调用） */
  stepFrame(t: number): boolean {
    if (this.stopped || !this.scene || !this.renderer || !this.ui || !this.input || !this.audio || !this.governor || !this.canvas3d) {
      return false
    }
    const scene = this.scene
    const cap = scene.render.caps.enabled ? scene.render.caps.fps : 0
    if (cap > 0 && t - this.last < 1000 / cap - 4 && t >= this.last) return false

    const raw = (t - this.last) / 1000
    const dt = Math.min(0.1, Math.max(0, raw))
    this.last = t
    const t0 = this.nowFn()
    this.fpsMeter.frame(raw)
    this.governor.update(raw)
    this.resize()

    try {
      const status = this.runtime?.status
      if (status === 'starting') this.runtime.root.loading.pump()
      else if (status === 'running') this.runtime.tick(dt)
    } catch (error) {
      this.fail(error)
    }

    const t1 = this.nowFn()
    this.clock += dt
    this.renderer.render(scene, this.canvas3d.width, this.canvas3d.height, this.clock)
    const t2 = this.nowFn()
    this.ui.render(this.cssW, this.cssH)
    const uiMs = this.nowFn() - t2
    this.input.endFrame()

    let listener: number[] | undefined
    const cam = scene.objects.get(CAMERA_ID)
    if (cam) {
      const q = scene.worldRotation(cam)
      const p = scene.worldPositionInto(cam, this.lisPos)
      const f = rotateVectorInto(q, AXIS_F, this.lisFwd)
      const u = rotateVectorInto(q, AXIS_U, this.lisUp)
      const prev = this.prevListener
      const cur = [p[0], p[1], p[2], f[0], f[1], f[2], u[0], u[1], u[2]]
      let changed = !this.hasPrevListener
      if (!changed) {
        for (let i = 0; i < 9; i++) {
          if (Math.abs(prev[i] - cur[i]) > 1e-4) {
            changed = true
            break
          }
        }
      }
      if (changed) {
        prev.set(cur)
        this.hasPrevListener = true
        listener = cur
      }
    }

    const audioOps = this.audio.flush()
    let diagText: string | undefined
    if (this.diag?.on) {
      const ck = this.runtime?.clock
      const d = this.diag.frame(
        raw, t1 - t0, t2 - t1, uiMs,
        ck?.fixedFrame ?? 0, ck?.fixedDropped ?? 0,
        scene.render.degrade, scene.count(), scene.textures.size,
        this.audio.activeCount + audioOps.length, this.fpsMeter.fps,
      )
      if (d !== null) diagText = d
    }

    this.frameIndex++
    const statsJson = this.frameIndex === 1 || this.frameIndex % 30 === 0 ? this.statsJson() : undefined
    this.post({
      type: 'frame',
      audioOps,
      ...(listener ? { listener } : {}),
      fps: this.fpsMeter.fps,
      ...(diagText !== undefined ? { diagText } : {}),
      ...(statsJson !== undefined ? { statsJson } : {}),
    })
    return true
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    const g = globalThis as any
    if (this.frameHandle) {
      if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(this.frameHandle)
      else clearTimeout(this.frameHandle)
      this.frameHandle = 0
    }
    this.renderer?.dispose()
    this.renderer = null
    this.runtime?.stop?.().catch?.(() => {})
  }
}

/** Worker 线程自举入口：当检测到 self.__POT_WORKER__ === true 时挂载 onmessage */
export function bootWorker(scope: any = globalThis): WorkerSession {
  const session = new WorkerSession((msg) => scope.postMessage(msg))
  // 按序串行处理消息，确保 init 的异步后端创建完成后再消费后续 input/viewport
  let chain = Promise.resolve()
  scope.onmessage = (ev: { data: MainToWorkerMsg }) => {
    const data = ev?.data
    if (!data) return
    chain = chain.then(() => session.handleMessage(data)).catch((err) => {
      session.stop()
      scope.postMessage({ type: 'boot-error', message: `Worker 异常：${err?.stack ?? err}` } satisfies WorkerToMainMsg)
    })
  }
  return session
}
