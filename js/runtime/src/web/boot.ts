/**
 * Web 启动入口（004 第 20.1、20.7 节）：pot web 生成的 index.html 调 pot.web.boot()。
 * 负责全部 DOM 接线：建画布、键鼠事件、指针锁、requestAnimationFrame 循环；Host 本身在 host.ts（不碰 DOM）。
 * 坐标约定：screen()、mouse() 与界面用 CSS 像素；界面画布按 devicePixelRatio 缩放，3D 画布用设备像素。
 */
import { blocksDefault } from './keys'
import { WebInput } from './input'
import { CAMERA_ID, WebScene } from './scene'
import { texturePixels } from './texture'
import { WebUI } from './ui'
import { WebRenderer } from './gl'
import { AudioContextLike, WebAudio } from './audio'
import { rotateVector } from './math'
import { createWebHost, WebHost, WebPlatform } from './host'

export interface WebBootOptions {
  /** 承载画布的元素，缺省 #pot，没有则用 body */
  container?: HTMLElement | null
  /** 游戏文件表，缺省 globalThis.__potFiles */
  files?: Record<string, string>
  /** 加载提示元素，缺省 #pot-loading */
  loadingElement?: HTMLElement | null
  /** 3D 画布的像素比上限，缺省 2 */
  maxPixelRatio?: number
}

export interface WebApp {
  host: WebHost
  runtime: any
  renderer: WebRenderer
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
  container.appendChild(c)
  return c
}

export function boot(options: WebBootOptions = {}): WebApp | null {
  const g = globalThis as any
  const container = options.container ?? document.getElementById('pot') ?? document.body
  const loadingEl = options.loadingElement ?? document.getElementById('pot-loading')
  const maxRatio = options.maxPixelRatio ?? 2
  const files: Record<string, string> = options.files ?? g.__potFiles ?? {}

  const showMessage = (text: string, error = false) => {
    if (!loadingEl) {
      if (error) console.error(text)
      return
    }
    loadingEl.style.display = ''
    loadingEl.textContent = text
    if (error) loadingEl.classList.add('pot-error')
  }
  const hideMessage = () => {
    if (loadingEl) loadingEl.style.display = 'none'
  }

  if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
  if (container.tabIndex < 0) container.tabIndex = 0
  container.style.outline = 'none'
  container.style.touchAction = 'none'

  const glCanvas = makeCanvas(container, 0)
  const uiCanvas = makeCanvas(container, 1)
  glCanvas.style.touchAction = 'none'
  uiCanvas.style.pointerEvents = 'none'
  // 场景画在离屏目标（MSAA 由 quality.msaa 决定，URP 资产缺省 1），画布本身不需要多重采样
  const gl = glCanvas.getContext('webgl2', { antialias: false, alpha: false })
  const ctx = uiCanvas.getContext('2d')
  if (!gl || !ctx) {
    showMessage('浏览器不支持 WebGL2，无法运行', true)
    return null
  }

  const scene = new WebScene()
  const input = new WebInput()
  // 界面的 i 命令：贴图像素转成 canvas（按贴图对象与 tint 缓存，贴图销毁后自然失效）
  const imageCache = new Map<string, { src: unknown; canvas: HTMLCanvasElement }>()
  const images = (texId: number, tint: string) => {
    const t = scene.textures.get(texId)
    // gfx.bake 的贴图只在 GPU 上，界面（canvas 2D）画不了
    if (!t || t.gpu) return null
    const key = `${texId}|${tint}`
    let e = imageCache.get(key)
    if (!e || e.src !== t) {
      if (imageCache.size > 256) imageCache.clear()
      const canvas = document.createElement('canvas')
      canvas.width = t.width
      canvas.height = t.height
      const c2 = canvas.getContext('2d')
      if (!c2) return null
      c2.putImageData(new ImageData(texturePixels(t, tint), t.width, t.height), 0, 0)
      e = { src: t, canvas }
      imageCache.set(key, e)
    }
    return { image: e.canvas, width: t.width, height: t.height }
  }
  const ui = new WebUI(ctx as any, images)
  const renderer = new WebRenderer(gl)

  // ---- 指针锁 ----
  let wantLock = false
  let retryLock = false
  /** 最近的输入来自触屏：不请求指针锁（手机浏览器不支持或会报错） */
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

  const platform: WebPlatform = {
    screen: () => [container.clientWidth, container.clientHeight],
    focused: () => document.hasFocus() && document.visibilityState === 'visible',
    cursor: (locked) => {
      // 游戏可能每帧都调 cursor(true)：只在由否变是时请求一次，失败的在下一次点击画布时重试
      const was = wantLock
      wantLock = !!locked
      if (wantLock && !was && !isLocked()) requestLock()
      else if (!wantLock && isLocked()) document.exitPointerLock()
    },
    cursorLocked: () => isLocked(),
  }

  let storage: Storage | null = null
  try {
    storage = g.localStorage ?? null
  } catch {}

  const audio = new WebAudio(() => {
    const Ctor = g.AudioContext ?? g.webkitAudioContext
    return Ctor ? (new Ctor() as AudioContextLike) : null
  })

  const host = createWebHost({
    files,
    scene,
    input,
    audio,
    text2d: () => {
      const c = document.createElement('canvas')
      return c.getContext('2d', { willReadFrequently: true }) as any
    },
    ui,
    platform,
    storage,
    loading: (progress, text) => showMessage(`${text || '加载中'} ${Math.round((progress || 0) * 100)}%`),
    now: () => performance.now(),
    gfx: renderer.gfx,
  })

  // ---- 事件 ----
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
    touchMode = false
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
  // 触屏（004 第 20.4 节）：自己处理并 preventDefault，浏览器就不再滚动、缩放，也不补发 mousedown/mouseup
  // （补发的两个事件在手指抬起后一起到达，落在同一帧里）
  const touches = (e: TouchEvent, fn: (id: number, x: number, y: number) => void) => {
    e.preventDefault()
    const r = glCanvas.getBoundingClientRect()
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]
      fn(t.identifier, t.clientX - r.left, t.clientY - r.top)
    }
  }
  on(glCanvas, 'touchstart', (e: TouchEvent) => {
    touchMode = true
    container.focus()
    audio.unlock()
    touches(e, (id, x, y) => input.touchStart(id, x, y, container.clientWidth))
  }, { passive: false })
  on(glCanvas, 'touchmove', (e: TouchEvent) => touches(e, (id, x, y) => input.touchMove(id, x, y)), { passive: false })
  const touchEnd = (e: TouchEvent) => {
    // iOS 只认 touchend 为解锁音频的手势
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
    // 浏览器用 Esc 解除指针锁时页面收不到 Esc 的 keydown：补一次 escape 边沿，游戏的暂停逻辑照常触发
    if (wantLock && !isLocked()) {
      input.press('escape', true)
      input.press('escape', false)
      wantLock = false
    }
  })

  // ---- 运行时 ----
  let runtime: any
  let failed = false
  const fail = (error: any) => {
    failed = true
    showMessage(`启动失败：${error?.stack ?? error}`, true)
  }
  showMessage('加载中…')
  try {
    Promise.resolve(g.pot.createRuntime(host))
      .then((r: any) => {
        runtime = r
        return r.start()
      })
      .then(() => {
        const failures = runtime?.failures ?? []
        if (runtime?.status === 'failed' || failures.length) {
          fail(failures.map((f: any) => `${f.id ?? f.name ?? ''} ${f.error ?? f.message ?? ''}`).join('\n') || runtime?.status)
        } else hideMessage()
      }, fail)
  } catch (error) {
    fail(error)
  }

  // ---- 逐帧 ----
  let cssW = 0, cssH = 0, ratio = 0
  let last = performance.now()
  /** 着色器时间（_Time.y，秒） */
  let clock = 0
  let frame = 0
  let stopped = false
  const resize = () => {
    const w = Math.max(1, container.clientWidth)
    const h = Math.max(1, container.clientHeight)
    const dpr = Math.min(maxRatio, g.devicePixelRatio || 1)
    if (w === cssW && h === cssH && dpr === ratio) return
    cssW = w
    cssH = h
    ratio = dpr
    glCanvas.width = Math.round(w * dpr)
    glCanvas.height = Math.round(h * dpr)
    uiCanvas.width = Math.round(w * dpr)
    uiCanvas.height = Math.round(h * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ui.invalidate()
  }
  const loop = (t: number) => {
    if (stopped) return
    frame = requestAnimationFrame(loop)
    const dt = Math.min(0.1, Math.max(0, (t - last) / 1000))
    last = t
    resize()
    try {
      const status = runtime?.status
      if (status === 'starting') runtime.root.loading.pump()
      else if (status === 'running') runtime.tick(dt)
    } catch (error) {
      if (!failed) fail(error)
    }
    host.particles.update(dt)
    clock += dt
    renderer.render(scene, glCanvas.width, glCanvas.height, host.particles, clock)
    const cam = scene.objects.get(CAMERA_ID)
    if (cam) {
      const q = scene.worldRotation(cam)
      audio.listen(scene.worldPosition(cam), rotateVector(q, [0, 0, 1]), rotateVector(q, [0, 1, 0]))
    }
    ui.render(cssW, cssH)
    input.endFrame()
  }
  frame = requestAnimationFrame(loop)
  container.focus()

  const app: WebApp = {
    host,
    get runtime() {
      return runtime
    },
    renderer,
    stop() {
      stopped = true
      cancelAnimationFrame(frame)
      for (const [target, type, fn, opts] of listeners) target.removeEventListener(type, fn, opts)
      audio.clear()
      runtime?.stop?.().catch?.(() => {})
    },
  }
  g.__potApp = app
  return app
}
