/**
 * Web 原生宿主渲染后端统一契约（009 第 1.1 节）。
 * 解耦 boot.ts / worker-runtime.ts / host.ts 与具体图形 API（WebGL2 / WebGPU），
 * 并提供兼容 HTMLCanvasElement 与 OffscreenCanvas 的 2D 辅助工具。
 */
import type { WebScene } from './scene'
import { texturePixels } from './texture'
import type { Text2DLike } from './text'
import type { ImageSource } from './ui'

/** 兼容主线程 HTMLCanvasElement 与 Worker 内 OffscreenCanvas 的最小画布接口 */
export interface CanvasLike {
  width: number
  height: number
  getContext(contextId: string, options?: any): any
}

export interface WebGfxBackend {
  readonly backendName: 'webgl2' | 'webgpu'
  attach(scene: WebScene): void
  program(name: string, vs: string, fs: string): string
  destroyProgram(name: string): void
  bind(id: number, program: string, flags: number, queue: number, shadows: number): void
  uniform(id: number, name: string, n: number, x: number, y: number, z: number, w: number): void
  uniformArray(id: number, name: string, data: ArrayBuffer | ArrayBufferView): void
  texture(id: number, name: string, tex: number): void
  instances(id: number, count: number, layout: string, data: ArrayBuffer | ArrayBufferView): string
  bakeBegin(): number
  bake(bind: number, program: string, width: number, height: number, targets: string, blend: number): string
  post(json: string): string
  postEnable(pass: number, on: boolean): string
  inspect?(filterJson?: string): string
}

export interface WebRenderBackend {
  readonly kind: 'webgl2' | 'webgpu'
  readonly gfx: WebGfxBackend
  render(scene: WebScene, width: number, height: number, timeSec: number): void
  extraStats?(): Record<string, number | string | boolean>
  dispose(): void
}

/**
 * 创建兼容 Worker 与主线程的离屏 2D 画布及上下文：
 * 优先使用 OffscreenCanvas（Worker 与现代浏览器主线程均可用），回退到 document.createElement('canvas')。
 */
export function createCanvas2D(width = 32, height = 32, willReadFrequently = false): { canvas: CanvasLike; ctx: any } | null {
  const g = globalThis as any
  let canvas: CanvasLike | null = null
  if (typeof g.OffscreenCanvas === 'function') {
    try {
      canvas = new g.OffscreenCanvas(Math.max(1, width), Math.max(1, height))
    } catch {
      canvas = null
    }
  }
  if (!canvas && typeof g.document?.createElement === 'function') {
    const el = g.document.createElement('canvas') as CanvasLike
    el.width = Math.max(1, width)
    el.height = Math.max(1, height)
    canvas = el
  }
  if (!canvas) return null
  const ctx = willReadFrequently ? canvas.getContext('2d', { willReadFrequently: true }) : canvas.getContext('2d')
  return ctx ? { canvas, ctx } : null
}

/** 供 WebHostOptions.text2d 使用的离屏文字测量/栅格化上下文工厂 */
export function createText2DFactory(): () => Text2DLike | null {
  return () => createCanvas2D(32, 32, true)?.ctx ?? null
}

/** 供 WebUI 使用的贴图转 2D 图像缓存（兼容 OffscreenCanvas 与 HTMLCanvasElement） */
export function createUiImageSource(scene: WebScene): ImageSource {
  const imageCache = new Map<string, { src: unknown; canvas: CanvasLike }>()
  const g = globalThis as any
  return (texId: number, tint: string) => {
    const t = scene.textures.get(texId)
    // gfx.bake 的贴图只在 GPU 上，界面（Canvas 2D）画不了
    if (!t || t.gpu) return null
    const key = `${texId}|${tint}`
    let e = imageCache.get(key)
    if (!e || e.src !== t) {
      if (imageCache.size > 256) imageCache.clear()
      const pair = createCanvas2D(t.width, t.height, false)
      if (!pair) return null
      const pixels = texturePixels(t, tint)
      let imgData: any
      if (typeof g.ImageData === 'function') {
        imgData = new g.ImageData(pixels, t.width, t.height)
      } else if (typeof pair.ctx.createImageData === 'function') {
        imgData = pair.ctx.createImageData(t.width, t.height)
        imgData.data.set(pixels)
      } else return null
      pair.ctx.putImageData(imgData, 0, 0)
      e = { src: t, canvas: pair.canvas }
      imageCache.set(key, e)
    }
    return { image: e.canvas, width: t.width, height: t.height }
  }
}

/** 诊断条前缀标签（009 第 5.3 节），例如 [wgpu·W] 或 [gl2·M] */
export function diagTagOf(backend: 'webgpu' | 'webgl2', worker: boolean): string {
  return `[${backend === 'webgpu' ? 'wgpu' : 'gl2'}·${worker ? 'W' : 'M'}]`
}

/** 组装包含后端类型、Worker 状态及扩展计数器的 renderStats JSON */
export function composeRenderStats(scene: WebScene, renderer: WebRenderBackend | null, worker: boolean): string {
  let base: Record<string, any> = {}
  try {
    base = JSON.parse(scene.render.stats())
  } catch {}
  const extra = renderer?.extraStats?.() ?? {}
  return JSON.stringify({
    ...base,
    backend: renderer?.kind ?? 'webgl2',
    worker,
    bundleHits: 0,
    dynamicDraws: 0,
    uboUploadBytes: 0,
    ...extra,
  })
}
