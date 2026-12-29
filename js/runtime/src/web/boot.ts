/**
 * Web 启动入口（004 第 20.1、20.7 节，009 第 1、2、5 节）：pot web 生成的 index.html 调 pot.web.boot()。
 * 支持双线程模式与双图形后端：
 * - 优先通过 OffscreenCanvas 将 Runtime + WebScene + WebPhysics + WebRenderBackend + WebUI 整体移入专用 Worker；
 * - 主线程仅保留 DOM 输入事件采集、WebAudio 播放、localStorage 落盘、加载界面与左下角帧率/诊断条；
 * - 当 ?potWebWorker=0、file: 协议或旧环境不支持 OffscreenCanvas 时，自动回退主线程共享同一套宿主与渲染后端。
 */
import { blocksDefault } from './keys'
import { WebInput } from './input'
import { CAMERA_ID, WebScene } from './scene'
import { WebUI } from './ui'
import { composeRenderStats, createText2DFactory, createUiImageSource, diagTagOf, WebRenderBackend } from './backend'
import { WebRenderer } from './gl'
import { AudioContextLike, WebAudio } from './audio'
import { rotateVectorInto } from './math'
import { FpsMeter, FrameDiag } from './fps'
import { createWebHost, WebHost, WebPlatform } from './host'
import { Splash, SplashElement } from './splash'
import { isMobileDevice, readMobileCaps, RenderGovernor } from './render'
import {
  AudioReplayer, CompactInputEvent, extractStorageSnapshot, MainToWorkerMsg,
  readWebMode, WebBackendPref, WebWorkerPref, WorkerToMainMsg,
} from './worker-protocol'
import { getWebGpuBackendFactory, selectRenderBackend } from './worker-runtime'

export interface WebBootOptions {
  /** 承载画布的元素，缺省 #pot，没有则用 body */
  container?: HTMLElement | null
  /** 游戏文件表，缺省 globalThis.__potFiles */
  files?: Record<string, string>
  /** 加载界面元素，缺省 #pot-loading（004 第 20.6 节） */
  loadingElement?: HTMLElement | null
  /** 3D 画布的像素比上限，缺省 2 */
  maxPixelRatio?: number
  /** 左下角的帧率显示，缺省 true（004 第 20.6 节） */
  fps?: boolean
  /** 移动端画质上限（级联 2、MSAA 1、倒影 0.25 且隔帧），缺省按设备判断；URL 参数 potMobileCaps=0/1 优先 */
  mobileCaps?: boolean
  /** 显式指定 pot-web.js 脚本地址（缺省从 currentScript 或 #pot-files 推导） */
  workerScriptUrl?: string
}

export interface WebApp {
  host: WebHost | null
  runtime: any
  renderer: WebRenderBackend | null
  readonly worker: boolean
  /** 当前渲染配置快照（Worker 模式下返回最近同步的缓存快照） */
  renderStats(): string
  /** 异步获取最新渲染统计（Worker 模式下发起实时查询） */
  fetchStats(): Promise<string>
  /** 停止循环并解除事件 */
  stop(): void
}

function makeCanvas(container: HTMLElement, z: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  const s = c.style
  s.position = 'absolute'
  s.left = '0'
  s.top = '0'
  s.width = '100%'
  s.height = '100%'
  s.display = 'block'
  s.zIndex = String(z)
  c.style.touchAction = z === 0 ? 'none' : ''
  c.style.pointerEvents = z === 0 ? '' : 'none'
  container.appendChild(c)
  return c
}

function resolveWorkerScriptUrl(explicit?: string): string | null {
  const g = globalThis as any
  if (explicit) return explicit
  if (g.location?.protocol === 'file:') return null
  if (typeof g.__potWebScriptUrl === 'string' && g.__potWebScriptUrl) return g.__potWebScriptUrl
  try {
    const el = document.getElementById('pot-files')
    if (el?.textContent) {
      const list = JSON.parse(el.textContent)
      if (Array.isArray(list) && list.length > 0 && Array.isArray(list[0]) && typeof list[0][0] === 'string') {
        return new URL(list[0][0], g.location.href).href
      }
    }
  } catch {}
  return null
}

function canUseOffscreenWorker(
  mode: { backend: WebBackendPref; worker: WebWorkerPref },
  scriptUrl: string | null,
  glCanvas: HTMLCanvasElement,
  uiCanvas: HTMLCanvasElement,
): boolean {
  if (mode.worker === 'off' || !scriptUrl) return false
  const g = globalThis as any
  if (
    typeof g.Worker !== 'function' ||
    typeof g.OffscreenCanvas !== 'function' ||
    typeof g.Blob !== 'function' ||
    typeof g.URL?.createObjectURL !== 'function'
  ) {
    return false
  }
  if (
    typeof (glCanvas as any).transferControlToOffscreen !== 'function' ||
    typeof (uiCanvas as any).transferControlToOffscreen !== 'function'
  ) {
    return false
  }
  try {
    const probe2d = new g.OffscreenCanvas(1, 1).getContext('2d')
    if (!probe2d) return false
    const wantWgpu = (mode.backend === 'auto' || mode.backend === 'webgpu') && !!g.navigator?.gpu && !!getWebGpuBackendFactory()
    if (!wantWgpu) {
      const probeGl = new g.OffscreenCanvas(1, 1).getContext('webgl2', { antialias: false, alpha: false })
      if (!probeGl) return false
      probeGl.getExtension?.('WEBGL_lose_context')?.loseContext?.()
    }
    return true
  } catch {
    return false
  }
}

export function boot(options: WebBootOptions = {}): WebApp | null {
  const g = globalThis as any
  const container = options.container ?? document.getElementById('pot') ?? document.body
  const loadingEl = options.loadingElement ?? document.getElementById('pot-loading')
  const maxRatio = options.maxPixelRatio ?? 2
  const files: Record<string, string> = options.files ?? g.__potFiles ?? {}
  const splash = new Splash(loadingEl as unknown as SplashElement | null)
  const search = String(g.location?.search ?? '')
  const mode = readWebMode(search)

  if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
  if (container.tabIndex < 0) container.tabIndex = 0
  container.style.outline = 'none'
  container.style.touchAction = 'none'

  let glCanvas = makeCanvas(container, 0)
  let uiCanvas = makeCanvas(container, 1)

  let fpsEl: HTMLDivElement | null = null
  if (options.fps !== false) {
    fpsEl = document.createElement('div')
    const s = fpsEl.style
    s.position = 'absolute'
    s.left = '8px'
    s.bottom = '4px'
    s.zIndex = '2'
    s.font = '11px "Microsoft YaHei", "PingFang SC", sans-serif'
    s.color = 'rgba(255, 255, 255, 0.45)'
    s.pointerEvents = 'none'
    s.userSelect = 'none'
    container.appendChild(fpsEl)
  }

  let storage: Storage | null = null
  try {
    storage = g.localStorage ?? null
  } catch {}

  const audio = new WebAudio(() => {
    const Ctor = g.AudioContext ?? g.webkitAudioContext
    return Ctor ? (new Ctor() as AudioContextLike) : null
  })

  const scriptUrl = resolveWorkerScriptUrl(options.workerScriptUrl)
  if (canUseOffscreenWorker(mode, scriptUrl, glCanvas, uiCanvas)) {
    const workerApp = bootInWorker({
      container,
      glCanvas,
      uiCanvas,
      fpsEl,
      splash,
      storage,
      audio,
      files,
      maxRatio,
      search,
      mode,
      scriptUrl: scriptUrl!,
      options,
      onFallbackMain: () => {
        // Worker 脚本加载失败（如受限 CSP）时替换已转移控制权的画布并无缝回退主线程
        glCanvas.remove()
        uiCanvas.remove()
        glCanvas = makeCanvas(container, 0)
        uiCanvas = makeCanvas(container, 1)
        return bootOnMainThread({
          container, glCanvas, uiCanvas, fpsEl, splash, storage, audio, files, maxRatio, search, mode, options,
        })
      },
    })
    if (workerApp) {
      g.__potApp = workerApp
      return workerApp
    }
  }

  const mainApp = bootOnMainThread({
    container, glCanvas, uiCanvas, fpsEl, splash, storage, audio, files, maxRatio, search, mode, options,
  })
  if (mainApp) g.__potApp = mainApp
  return mainApp
}

interface SharedBootCtx {
  container: HTMLElement
  glCanvas: HTMLCanvasElement
  uiCanvas: HTMLCanvasElement
  fpsEl: HTMLDivElement | null
  splash: Splash
  storage: Storage | null
  audio: WebAudio
  files: Record<string, string>
  maxRatio: number
  search: string
  mode: { backend: WebBackendPref; worker: WebWorkerPref }
  options: WebBootOptions
}

function bootInWorker(ctx: SharedBootCtx & { scriptUrl: string; onFallbackMain: () => WebApp | null }): WebApp | null {
  const g = globalThis as any
  const { container, glCanvas, uiCanvas, fpsEl, splash, storage, audio, files, maxRatio, search, scriptUrl, options } = ctx

  let worker: Worker
  let blobUrl = ''
  try {
    const bootCode = `self.__POT_WORKER__=true;importScripts(${JSON.stringify(scriptUrl)});`
    blobUrl = URL.createObjectURL(new Blob([bootCode], { type: 'text/javascript' }))
    worker = new Worker(blobUrl)
  } catch {
    if (blobUrl) URL.revokeObjectURL(blobUrl)
    return null
  }

  // 备份一份 files 引用以便极端情况下 Worker 启动前报错仍可回退主线程；ready 后彻底释放节省内存
  const filesBackup = files
  let offscreen3d: OffscreenCanvas
  let offscreenUi: OffscreenCanvas
  try {
    offscreen3d = (glCanvas as any).transferControlToOffscreen()
    offscreenUi = (uiCanvas as any).transferControlToOffscreen()
  } catch {
    worker.terminate()
    URL.revokeObjectURL(blobUrl)
    return null
  }

  const replayer = new AudioReplayer(audio)
  const pendingStats = new Map<number, (json: string) => void>()
  let nextReqId = 1
  let cachedStats = JSON.stringify({ backend: 'webgl2', worker: true, bundleHits: 0, dynamicDraws: 0, uboUploadBytes: 0 })
  let readyReceived = false
  let stopped = false
  let fallbackApp: WebApp | null = null
  let shownFps = -1
  let diagStyled = false
  const diagCheck = new FrameDiag(search, fpsEl)

  let wantLock = false
  let retryLock = false
  let touchMode = false
  const isLocked = () => document.pointerLockElement === glCanvas
  const requestLock = () => {
    retryLock = false
    if (touchMode) {
      retryLock = true
      return
    }
    try {
      const r: any = (glCanvas as any).requestPointerLock()
      if (r && typeof r.catch === 'function') r.catch(() => (retryLock = wantLock))
    } catch {
      retryLock = true
    }
  }

  const post = (msg: MainToWorkerMsg, transfer?: Transferable[]) => {
    if (stopped || fallbackApp) return
    if (transfer) worker.postMessage(msg, transfer)
    else worker.postMessage(msg)
  }

  const pushViewport = () => {
    post({
      type: 'viewport',
      cssW: Math.max(1, container.clientWidth),
      cssH: Math.max(1, container.clientHeight),
      dpr: g.devicePixelRatio || 1,
      focused: document.hasFocus() && document.visibilityState === 'visible',
      pointerLocked: isLocked(),
    })
  }

  // 输入事件微任务合并：同帧多次 mousemove 原地合并位移，键鼠按下边沿零延迟送达
  let inputQueue: CompactInputEvent[] = []
  let flushScheduled = false
  const scheduleFlush = () => {
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      if (inputQueue.length === 0) return
      const batch = inputQueue
      inputQueue = []
      post({ type: 'input', events: batch })
    })
  }
  const pushInput = (ev: CompactInputEvent) => {
    if (ev.k === 'move' && inputQueue.length > 0) {
      const last = inputQueue[inputQueue.length - 1]
      if (last.k === 'move') {
        last.x = ev.x
        last.y = ev.y
        last.dx += ev.dx
        last.dy += ev.dy
        return
      }
    }
    inputQueue.push(ev)
    scheduleFlush()
  }

  const listeners: [EventTarget, string, any, any?][] = []
  const on = (target: EventTarget, type: string, fn: any, opts?: any) => {
    target.addEventListener(type, fn, opts)
    listeners.push([target, type, fn, opts])
  }

  on(window, 'keydown', (e: KeyboardEvent) => {
    audio.unlock()
    if (!e.repeat) pushInput({ k: 'key', code: e.code, down: true })
    if (blocksDefault(e.code)) e.preventDefault()
    if (e.isComposing) return
    if (e.key === 'Backspace') pushInput({ k: 'text', text: '\b' })
    else if (e.key === 'Enter') pushInput({ k: 'text', text: '\n' })
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) pushInput({ k: 'text', text: e.key })
  })
  on(window, 'keyup', (e: KeyboardEvent) => {
    pushInput({ k: 'key', code: e.code, down: false })
    if (blocksDefault(e.code)) e.preventDefault()
  })
  on(window, 'compositionend', (e: CompositionEvent) => {
    if (e.data) pushInput({ k: 'text', text: e.data })
  })
  const position = (e: MouseEvent): [number, number] => {
    const r = glCanvas.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top]
  }
  on(glCanvas, 'mousedown', (e: MouseEvent) => {
    touchMode = false
    container.focus()
    audio.unlock()
    if (retryLock && wantLock) requestLock()
    pushInput({ k: 'btn', button: e.button, down: true })
    e.preventDefault()
  })
  on(window, 'mouseup', (e: MouseEvent) => pushInput({ k: 'btn', button: e.button, down: false }))
  on(window, 'mousemove', (e: MouseEvent) => {
    const [x, y] = position(e)
    pushInput({ k: 'move', x, y, dx: e.movementX || 0, dy: e.movementY || 0 })
  })
  const touches = (e: TouchEvent, op: 0 | 1 | 2) => {
    e.preventDefault()
    const r = glCanvas.getBoundingClientRect()
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]
      pushInput({ k: 'touch', op, id: t.identifier, x: t.clientX - r.left, y: t.clientY - r.top })
    }
  }
  on(glCanvas, 'touchstart', (e: TouchEvent) => {
    touchMode = true
    container.focus()
    audio.unlock()
    touches(e, 0)
  }, { passive: false })
  on(glCanvas, 'touchmove', (e: TouchEvent) => touches(e, 1), { passive: false })
  const touchEnd = (e: TouchEvent) => {
    audio.unlock()
    touches(e, 2)
  }
  on(glCanvas, 'touchend', touchEnd, { passive: false })
  on(glCanvas, 'touchcancel', touchEnd, { passive: false })
  on(glCanvas, 'wheel', (e: WheelEvent) => {
    pushInput({ k: 'wheel', deltaY: e.deltaY, deltaMode: e.deltaMode })
    e.preventDefault()
  }, { passive: false })
  on(glCanvas, 'contextmenu', (e: Event) => e.preventDefault())
  on(window, 'resize', pushViewport)
  on(window, 'blur', pushViewport)
  on(window, 'focus', pushViewport)
  on(document, 'visibilitychange', pushViewport)
  on(document, 'pointerlockchange', () => {
    if (!isLocked()) wantLock = false
    pushViewport()
  })

  let resizeObs: ResizeObserver | null = null
  if (typeof g.ResizeObserver === 'function') {
    resizeObs = new g.ResizeObserver(() => pushViewport())
    resizeObs!.observe(container)
  }

  const cleanupWorkerDom = () => {
    for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts)
    listeners.length = 0
    resizeObs?.disconnect()
    resizeObs = null
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl)
      blobUrl = ''
    }
  }

  worker.onmessage = (ev: MessageEvent<WorkerToMainMsg>) => {
    const msg = ev.data
    if (!msg || stopped) return
    switch (msg.type) {
      case 'loading':
        splash.progress(msg.progress, msg.text)
        break
      case 'ready':
        readyReceived = true
        cachedStats = msg.statsJson
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl)
          blobUrl = ''
        }
        // Worker 已接管文件与预编译着色器，主线程释放大对象引用以减半常驻内存
        if (!options.files && g.__potFiles === filesBackup) g.__potFiles = undefined
        splash.hide()
        break
      case 'boot-error':
        splash.error(msg.message)
        break
      case 'pointer-lock':
        wantLock = msg.want
        if (wantLock && !isLocked()) requestLock()
        else if (!wantLock && isLocked()) document.exitPointerLock()
        break
      case 'storage-set':
        try {
          storage?.setItem(msg.key, msg.value)
        } catch {}
        break
      case 'frame':
        if (msg.audioOps.length > 0 || msg.listener) replayer.apply(msg.audioOps, msg.listener)
        if (msg.statsJson) cachedStats = msg.statsJson
        if (msg.diagText !== undefined && fpsEl) {
          if (!diagStyled) {
            diagStyled = true
            fpsEl.style.color = 'rgba(255, 255, 255, 0.9)'
            fpsEl.style.background = 'rgba(0, 0, 0, 0.45)'
          }
          fpsEl.textContent = msg.diagText
        } else if (!diagCheck.on && fpsEl && msg.fps > 0) {
          const n = Math.round(msg.fps)
          if (n !== shownFps) {
            shownFps = n
            fpsEl.textContent = `${n}fps`
          }
        }
        break
      case 'stats-res': {
        cachedStats = msg.json
        const cb = pendingStats.get(msg.reqId)
        if (cb) {
          pendingStats.delete(msg.reqId)
          cb(msg.json)
        }
        break
      }
    }
  }

  worker.onerror = (ev) => {
    if (stopped) return
    if (!readyReceived && !fallbackApp) {
      ev.preventDefault?.()
      cleanupWorkerDom()
      worker.terminate()
      fallbackApp = ctx.onFallbackMain()
      if (fallbackApp) g.__potApp = fallbackApp
      return
    }
    splash.error(`Worker 运行异常：${ev.message || '未知错误'}`)
  }

  const nav = g.navigator ?? {}
  const bundleSource = typeof g.__potBundle === 'function' ? Function.prototype.toString.call(g.__potBundle) : ''
  splash.progress(-1, '启动中')
  post(
    {
      type: 'init',
      canvas3d: offscreen3d as any,
      canvasUi: offscreenUi as any,
      files,
      bundleSource,
      ...(g.__potShaders ? { shaders: g.__potShaders } : {}),
      storageSnapshot: extractStorageSnapshot(storage, files),
      viewport: {
        cssW: Math.max(1, container.clientWidth),
        cssH: Math.max(1, container.clientHeight),
        dpr: g.devicePixelRatio || 1,
        maxRatio,
        focused: document.hasFocus() && document.visibilityState === 'visible',
      },
      search,
      userAgent: String(nav.userAgent ?? ''),
      maxTouchPoints: Number(nav.maxTouchPoints ?? 0),
      ...(options.mobileCaps !== undefined ? { mobileCaps: options.mobileCaps } : {}),
    },
    [offscreen3d, offscreenUi],
  )
  container.focus()

  return {
    get host() {
      return fallbackApp ? fallbackApp.host : null
    },
    get runtime() {
      return fallbackApp ? fallbackApp.runtime : null
    },
    get renderer() {
      return fallbackApp ? fallbackApp.renderer : null
    },
    get worker() {
      return fallbackApp ? false : true
    },
    renderStats: () => (fallbackApp ? fallbackApp.renderStats() : cachedStats),
    fetchStats: () => {
      if (fallbackApp) return fallbackApp.fetchStats()
      if (stopped) return Promise.resolve(cachedStats)
      return new Promise<string>((resolve) => {
        const reqId = nextReqId++
        const timer = setTimeout(() => {
          if (pendingStats.delete(reqId)) resolve(cachedStats)
        }, 1000)
        pendingStats.set(reqId, (json) => {
          clearTimeout(timer)
          resolve(json)
        })
        post({ type: 'stats-req', reqId })
      })
    },
    stop() {
      if (stopped) return
      stopped = true
      if (fallbackApp) {
        fallbackApp.stop()
        return
      }
      post({ type: 'stop' })
      cleanupWorkerDom()
      audio.clear()
      for (const [, cb] of pendingStats) cb(cachedStats)
      pendingStats.clear()
      setTimeout(() => worker.terminate(), 20)
    },
  }
}

function bootOnMainThread(ctx: SharedBootCtx): WebApp | null {
  const g = globalThis as any
  const { container, glCanvas, uiCanvas, fpsEl, splash, storage, audio, files, maxRatio, search, mode, options } = ctx
  const uiCtx = uiCanvas.getContext('2d')
  if (!uiCtx) {
    splash.error('浏览器不支持 Canvas 2D，无法运行')
    return null
  }

  const fpsMeter = new FpsMeter(fpsEl)
  const scene = new WebScene()
  {
    const nav = g.navigator ?? {}
    const mobile = options.mobileCaps ?? isMobileDevice(String(nav.userAgent ?? ''), Number(nav.maxTouchPoints ?? 0))
    scene.render.caps = readMobileCaps(search, mobile)
  }
  const governor = new RenderGovernor(scene.render)
  const input = new WebInput()
  const ui = new WebUI(uiCtx as any, createUiImageSource(scene))

  let wantLock = false
  let retryLock = false
  const isLocked = () => document.pointerLockElement === glCanvas
  const requestLock = () => {
    retryLock = false
    if (input.touchMode) {
      retryLock = true
      return
    }
    try {
      const r: any = (glCanvas as any).requestPointerLock()
      if (r && typeof r.catch === 'function') r.catch(() => (retryLock = wantLock))
    } catch {
      retryLock = true
    }
  }

  const platform: WebPlatform = {
    screen: () => [container.clientWidth, container.clientHeight],
    focused: () => document.hasFocus() && document.visibilityState === 'visible',
    cursor: (locked) => {
      const was = wantLock
      wantLock = !!locked
      if (wantLock && !was && !isLocked()) requestLock()
      else if (!wantLock && isLocked()) document.exitPointerLock()
    },
    cursorLocked: () => isLocked(),
  }

  const listeners: [EventTarget, string, any, any?][] = []
  const on = (target: EventTarget, type: string, fn: any, opts?: any) => {
    target.addEventListener(type, fn, opts)
    listeners.push([target, type, fn, opts])
  }

  on(window, 'keydown', (e: KeyboardEvent) => {
    audio.unlock()
    if (!e.repeat) input.keyEvent(e.code, true)
    if (blocksDefault(e.code)) e.preventDefault()
    if (e.isComposing) return
    if (e.key === 'Backspace') input.textEvent('\b')
    else if (e.key === 'Enter') input.textEvent('\n')
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) input.textEvent(e.key)
  })
  on(window, 'keyup', (e: KeyboardEvent) => {
    input.keyEvent(e.code, false)
    if (blocksDefault(e.code)) e.preventDefault()
  })
  on(window, 'compositionend', (e: CompositionEvent) => {
    if (e.data) input.textEvent(e.data)
  })
  const position = (e: MouseEvent): [number, number] => {
    const r = glCanvas.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top]
  }
  on(glCanvas, 'mousedown', (e: MouseEvent) => {
    input.touchMode = false
    container.focus()
    audio.unlock()
    if (retryLock && wantLock) requestLock()
    input.buttonEvent(e.button, true)
    e.preventDefault()
  })
  on(window, 'mouseup', (e: MouseEvent) => input.buttonEvent(e.button, false))
  on(window, 'mousemove', (e: MouseEvent) => {
    const [x, y] = position(e)
    input.moveEvent(x, y, e.movementX || 0, e.movementY || 0)
  })
  const touches = (e: TouchEvent, fn: (id: number, x: number, y: number) => void) => {
    e.preventDefault()
    const r = glCanvas.getBoundingClientRect()
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]
      fn(t.identifier, t.clientX - r.left, t.clientY - r.top)
    }
  }
  on(glCanvas, 'touchstart', (e: TouchEvent) => {
    container.focus()
    audio.unlock()
    touches(e, (id, x, y) => input.touchStart(id, x, y))
  }, { passive: false })
  on(glCanvas, 'touchmove', (e: TouchEvent) => touches(e, (id, x, y) => input.touchMove(id, x, y)), { passive: false })
  const touchEnd = (e: TouchEvent) => {
    audio.unlock()
    touches(e, (id) => input.touchEnd(id))
  }
  on(glCanvas, 'touchend', touchEnd, { passive: false })
  on(glCanvas, 'touchcancel', touchEnd, { passive: false })
  on(glCanvas, 'wheel', (e: WheelEvent) => {
    input.wheelEvent(e.deltaY, e.deltaMode)
    e.preventDefault()
  }, { passive: false })
  on(glCanvas, 'contextmenu', (e: Event) => e.preventDefault())
  on(window, 'blur', () => input.blur())
  on(document, 'visibilitychange', () => {
    if (document.visibilityState !== 'visible') input.blur()
  })
  on(document, 'pointerlockchange', () => {
    if (wantLock && !isLocked()) {
      input.press('escape', true)
      input.press('escape', false)
      wantLock = false
    }
  })

  let host: WebHost | null = null
  let runtime: any = null
  let renderer: WebRenderBackend | null = null
  let frame = 0
  let stopped = false
  let failed = false

  const fail = (error: any) => {
    failed = true
    splash.error(`启动失败：${error?.stack ?? error}`)
  }

  const startWithRenderer = (r: WebRenderBackend) => {
    if (stopped) {
      r.dispose()
      return
    }
    renderer = r
    host = createWebHost({
      files,
      scene,
      input,
      audio,
      text2d: createText2DFactory(),
      ui,
      platform,
      storage,
      loading: (progress, text) => splash.progress(progress, text),
      now: () => performance.now(),
      gfx: renderer.gfx,
    })

    try {
      Promise.resolve(g.pot.createRuntime(host))
        .then((rt: any) => {
          runtime = rt
          return rt.start()
        })
        .then(() => {
          const failures = runtime?.failures ?? []
          if (runtime?.status === 'failed' || failures.length) {
            fail(failures.map((f: any) => `${f.id ?? f.name ?? ''} ${f.error ?? f.message ?? ''}`).join('\n') || runtime?.status)
          } else splash.hide()
        }, fail)
    } catch (error) {
      fail(error)
    }

    let cssW = 0, cssH = 0, ratio = 0
    let last = performance.now()
    let clock = 0
    const resize = () => {
      const w = Math.max(1, container.clientWidth)
      const h = Math.max(1, container.clientHeight)
      const cap = scene.render.pixelRatioCap
      const dpr = Math.min(maxRatio, cap, g.devicePixelRatio || 1)
      if (w === cssW && h === cssH && dpr === ratio) return
      cssW = w
      cssH = h
      ratio = dpr
      glCanvas.width = Math.round(w * dpr)
      glCanvas.height = Math.round(h * dpr)
      uiCanvas.width = Math.round(w * dpr)
      uiCanvas.height = Math.round(h * dpr)
      uiCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ui.invalidate()
    }

    const AXIS_F: [number, number, number] = [0, 0, 1]
    const AXIS_U: [number, number, number] = [0, 1, 0]
    const lisPos: [number, number, number] = [0, 0, 0]
    const lisFwd: [number, number, number] = [0, 0, 0]
    const lisUp: [number, number, number] = [0, 1, 0]
    const diag = new FrameDiag(search, fpsEl, diagTagOf(renderer.kind, false))
    if (diag.on && fpsEl) {
      fpsMeter.silent = true
      fpsEl.style.color = 'rgba(255, 255, 255, 0.9)'
      fpsEl.style.background = 'rgba(0, 0, 0, 0.45)'
    }

    const loop = (t: number) => {
      if (stopped || !renderer) return
      frame = requestAnimationFrame(loop)
      const cap = scene.render.caps.enabled ? scene.render.caps.fps : 0
      if (cap > 0 && t - last < 1000 / cap - 4 && t >= last) return
      const raw = (t - last) / 1000
      const dt = Math.min(0.1, Math.max(0, raw))
      last = t
      const t0 = performance.now()
      fpsMeter.frame(raw)
      governor.update(raw)
      resize()
      try {
        const status = runtime?.status
        if (status === 'starting') runtime.root.loading.pump()
        else if (status === 'running') runtime.tick(dt)
      } catch (error) {
        if (!failed) fail(error)
      }
      const t1 = performance.now()
      clock += dt
      renderer.render(scene, glCanvas.width, glCanvas.height, clock)
      const t2 = performance.now()
      const cam = scene.objects.get(CAMERA_ID)
      if (cam) {
        const q = scene.worldRotation(cam)
        audio.listen(scene.worldPositionInto(cam, lisPos), rotateVectorInto(q, AXIS_F, lisFwd), rotateVectorInto(q, AXIS_U, lisUp))
      }
      ui.render(cssW, cssH)
      input.endFrame()
      if (diag.on) {
        const ck = runtime?.clock
        diag.frame(raw, t1 - t0, t2 - t1, performance.now() - t2, ck?.fixedFrame ?? 0, ck?.fixedDropped ?? 0,
          scene.render.degrade, scene.count(), scene.textures.size, audio.oneshots.length + audio.loops.size, fpsMeter.fps)
      }
    }
    frame = requestAnimationFrame(loop)
  }

  splash.progress(-1, '启动中')
  const cleanupMain = () => {
    for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts)
    listeners.length = 0
  }

  // WebGL2 同步快路径：无需等待异步适配器时立即返回已就绪的 host 与 renderer
  const wantAsyncWgpu = (mode.backend === 'auto' || mode.backend === 'webgpu') && !!g.navigator?.gpu && !!getWebGpuBackendFactory()
  if (!wantAsyncWgpu) {
    const gl = glCanvas.getContext('webgl2', { antialias: false, alpha: false })
    if (!gl) {
      cleanupMain()
      splash.error('浏览器不支持 WebGL2，无法运行')
      return null
    }
    startWithRenderer(new WebRenderer(gl))
  } else {
    selectRenderBackend(glCanvas, mode.backend, g.__potShaders, files).then((r) => {
      if (!r) {
        cleanupMain()
        splash.error('浏览器不支持 WebGPU / WebGL2，无法运行')
        return
      }
      startWithRenderer(r)
    }, (err) => {
      cleanupMain()
      fail(err)
    })
  }

  container.focus()
  const getStats = () => composeRenderStats(scene, renderer, false)
  return {
    get host() {
      return host
    },
    get runtime() {
      return runtime
    },
    get renderer() {
      return renderer
    },
    worker: false,
    renderStats: getStats,
    fetchStats: () => Promise.resolve(getStats()),
    stop() {
      if (stopped) return
      stopped = true
      if (frame) cancelAnimationFrame(frame)
      cleanupMain()
      audio.clear()
      renderer?.dispose()
      renderer = null
      runtime?.stop?.().catch?.(() => {})
    },
  }
}
