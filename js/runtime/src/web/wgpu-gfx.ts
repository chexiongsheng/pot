/**
 * 纯 TS WebGPU 运行时着色器后端（009 第 3、4 节，M9.4）：
 * 消费构建期 wgsl-cook.js 预编译的 globalThis.__potShaders，零运行时 WASM。
 * 完整实现 program / bind / uniform / uniformArray / texture / instances / bake（含 MRT）/ post（含 history 与深度输入）/ drawDepth / inspect。
 */
import { primitiveMesh } from './geometry'
import {
  BakeTarget, boundsVisible, F_BLEND_SHIFT, F_CULL_MASK, F_DEPTH_WRITE, F_FRONT_CCW, F_NO_DEPTH_TEST,
  F_NO_FRUSTUM_CULL, F_REVERSED_Z, F_SCENE_DEPTH, frameLights, GFX_MAX_LIGHTS, GfxLight, InstanceLayout,
  parseFlags, parseInstanceLayout, parsePost, parseTargets, pickLightsInto, PostChainCfg, postTargetSize,
  PostTargetCfg, USER_MASK, worldBounds,
} from './gfx'
import { invert, multiply, srgbToLinear } from './math'
import { computeTangents } from './mesh'
import { evalSH } from './render'
import type { WebObject, WebScene } from './scene'
import type { PrecompiledWgslEntry } from './worker-protocol'
import {
  boundsVisibleZeroToOne, interleaveMeshVertices, registerWgpuGfxFactory,
  W_BUF, W_STAGE, W_TEX, WgpuGfxDriver, WgpuPassInfo, WgpuPostSurface,
} from './wgpu'

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
const ZERO64 = new Float32Array(64)
const ZERO16 = new Float32Array(16)

const DEPTH_ONLY_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> uMvp: mat4x4<f32>;
@vertex fn vs(@location(0) aPos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return uMvp * vec4<f32>(aPos, 1.0);
}
`

function normalizeShaderSource(s: string): string {
  return String(s ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/** 计算与构建期 wgsl-cook.js 逐位一致的 FNV-1a 64 位哈希键 */
export function computeWgslShaderKey(vs: string, fs: string): string {
  const text = normalizeShaderSource(vs) + '\0' + normalizeShaderSource(fs)
  let h = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * prime) & mask
  }
  return h.toString(16).padStart(16, '0')
}

function floatFormat(comps: number): string {
  return comps <= 1 ? 'float32' : comps === 2 ? 'float32x2' : comps === 3 ? 'float32x3' : 'float32x4'
}

function lin3(c: ArrayLike<number>): [number, number, number] {
  return [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])]
}

const FRAME_ONLY_BUILTINS = new Set([
  'pot_View', 'pot_Proj', 'pot_ViewProj', 'pot_CameraPos', 'pot_Time', 'pot_ScreenSize',
  'pot_SunDir', 'pot_SunColor', 'pot_AmbientSky', 'pot_AmbientEquator', 'pot_AmbientGround',
  'pot_Fog', 'pot_FogParams', 'pot_Env', 'pot_Planar', 'pot_PlanarVP',
  'pot_ScreenVP', 'pot_ScreenInvVP', 'pot_DepthParams', 'pot_Camera', 'pot_Resolution',
  'pot_ShadowMatrix', 'pot_ShadowSpheres', 'pot_ShadowParams',
])

interface CompiledUniformField {
  name: string
  baseWord: number
  wordSpan: number
  comps: number
  cols: number
  arraySize: number
  baseKind: number
  frameBuiltin: boolean
  lightBuiltin: boolean
}

interface WgpuGfxProgram {
  name: string
  vs: string
  fs: string
  key: string
  entry: PrecompiledWgslEntry
  fields: CompiledUniformField[]
  frameFields: CompiledUniformField[]
  objFields: CompiledUniformField[]
  hasLightFields: boolean
  vsMod: any
  fsMod: any
  texBgl: any
  pipeLayout: any
  stride: number
  serial: number
  frameTemplate?: Uint32Array
}

interface WgpuGfxBinding {
  program: string
  flags: number
  queue: number
  shadows: boolean
  uniforms: Map<string, Float32Array>
  textures: Map<string, number>
  inst: { count: number; layout: InstanceLayout; buffer: any; serial: number } | null
  texVersion: number
  uniformVersion: number
  cachedBgKey?: string
  cachedBg?: any
  cachedStamp?: number
  cachedMeshSerial?: number
  cachedMin?: [number, number, number]
  cachedMax?: [number, number, number]
  cachedDet?: number
  cachedInv?: Float32Array
  cachedNorm?: Float32Array
}

interface WgpuGfxMesh {
  version: number
  count: number
  min: [number, number, number]
  max: [number, number, number]
  vbo: any
  ibo: any
  customAttrs: Map<string, { buf: any; size: number }>
  serial: number
}

interface PostRT extends WgpuPostSurface {
  sampler: any
}

interface PostTargetState {
  cfg: PostTargetCfg
  rts: (PostRT | null)[]
  cur: number
  fresh: boolean
}

interface PostChainState {
  cfg: PostChainCfg
  inputs: [string, string][][]
  targets: Map<string, PostTargetState>
  disabled: boolean[]
  empties: (WgpuGfxBinding | null)[]
}

interface UboSlabPage {
  buf: any
  bg: any
  cap: number
  cursor: number
}

interface StaticGfxRecord {
  id: number
  b: WgpuGfxBinding
  p: WgpuGfxProgram
  m: WgpuGfxMesh
  wordOffset: number
  byteOffset: number
  min: [number, number, number]
  max: [number, number, number]
  uniVer: number
}

interface StaticGfxBundle {
  key: string
  count: number
  totalBytes: number
  uboBuf: any
  uboBg: any
  cpuBuf: ArrayBuffer
  cpuF32: Float32Array
  cpuI32: Int32Array
  cpuU32: Uint32Array
  programs: WgpuGfxProgram[]
  records: StaticGfxRecord[]
  lightSig: string
  bundle: any
}

export class WebGpuGfx implements WgpuGfxDriver {
  readonly backendName = 'webgpu' as const
  device: any
  scene: WebScene | null = null
  lastDraws = 0
  lastBundleHits = 0
  lastUboBytes = 0

  private helpers: Parameters<Parameters<typeof registerWgpuGfxFactory>[0] & Function>[1]
  private shaders: Record<string, PrecompiledWgslEntry>
  private programs = new Map<string, WgpuGfxProgram>()
  readonly binds = new Map<number, WgpuGfxBinding>()
  private meshes = new Map<string, WgpuGfxMesh | null>()
  private pipelines = new Map<string, any>()
  private builtins = new Map<string, Float32Array>()
  private staticBindVersion = 0
  private staticBundles = new Map<string, StaticGfxBundle>()

  private uboBgl: any
  private uboPages: UboSlabPage[] = []
  private bakeUbo: any
  private bakeUboBg: any
  private bakeUboCap = 4096
  private zeroVbo: any
  private linearClampSampler: any
  private nearestClampSampler: any
  private samplerCache = new Map<string, any>()

  private depthMod: any = null
  private depthPipe: any = null
  private quadMesh: WgpuGfxMesh | null = null
  private baked = new Map<number, { tex: any; view: any; sampler: any }>()
  private chain: PostChainState | null = null
  private postScene: PostRT | null = null

  private serial = 0
  private nextBake = -1
  private lastTime = -1
  private dt = 0
  private frameCount = 0
  private lastPass: WgpuPassInfo | null = null

  private scratchBuf = new ArrayBuffer(4096)
  private scratchF32 = new Float32Array(this.scratchBuf)
  private scratchI32 = new Int32Array(this.scratchBuf)
  private scratchU32 = new Uint32Array(this.scratchBuf)

  private pickIdx = new Int32Array(GFX_MAX_LIGHTS)
  private pickScore = new Float64Array(GFX_MAX_LIGHTS)
  private lightBuf: GfxLight[] = []
  private lightN = 0
  private mvp = new Float32Array(16)
  private dead: number[] = []

  constructor(device: any, helpers: any) {
    this.device = device
    this.helpers = helpers
    this.shaders = helpers.shaders ?? (globalThis as any).__potShaders ?? {}
    this.initDeviceResources()
  }

  private initDeviceResources(): void {
    const dev = this.device
    this.uboBgl = dev.createBindGroupLayout({
      entries: [{
        binding: 0,
        visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT,
        buffer: { type: 'uniform', hasDynamicOffset: true },
      }],
    })
    this.uboPages = [this.makeUboPage(65536)]
    this.bakeUbo = dev.createBuffer({ size: this.bakeUboCap, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    this.bakeUboBg = dev.createBindGroup({
      layout: this.uboBgl,
      entries: [{ binding: 0, resource: { buffer: this.bakeUbo, offset: 0, size: 4096 } }],
    })
    this.zeroVbo = dev.createBuffer({ size: 256, usage: W_BUF.VERTEX | W_BUF.COPY_DST })
    this.linearClampSampler = dev.createSampler({
      magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge',
    })
    this.nearestClampSampler = dev.createSampler({
      magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    })
  }

  onDeviceReplaced(newDevice: any): void {
    this.device = newDevice
    this.pipelines.clear()
    this.samplerCache.clear()
    this.meshes.clear()
    this.quadMesh = null
    this.depthMod = null
    this.depthPipe = null
    this.postScene = null
    this.freeStaticBundles()
    if (this.chain) {
      for (const t of this.chain.targets.values()) {
        t.rts = [null, null]
        t.fresh = true
      }
    }
    this.initDeviceResources()
    // 重建已登记着色器模块
    const prev = [...this.programs.values()]
    this.programs.clear()
    for (const p of prev) this.program(p.name, p.vs, p.fs)
  }

  private makeUboPage(cap: number): UboSlabPage {
    const buf = this.device.createBuffer({ size: cap, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    // 单次绑定窗口上限 4096 字节（足够容纳全部内置 + 自定义 uniform）
    const win = Math.min(cap, 4096)
    const bg = this.device.createBindGroup({
      layout: this.uboBgl,
      entries: [{ binding: 0, resource: { buffer: buf, offset: 0, size: win } }],
    })
    return { buf, bg, cap, cursor: 0 }
  }

  private allocUboSlot(data: Uint8Array, byteLen: number): { bg: any; offset: number } {
    const stride = Math.max(256, (byteLen + 255) & ~255)
    // 确保动态偏移 + 4096 绑定窗口不超出缓冲末尾
    const tailPad = 4096
    let page = this.uboPages[this.uboPages.length - 1]
    if (page.cursor + stride + tailPad > page.cap) {
      page = this.makeUboPage(Math.max(page.cap * 2, stride + tailPad + 65536))
      this.uboPages.push(page)
    }
    const offset = page.cursor
    page.cursor += stride
    this.device.queue.writeBuffer(page.buf, offset, data.buffer, data.byteOffset, byteLen)
    this.lastUboBytes += byteLen
    return { bg: page.bg, offset }
  }

  attach(scene: WebScene): void {
    this.scene = scene
  }

  beginFrame(time: number): void {
    this.dt = this.lastTime < 0 ? 0 : Math.max(0, time - this.lastTime)
    this.lastTime = time
    this.frameCount++
    this.lastDraws = 0
    this.lastBundleHits = 0
    this.lastUboBytes = 0

    // 合并上一帧扩容出的多个 UBO 页，避免后续每帧分页
    if (this.uboPages.length > 1) {
      let total = 0
      for (const pg of this.uboPages) {
        total += pg.cursor
        pg.buf.destroy?.()
      }
      this.uboPages = [this.makeUboPage(Math.max(65536, total * 2 + 8192))]
    } else if (this.uboPages.length === 1) {
      this.uboPages[0].cursor = 0
    }
    if (this.baked.size) this.sweepBaked()
  }

  framePass(pass: WgpuPassInfo): void {
    this.lastPass = pass
  }

  program(name: string, vs: string, fs: string): string {
    const old = this.programs.get(name)
    if (old && old.vs === vs && old.fs === fs) return ''
    const shaders = (globalThis as any).__potShaders ?? this.shaders
    const key = computeWgslShaderKey(vs, fs)
    const entry: PrecompiledWgslEntry | undefined = shaders?.[key]
    if (!entry) {
      return `[wgsl] 缺少预编译 WGSL 着色器条目 ${name} (key=${key})，请重新执行 pot-dev web 构建`
    }

    const dev = this.device
    const vsMod = dev.createShaderModule({ label: `${name}:vs`, code: entry.vs })
    const fsMod = dev.createShaderModule({ label: `${name}:fs`, code: entry.fs })

    const texEntries: any[] = []
    for (const [, texBind, smpBind, kind] of entry.samplers) {
      if (kind === 'depth2d') {
        texEntries.push({ binding: texBind, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, texture: { sampleType: 'depth' } })
      } else if (kind === 'cube') {
        texEntries.push(
          { binding: texBind, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, texture: { viewDimension: 'cube', sampleType: 'float' } },
          { binding: smpBind, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
        )
      } else {
        texEntries.push(
          { binding: texBind, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
          { binding: smpBind, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
        )
      }
    }
    const texBgl = dev.createBindGroupLayout({ entries: texEntries })
    const pipeLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.uboBgl, texBgl] })
    const stride = Math.max(256, (entry.ubSize + 255) & ~255)

    const fields: CompiledUniformField[] = []
    const frameFields: CompiledUniformField[] = []
    const objFields: CompiledUniformField[] = []
    let hasLightFields = false
    for (const [uname, meta] of Object.entries(entry.uniforms)) {
      const [byteOff, comps, cols, arraySize, , , baseKind] = meta
      const wordSpan = cols === 4 ? 16 * arraySize : cols === 3 ? 12 * arraySize : cols === 2 ? 4 : arraySize > 1 ? 4 * arraySize : comps
      const frameBuiltin = FRAME_ONLY_BUILTINS.has(uname)
      const lightBuiltin = uname.startsWith('pot_Light')
      if (lightBuiltin) hasLightFields = true
      const cf: CompiledUniformField = {
        name: uname, baseWord: byteOff >> 2, wordSpan, comps, cols, arraySize, baseKind, frameBuiltin, lightBuiltin,
      }
      fields.push(cf)
      if (frameBuiltin) frameFields.push(cf)
      else objFields.push(cf)
    }

    this.programs.set(name, {
      name, vs, fs, key, entry, fields, frameFields, objFields, hasLightFields,
      vsMod, fsMod, texBgl, pipeLayout, stride, serial: ++this.serial,
      frameTemplate: new Uint32Array(entry.ubSize >> 2),
    })
    this.staticBindVersion++
    return ''
  }

  destroyProgram(name: string): void {
    if (this.programs.delete(name)) this.staticBindVersion++
  }

  find(id: number): WgpuGfxBinding | undefined {
    return this.binds.get(id)
  }

  bind(id: number, program: string, flags: number, queue: number, shadows: number): void {
    const old = this.binds.get(id)
    if (!program) {
      if (old) {
        this.release(id, old)
        this.staticBindVersion++
      }
      return
    }
    if (old) {
      if (old.program !== program || old.flags !== (flags >>> 0) || old.queue !== queue) {
        this.staticBindVersion++
      }
      old.program = program
      old.flags = flags >>> 0
      old.queue = queue
      old.shadows = shadows !== 0
      return
    }
    this.binds.set(id, {
      program, flags: flags >>> 0, queue, shadows: shadows !== 0,
      uniforms: new Map(), textures: new Map(), inst: null, texVersion: 0, uniformVersion: 0,
    })
    this.staticBindVersion++
  }

  uniform(id: number, name: string, _n: number, x: number, y: number, z: number, w: number): void {
    const b = this.binds.get(id)
    if (!b) return
    let a = b.uniforms.get(name)
    if (!a || a.length !== 4) {
      b.uniforms.set(name, (a = new Float32Array(4)))
    } else if (a[0] === x && a[1] === y && a[2] === z && a[3] === w) {
      return
    }
    a[0] = x; a[1] = y; a[2] = z; a[3] = w
    b.uniformVersion++
  }

  uniformArray(id: number, name: string, data: ArrayBuffer | ArrayBufferView): void {
    const b = this.binds.get(id)
    if (!b) return
    const n = (data.byteLength & ~3) >> 2
    const src = ArrayBuffer.isView(data)
      ? ((data.byteOffset & 3) === 0
          ? new Float32Array(data.buffer as ArrayBuffer, data.byteOffset, n)
          : new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + n * 4) as ArrayBuffer))
      : new Float32Array(data, 0, n)
    let a = b.uniforms.get(name)
    if (!a || a.length !== n) b.uniforms.set(name, (a = new Float32Array(n)))
    a.set(src)
    b.uniformVersion++
  }

  texture(id: number, name: string, tex: number): void {
    const b = this.binds.get(id)
    if (!b) return
    if (tex) b.textures.set(name, tex)
    else b.textures.delete(name)
    b.texVersion++
    this.staticBindVersion++
  }

  instances(id: number, count: number, layout: string, data: ArrayBuffer | ArrayBufferView): string {
    const b = this.binds.get(id)
    if (!b) return '实体没有绑定运行时着色器，先调用 shader()'
    if (count <= 0) {
      if (b.inst) {
        b.inst.buffer.destroy?.()
        b.inst = null
        this.staticBindVersion++
      }
      return ''
    }
    const parsed = parseInstanceLayout(layout)
    if (typeof parsed === 'string') return parsed
    const needBytes = parsed.floats * count * 4
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data)
    if (bytes.byteLength < needBytes) return `实例数据长度不足：需要 ${parsed.floats * count} 个 float`

    let buffer = b.inst?.buffer
    if (!buffer || buffer.size < needBytes) {
      buffer?.destroy?.()
      buffer = this.device.createBuffer({
        size: Math.max(64, (needBytes + 255) & ~255),
        usage: W_BUF.VERTEX | W_BUF.COPY_DST,
      })
    }
    this.device.queue.writeBuffer(buffer, 0, bytes.buffer, bytes.byteOffset, needBytes)
    const sameLayout = b.inst && b.inst.layout.items.map((i) => `${i.name}:${i.comps}`).join(';') === parsed.items.map((i) => `${i.name}:${i.comps}`).join(';')
    b.inst = { count, layout: parsed, buffer, serial: sameLayout ? b.inst!.serial : ++this.serial }
    return ''
  }

  bound(id: number): boolean { return this.binds.has(id) }
  casts(id: number): boolean {
    const b = this.binds.get(id)
    return !!b && b.shadows && !b.inst
  }
  noCull(id: number): boolean {
    const b = this.binds.get(id)
    return !!b && (b.flags & F_NO_FRUSTUM_CULL) !== 0
  }

  private release(id: number, b: WgpuGfxBinding): void {
    b.inst?.buffer.destroy?.()
    this.binds.delete(id)
  }

  // ---- 烘焙（支持单目标与 MRT 多目标） ----

  bakeBegin(): number {
    const id = this.nextBake
    this.nextBake = this.nextBake <= -0x3fffffff ? -1 : this.nextBake - 1
    this.binds.set(id, { program: '', flags: 0, queue: 0, shadows: false, uniforms: new Map(), textures: new Map(), inst: null, texVersion: 0, uniformVersion: 0 })
    return id
  }

  private resolveTargetFormat(name: string): string {
    switch (name) {
      case 'srgb': return 'rgba8unorm-srgb'
      case 'rgba16f':
      case 'rgba32f': return 'rgba16float'
      case 'r8': return 'r8unorm'
      case 'rg8': return 'rg8unorm'
      default: return 'rgba8unorm'
    }
  }

  private getSampler(clamp: boolean, filter: number, mip: boolean, aniso: number): any {
    const key = `${clamp ? 1 : 0}|${filter}|${mip ? 1 : 0}|${aniso}`
    let s = this.samplerCache.get(key)
    if (s) return s
    const addr = clamp ? 'clamp-to-edge' : 'repeat'
    const mag = filter === 0 ? 'nearest' : 'linear'
    const mipMode = !mip || filter <= 1 ? 'nearest' : 'linear'
    const maxAnisotropy = mip && filter >= 2 && mag === 'linear' ? Math.max(1, Math.min(16, aniso || 1)) : 1
    s = this.device.createSampler({
      addressModeU: addr, addressModeV: addr,
      magFilter: mag, minFilter: mag, mipmapFilter: mipMode,
      maxAnisotropy,
    })
    this.samplerCache.set(key, s)
    return s
  }

  bake(id: number, program: string, width: number, height: number, targets: string, blend: number): string {
    const b = id < 0 ? this.binds.get(id) : undefined
    if (!b) return '!无效的烘焙句柄'
    this.binds.delete(id)
    const scene = this.scene
    const p = this.programs.get(program ?? '')
    if (!scene) return '!没有场景'
    if (!p) return '!程序不存在：' + program
    if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192)) return `!尺寸无效：${width}x${height}`
    width = Math.trunc(width)
    height = Math.trunc(height)
    const specs = parseTargets(targets)
    if (typeof specs === 'string') return '!' + specs

    const dev = this.device
    const made = specs.map((s: BakeTarget) => {
      const format = this.resolveTargetFormat(s.format)
      const mips = s.mip ? Math.floor(Math.log2(Math.max(1, width, height))) + 1 : 1
      const tex = dev.createTexture({
        size: [width, height],
        mipLevelCount: mips,
        format,
        usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
      })
      const view = tex.createView()
      const mip0View = tex.createView({ baseMipLevel: 0, mipLevelCount: 1 })
      const sampler = this.getSampler(s.clamp, s.filter, mips > 1, s.aniso)
      return { tex, view, mip0View, sampler, format, mips, spec: s }
    })

    const restore = this.fullscreenBuiltins(width, height)
    this.vec('pot_Time', Math.max(0, this.lastTime), this.dt, this.frameCount, Math.max(0, this.lastTime))
    const lp = this.lastPass
    const passInfo: WgpuPassInfo | null = lp ? { ...lp, reflecting: true, shadow: null, shadowView: null, sceneDepthView: null } : null

    const uboBytes = this.packProgramUniforms(p, b, null)
    if (p.entry.ubSize > this.bakeUboCap) {
      this.bakeUbo.destroy?.()
      this.bakeUboCap = Math.max(4096, (p.entry.ubSize + 255) & ~255)
      this.bakeUbo = dev.createBuffer({ size: this.bakeUboCap, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
      this.bakeUboBg = dev.createBindGroup({
        layout: this.uboBgl,
        entries: [{ binding: 0, resource: { buffer: this.bakeUbo, offset: 0, size: Math.min(this.bakeUboCap, 4096) } }],
      })
    }
    dev.queue.writeBuffer(this.bakeUbo, 0, uboBytes.buffer, 0, p.entry.ubSize)

    const enc = dev.createCommandEncoder({ label: `pot-bake:${program}` })
    const rpass = enc.beginRenderPass({
      colorAttachments: made.map((m) => ({
        view: m.mip0View,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      })),
    })

    const flags = 2 | ((blend & 3) << F_BLEND_SHIFT) | F_NO_DEPTH_TEST
    this.encodeDraw(
      rpass, scene, b, p, this.quad(), flags, passInfo, 2, null, null,
      made.map((m) => m.format), null, 1,
      { bg: this.bakeUboBg, offset: 0 },
    )
    rpass.end()

    for (const m of made) {
      if (m.mips > 1) this.helpers.generateMipmaps(enc, m.tex, m.format, width, height, m.mips, 1)
    }
    dev.queue.submit([enc.finish()])
    restore()

    return made.map((m) => {
      const gpuHandle = { tex: m.tex, view: m.view, sampler: m.sampler }
      const tid = scene.textures.adopt(gpuHandle, width, height, m.mips > 1, m.spec.clamp ? 1 : 0, m.spec.filter, m.spec.aniso)
      this.baked.set(tid, gpuHandle)
      return tid
    }).join(',')
  }

  private sweepBaked(): void {
    const s = this.scene
    if (!s) return
    for (const [id, h] of this.baked) {
      if (s.textures.get(id)?.gpu === h) continue
      h.tex.destroy?.()
      this.baked.delete(id)
    }
  }

  // ---- 后处理链 ----

  post(json: string): string {
    this.releasePost()
    if (!json) return ''
    const r = parsePost(json)
    if (typeof r === 'string') return r
    const targets = new Map<string, PostTargetState>()
    for (const t of r.cfg.targets) targets.set(t.name, { cfg: t, rts: [null, null], cur: 0, fresh: true })
    this.chain = {
      cfg: r.cfg, inputs: r.inputs, targets,
      disabled: r.cfg.passes.map(() => false),
      empties: r.cfg.passes.map(() => null),
    }
    return ''
  }

  postEnable(pass: number, on: boolean): string {
    const c = this.chain
    if (!c) return '当前没有后处理链'
    if (!(pass >= 0 && pass < c.cfg.passes.length)) return 'pass 下标越界：' + pass
    pass = Math.trunc(pass)
    if (c.disabled[pass] === !on) return ''
    c.disabled[pass] = !on
    const out = c.cfg.passes[pass].output
    const t = c.targets.get(out)
    if (!on && out !== 'screen' && t && t.cfg.history === 0) t.fresh = true
    return ''
  }

  postStage(): number {
    return this.chain ? (this.chain.cfg.stage === 1 ? 1 : 0) : -1
  }

  wantsDepth(): boolean {
    const c = this.chain
    if (c && c.inputs.some((ins, i) => !c.disabled[i] && ins.some(([, t]) => t === 'depth'))) return true
    for (const [id, b] of this.binds) {
      if (id < 0 || b.queue !== 1) continue
      const p = this.programs.get(b.program)
      if (p && p.entry.samplers.some(([sn]) => sn === 'pot_SceneDepth')) return true
    }
    return false
  }

  private ensurePostRT(rt: PostRT | null, w: number, h: number, formatName: string, filter: number): { rt: PostRT; created: boolean } {
    const format = this.resolveTargetFormat(formatName)
    if (rt && rt.w === w && rt.h === h && rt.format === format) return { rt, created: false }
    rt?.tex.destroy?.()
    const tex = this.device.createTexture({
      size: [w, h],
      format,
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
    })
    const sampler = filter === 0 ? this.nearestClampSampler : this.linearClampSampler
    return { rt: { tex, view: tex.createView(), w, h, format, sampler }, created: true }
  }

  runPost(
    encoder: any,
    screen: WgpuPostSurface,
    copy: (srcView: any, dstView: any, dstFormat: string) => void,
    depthView: any | null,
  ): void {
    const c = this.chain
    const scene = this.scene
    const lp = this.lastPass
    if (!c || !scene || !lp) return

    const W = Math.max(1, screen.w), H = Math.max(1, screen.h)
    const usesScene = c.inputs.some((ins, i) => !c.disabled[i] && ins.some(([, t]) => t === 'scene'))
    if (usesScene) {
      this.postScene = this.ensurePostRT(this.postScene, W, H, 'rgba16f', 1).rt
      copy(screen.view, this.postScene.view, this.postScene.format)
    }

    for (const t of c.targets.values()) {
      const [tw, th] = postTargetSize(t.cfg, W, H)
      for (let i = 0; i < (t.cfg.history ? 2 : 1); i++) {
        const res = this.ensurePostRT(t.rts[i], tw, th, t.cfg.format, t.cfg.filter)
        t.rts[i] = res.rt
        if (res.created) t.fresh = true
      }
      if (t.fresh) {
        for (const rt of t.rts) {
          if (!rt) continue
          encoder.beginRenderPass({
            colorAttachments: [{ view: rt.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
          }).end()
        }
        t.fresh = false
      }
    }

    const passInfo: WgpuPassInfo = { ...lp, sceneDepthView: null }
    this.frameBuiltins(scene, passInfo)
    let savedLight = 0
    {
      const lb = this.buf('pot_LightCount', 4)
      savedLight = lb[0]
      lb[0] = 0
    }
    this.set('pot_Model', IDENTITY)
    this.set('pot_ModelInv', IDENTITY)
    this.set('pot_NormalMatrix', [1, 0, 0, 0, 1, 0, 0, 0, 1])

    const shared = this.binds.get(c.cfg.shared) ?? null
    const quad = this.quad()
    const inputMap = new Map<string, { view: any; sampler: any }>()
    // Reversed-Z 下无深度快照时回退 0.0（对应远平面天空 pot_Depth01(0) = 1.0）
    const depthPair = depthView
      ? { view: depthView, sampler: this.nearestClampSampler }
      : { view: this.helpers.black.view, sampler: this.nearestClampSampler }

    for (let i = 0; i < c.cfg.passes.length; i++) {
      if (c.disabled[i]) continue
      const pc = c.cfg.passes[i]
      const p = this.programs.get(pc.program)
      if (!p) continue
      let b = this.binds.get(pc.bind)
      if (!b) {
        b = c.empties[i] ??= {
          program: '', flags: 0, queue: 0, shadows: false, uniforms: new Map(), textures: new Map(), inst: null, texVersion: 0, uniformVersion: 0,
        }
      }
      inputMap.clear()
      for (const [u, tn] of c.inputs[i]) {
        if (tn === 'scene') {
          if (this.postScene) inputMap.set(u, { view: this.postScene.view, sampler: this.postScene.sampler })
        } else if (tn === 'depth') {
          inputMap.set(u, depthPair)
        } else {
          const t = c.targets.get(tn)!
          const rt = t.rts[t.cfg.history ? t.cur : 0]
          if (rt) inputMap.set(u, { view: rt.view, sampler: rt.sampler })
        }
      }

      let out: WgpuPostSurface = screen
      const ot = pc.output === 'screen' ? null : c.targets.get(pc.output)!
      if (ot) out = ot.rts[ot.cfg.history ? 1 - ot.cur : 0]!

      this.vec('pot_ScreenSize', out.w, out.h, 1 / out.w, 1 / out.h)
      const rpass = encoder.beginRenderPass({
        colorAttachments: [{
          view: out.view,
          // blend > 0 时必须保留目标原内容以混合叠加；blend === 0 全屏覆盖直接 load/clear 均可
          loadOp: (pc.blend & 3) !== 0 ? 'load' : 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      })
      const flags = 2 | ((pc.blend & 3) << F_BLEND_SHIFT) | F_NO_DEPTH_TEST
      this.encodeDraw(rpass, scene, b, p, quad, flags, passInfo, 2, shared, inputMap, [out.format], null, 1)
      rpass.end()
      if (ot && ot.cfg.history) ot.cur = 1 - ot.cur
    }

    this.buf('pot_LightCount', 4)[0] = savedLight
  }

  private releasePost(): void {
    const c = this.chain
    if (!c) return
    for (const t of c.targets.values()) for (const rt of t.rts) rt?.tex.destroy?.()
    for (const pc of c.cfg.passes) {
      const b = pc.bind < 0 ? this.binds.get(pc.bind) : undefined
      if (b) this.release(pc.bind, b)
    }
    const sb = c.cfg.shared < 0 ? this.binds.get(c.cfg.shared) : undefined
    if (sb) this.release(c.cfg.shared, sb)
    this.chain = null
    this.postScene?.tex.destroy?.()
    this.postScene = null
  }

  // ---- 深度预渲染与网格管理 ----

  drawDepth(passEncoder: any, scene: WebScene, pass: WgpuPassInfo): number {
    if (!this.binds.size) return 0
    const list = this.collect(scene, 1, pass, true)
    if (!list.length) return 0
    const dev = this.device
    if (!this.depthPipe) {
      this.depthMod ??= dev.createShaderModule({ label: 'pot-gfx-depth', code: DEPTH_ONLY_WGSL })
      this.depthPipe = dev.createRenderPipeline({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [this.uboBgl] }),
        vertex: {
          module: this.depthMod,
          entryPoint: 'vs',
          buffers: [{
            arrayStride: 64,
            stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          }],
        },
        primitive: { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater-equal' },
      })
    }
    passEncoder.setPipeline(this.depthPipe)
    let n = 0
    const bytes = new Uint8Array(this.mvp.buffer, this.mvp.byteOffset, 64)
    for (const e of list) {
      if (e.b.inst) continue
      multiply(pass.viewProj, e.model, this.mvp)
      const slot = this.allocUboSlot(bytes, 64)
      passEncoder.setBindGroup(0, slot.bg, [slot.offset])
      passEncoder.setVertexBuffer(0, e.m.vbo)
      passEncoder.setIndexBuffer(e.m.ibo, 'uint32')
      passEncoder.drawIndexed(e.m.count, 1, 0, 0, 0)
      this.lastDraws++
      n++
    }
    return n
  }

  /** 全屏四边形：左上角 (-1, +1) 的 UV 为 (0, 0)，右下角 (+1, -1) 的 UV 为 (1, 1) */
  private quad(): WgpuGfxMesh {
    if (this.quadMesh) return this.quadMesh
    const pos = new Float32Array([-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0])
    const nrm = new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1])
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
    this.quadMesh = this.uploadMesh(pos, nrm, uv, null, null, new Uint32Array([0, 1, 2, 0, 2, 3]), null, [-1, -1, 0], [1, 1, 0], 0)
    return this.quadMesh
  }

  private mesh(scene: WebScene, shape: string): WgpuGfxMesh | null {
    if (shape.startsWith('mesh:')) {
      const data = scene.meshes.get(shape.slice(5))
      let g = this.meshes.get(shape) ?? null
      if (g && (!data || g.version !== data.version)) {
        this.freeMesh(g)
        this.meshes.delete(shape)
        g = null
      }
      if (!data || data.vertexCount === 0 || data.indices.length === 0) return null
      if (!g) {
        g = this.uploadMesh(data.positions, data.normals, data.uvs, data.colors, data.tangents, data.indices, data.attributes, data.min, data.max, data.version)
        this.meshes.set(shape, g)
      }
      return g
    }
    if (this.meshes.has(shape)) return this.meshes.get(shape)!
    const data = primitiveMesh(shape)
    let g: WgpuGfxMesh | null = null
    if (data) {
      const vc = data.positions.length / 3
      const min: [number, number, number] = [Infinity, Infinity, Infinity]
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
      for (let i = 0; i < vc; i++) {
        for (let k = 0; k < 3; k++) {
          const v = data.positions[i * 3 + k]
          if (v < min[k]) min[k] = v
          if (v > max[k]) max[k] = v
        }
      }
      const tangents = data.uvs ? computeTangents(data.positions, data.normals, data.uvs, data.indices, vc) : null
      g = this.uploadMesh(data.positions, data.normals, data.uvs, null, tangents, data.indices, null, min, max, 0)
    }
    this.meshes.set(shape, g)
    return g
  }

  private uploadMesh(
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array | null,
    colors: Float32Array | null,
    tangents: Float32Array | null,
    indices: Uint32Array,
    attrs: Map<number, { name: string; size: number; data: Float32Array }> | null,
    min: ArrayLike<number>,
    max: ArrayLike<number>,
    version: number,
  ): WgpuGfxMesh {
    const dev = this.device
    const interleaved = interleaveMeshVertices(positions, normals, uvs, colors, tangents)
    const vbo = dev.createBuffer({ size: Math.max(64, interleaved.byteLength), usage: W_BUF.VERTEX | W_BUF.COPY_DST })
    dev.queue.writeBuffer(vbo, 0, interleaved)

    const ibo = dev.createBuffer({ size: Math.max(4, (indices.byteLength + 3) & ~3), usage: W_BUF.INDEX | W_BUF.COPY_DST })
    dev.queue.writeBuffer(ibo, 0, indices)

    const customAttrs = new Map<string, { buf: any; size: number }>()
    if (attrs) {
      for (const [, a] of attrs) {
        const buf = dev.createBuffer({ size: Math.max(16, (a.data.byteLength + 3) & ~3), usage: W_BUF.VERTEX | W_BUF.COPY_DST })
        dev.queue.writeBuffer(buf, 0, a.data)
        customAttrs.set(a.name, { buf, size: a.size })
      }
    }
    return {
      version, count: indices.length, vbo, ibo, customAttrs, serial: ++this.serial,
      min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]],
    }
  }

  private freeMesh(m: WgpuGfxMesh): void {
    m.vbo.destroy?.()
    m.ibo.destroy?.()
    for (const a of m.customAttrs.values()) a.buf.destroy?.()
  }

  // ---- 内置 Uniform 与 std140 打包 ----

  private buf(name: string, n: number): Float32Array {
    let a = this.builtins.get(name)
    if (!a || a.length !== n) this.builtins.set(name, (a = new Float32Array(n)))
    return a
  }

  private set(name: string, v: ArrayLike<number>): void {
    this.buf(name, v.length).set(v)
  }

  private vec(name: string, x: number, y: number, z: number, w: number): void {
    const a = this.buf(name, 4)
    a[0] = x; a[1] = y; a[2] = z; a[3] = w
  }

  private fullscreenBuiltins(w: number, h: number): () => void {
    this.set('pot_Model', IDENTITY)
    this.set('pot_ModelInv', IDENTITY)
    this.set('pot_NormalMatrix', [1, 0, 0, 0, 1, 0, 0, 0, 1])
    this.vec('pot_ScreenSize', w, h, 1 / w, 1 / h)
    const saved = ['pot_ShadowParams', 'pot_LightCount', 'pot_Planar'].map((n) => {
      const a = this.buf(n, 4)
      const v = a[0]
      a[0] = 0
      return () => { a[0] = v }
    })
    return () => saved.forEach((fn) => fn())
  }

  frameBuiltins(scene: WebScene, p: WgpuPassInfo): void {
    this.set('pot_View', p.view)
    this.set('pot_Proj', p.proj)
    this.set('pot_ViewProj', p.viewProj)
    this.vec('pot_CameraPos', p.camPos[0], p.camPos[1], p.camPos[2], 1)
    const g = p.globals
    this.vec('pot_Time', g.time, this.dt, this.frameCount, g.time)
    const sw = Math.max(1, p.screenW), sh = Math.max(1, p.screenH)
    this.vec('pot_ScreenSize', sw, sh, 1 / sw, 1 / sh)
    this.vec('pot_SunDir', g.sunDir[0], g.sunDir[1], g.sunDir[2], 0)
    this.vec('pot_SunColor', g.sunColor[0], g.sunColor[1], g.sunColor[2], 0)
    const a = scene.env.ambient
    let sky: ArrayLike<number>, eq: ArrayLike<number>, gr: ArrayLike<number>
    if (a.mode === 'sky' && p.sh) {
      sky = evalSH(p.sh, 0, 1, 0)
      eq = evalSH(p.sh, 0, 0, 1)
      gr = evalSH(p.sh, 0, -1, 0)
    } else if (a.mode === 'trilight') {
      sky = lin3(a.sky)
      eq = lin3(a.equator)
      gr = lin3(a.ground)
    } else sky = eq = gr = lin3(a.color)
    this.vec('pot_AmbientSky', sky[0], sky[1], sky[2], 1)
    this.vec('pot_AmbientEquator', eq[0], eq[1], eq[2], 1)
    this.vec('pot_AmbientGround', gr[0], gr[1], gr[2], 1)
    this.vec('pot_Fog', g.fogColor[0], g.fogColor[1], g.fogColor[2], g.fogDensity)
    this.vec('pot_FogParams', g.fogHeight, g.fogBase, g.fogSun, 0)
    this.vec('pot_Env', a.reflection, p.envCubeView ? 1 : 0, 0, 0)
    const planarOn = !p.reflecting && !!p.planarView
    this.vec('pot_Planar', planarOn ? 1 : 0, p.planarHeight, 0, 0)
    this.set('pot_PlanarVP', planarOn && p.planarVP ? p.planarVP : IDENTITY)
    this.set('pot_ScreenVP', p.screenVP)
    invert(p.screenVP, this.buf('pot_ScreenInvVP', 16))
    // WebGPU 主相机采用 Reversed-Z（pot_DepthParams.z = 1）
    this.vec('pot_DepthParams', p.near, p.far, 1, 0)
    const fov = (p.fov * Math.PI) / 180
    this.vec('pot_Camera', fov, p.aspect, Math.tan(fov * 0.5), 0)
    const rw = Math.max(1, p.resW), rh = Math.max(1, p.resH)
    this.vec('pot_Resolution', rw, rh, 1 / rw, 1 / rh)
    const s = p.shadow
    if (s && p.shadowView && p.shadowMatrices) {
      this.set('pot_ShadowMatrix', p.shadowMatrices)
      this.set('pot_ShadowSpheres', s.spheres)
      this.vec('pot_ShadowParams', 1, s.count, s.distance, 0)
    } else {
      this.set('pot_ShadowMatrix', ZERO64)
      this.set('pot_ShadowSpheres', ZERO16)
      this.vec('pot_ShadowParams', 0, 0, 0, 0)
    }
  }

  private objectBuiltins(model: ArrayLike<number>): void {
    this.set('pot_Model', model)
    const inv = invert(model, this.buf('pot_ModelInv', 16))
    const n = this.buf('pot_NormalMatrix', 9)
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) n[c * 3 + r] = inv[r * 4 + c]
  }

  private objectLights(lights: GfxLight[], min: number[], max: number[]): void {
    const n = lights.length ? pickLightsInto(lights, min, max, this.pickIdx, this.pickScore) : 0
    const pos = this.buf('pot_LightPos', 64), col = this.buf('pot_LightColor', 64)
    const spot = this.buf('pot_LightSpot', 64), att = this.buf('pot_LightAtten', 64)
    const prev = Math.max(this.lightN, n)
    if (prev > n) {
      pos.fill(0, n * 4, prev * 4)
      col.fill(0, n * 4, prev * 4)
      spot.fill(0, n * 4, prev * 4)
      att.fill(0, n * 4, prev * 4)
    }
    this.lightN = n
    for (let k = 0; k < n; k++) {
      const L = lights[this.pickIdx[k]], o = k * 4
      pos[o] = L.pos[0]; pos[o + 1] = L.pos[1]; pos[o + 2] = L.pos[2]; pos[o + 3] = 1 / (L.range * L.range)
      col[o] = L.color[0]; col[o + 1] = L.color[1]; col[o + 2] = L.color[2]; col[o + 3] = 0
      spot[o] = L.spot[0]; spot[o + 1] = L.spot[1]; spot[o + 2] = L.spot[2]; spot[o + 3] = 0
      att[o] = L.atten[0]; att[o + 1] = L.atten[1]; att[o + 2] = 0; att[o + 3] = 0
    }
    this.vec('pot_LightCount', n, 0, 0, 0)
  }

  private writeFieldList(
    fields: CompiledUniformField[],
    f32: Float32Array,
    i32: Int32Array,
    u32: Uint32Array,
    wordBase: number,
    b: WgpuGfxBinding | null,
    shared: WgpuGfxBinding | null,
  ): void {
    for (let idx = 0; idx < fields.length; idx++) {
      const fld = fields[idx]
      const dstWord = wordBase + fld.baseWord
      const src = b?.uniforms.get(fld.name) ?? shared?.uniforms.get(fld.name) ?? this.builtins.get(fld.name)
      if (!src || src.length === 0) {
        f32.fill(0, dstWord, dstWord + fld.wordSpan)
        continue
      }
      if (fld.cols === 4) {
        const count = Math.min(src.length, 16 * fld.arraySize)
        for (let k = 0; k < count; k++) f32[dstWord + k] = src[k]
        if (count < fld.wordSpan) f32.fill(0, dstWord + count, dstWord + fld.wordSpan)
      } else if (fld.cols === 3) {
        f32.fill(0, dstWord, dstWord + fld.wordSpan)
        for (let m = 0; m < fld.arraySize; m++) {
          for (let c = 0; c < 3; c++) {
            const sOff = m * 9 + c * 3
            const dOff = dstWord + m * 12 + c * 4
            if (sOff + 2 < src.length) {
              f32[dOff] = src[sOff]
              f32[dOff + 1] = src[sOff + 1]
              f32[dOff + 2] = src[sOff + 2]
            }
          }
        }
      } else if (fld.cols === 2) {
        const count = Math.min(src.length, 4)
        for (let k = 0; k < count; k++) f32[dstWord + k] = src[k]
        if (count < 4) f32.fill(0, dstWord + count, dstWord + 4)
      } else if (fld.arraySize > 1) {
        f32.fill(0, dstWord, dstWord + fld.wordSpan)
        for (let el = 0; el < fld.arraySize; el++) {
          const sOff = el * fld.comps
          const dOff = dstWord + el * 4
          for (let c = 0; c < fld.comps && sOff + c < src.length; c++) {
            const v = src[sOff + c]
            if (fld.baseKind === 1) i32[dOff + c] = Math.trunc(v)
            else if (fld.baseKind === 2) u32[dOff + c] = Math.max(0, Math.trunc(v))
            else f32[dOff + c] = v
          }
        }
      } else {
        const count = Math.min(src.length, fld.comps)
        for (let c = 0; c < count; c++) {
          const v = src[c]
          if (fld.baseKind === 1) i32[dstWord + c] = Math.trunc(v)
          else if (fld.baseKind === 2) u32[dstWord + c] = Math.max(0, Math.trunc(v))
          else f32[dstWord + c] = v
        }
        if (count < fld.comps) f32.fill(0, dstWord + count, dstWord + fld.comps)
      }
    }
  }

  private packProgramUniforms(p: WgpuGfxProgram, b: WgpuGfxBinding, shared: WgpuGfxBinding | null): Uint8Array {
    const ubSize = p.entry.ubSize
    if (this.scratchBuf.byteLength < ubSize) {
      this.scratchBuf = new ArrayBuffer(Math.max(4096, ubSize * 2))
      this.scratchF32 = new Float32Array(this.scratchBuf)
      this.scratchI32 = new Int32Array(this.scratchBuf)
      this.scratchU32 = new Uint32Array(this.scratchBuf)
    }
    this.scratchF32.fill(0, 0, ubSize >> 2)
    this.writeFieldList(p.fields, this.scratchF32, this.scratchI32, this.scratchU32, 0, b, shared)
    return new Uint8Array(this.scratchBuf, 0, ubSize)
  }

  private viewIds = new WeakMap<object, number>()
  private nextViewId = 1

  private viewIdOf(v: any): number {
    if (!v || typeof v !== 'object') return 0
    let id = this.viewIds.get(v)
    if (!id) {
      id = this.nextViewId++
      this.viewIds.set(v, id)
    }
    return id
  }

  private buildSamplerBindGroup(
    scene: WebScene,
    p: WgpuGfxProgram,
    b: WgpuGfxBinding,
    pass: WgpuPassInfo | null,
    queue: number,
    shared: WgpuGfxBinding | null,
    inputs: Map<string, { view: any; sampler: any }> | null,
  ): any {
    const canCache = !inputs && !shared
    let bgKey = ''
    if (canCache) {
      const shV = pass?.shadow && pass.shadowView ? this.viewIdOf(pass.shadowView) : 0
      const envV = pass?.envCubeView ? this.viewIdOf(pass.envCubeView) : 0
      const plV = pass && !pass.reflecting && pass.planarView ? this.viewIdOf(pass.planarView) : 0
      const dpV = queue === 1 && pass?.sceneDepthView ? this.viewIdOf(pass.sceneDepthView) : 0
      bgKey = `${p.serial}|${b.texVersion}|${shV}|${envV}|${plV}|${dpV}`
      if (b.cachedBg && b.cachedBgKey === bgKey) return b.cachedBg
    }

    const entries: any[] = []
    const h = this.helpers
    for (const [sname, texBind, smpBind, kind] of p.entry.samplers) {
      if (kind === 'depth2d') {
        const view = sname === 'pot_ShadowMap' && pass?.shadow && pass.shadowView
          ? pass.shadowView
          : h.dummyDepth.view
        entries.push({ binding: texBind, resource: view })
        continue
      }
      if (kind === 'cube') {
        const view = sname === 'pot_EnvMap' && pass?.envCubeView ? pass.envCubeView : h.whiteCube.view
        entries.push(
          { binding: texBind, resource: view },
          { binding: smpBind, resource: this.linearClampSampler },
        )
        continue
      }
      let view = h.white.view
      let sampler = h.white.sampler
      if (sname === 'pot_PlanarMap') {
        if (pass && !pass.reflecting && pass.planarView) {
          view = pass.planarView
          sampler = this.linearClampSampler
        } else {
          view = h.black.view
          sampler = h.black.sampler
        }
      } else if (sname === 'pot_SceneDepth') {
        if (queue === 1 && pass?.sceneDepthView) {
          view = pass.sceneDepthView
          sampler = this.nearestClampSampler
        } else {
          // Reversed-Z 无限远深度为 0.0
          view = h.black.view
          sampler = this.nearestClampSampler
        }
      } else {
        const hit = inputs?.get(sname)
        if (hit) {
          view = hit.view
          sampler = hit.sampler
        } else {
          const id = b.textures.get(sname) ?? shared?.textures.get(sname)
          const t = id ? h.getTexture(scene, id) : null
          if (t) {
            view = t.view
            sampler = t.sampler
          }
        }
      }
      entries.push(
        { binding: texBind, resource: view },
        { binding: smpBind, resource: sampler },
      )
    }
    const bg = this.device.createBindGroup({ layout: p.texBgl, entries })
    if (canCache) {
      b.cachedBgKey = bgKey
      b.cachedBg = bg
    }
    return bg
  }

  private getOrCreatePipeline(
    p: WgpuGfxProgram,
    m: WgpuGfxMesh,
    b: WgpuGfxBinding,
    flags: number,
    targetFormats: string[],
    depthFormat: string | null,
    sampleCount: number,
  ): { pipe: any; vboBindings: any[] } {
    const f = parseFlags(flags)
    // 组装顶点缓冲布局与对应缓冲列表
    const vboLayouts: any[] = [{
      arrayStride: 64,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
      ],
    }]
    const vboBindings: any[] = [m.vbo]
    const layoutSigParts = ['b0']

    const inputKeys = Object.keys(p.entry.inputs).map(Number).sort((a, z) => a - z)
    if (inputKeys.length > 0) {
      // 实例属性合并进单个实例缓冲槽位
      const instAttrs: any[] = []
      const zeroAttrs: any[] = []
      for (const loc of inputKeys) {
        const [attrName, comps, isInst] = p.entry.inputs[String(loc)]
        if (isInst) {
          const item = b.inst?.layout.items.find((it) => it.name === attrName)
          if (b.inst && b.inst.count > 0 && item) {
            instAttrs.push({ shaderLocation: loc, offset: item.offset * 4, format: floatFormat(item.comps) })
          } else {
            zeroAttrs.push({ shaderLocation: loc, offset: 0, format: floatFormat(comps) })
          }
        } else {
          const ca = m.customAttrs.get(attrName)
          if (ca) {
            vboLayouts.push({
              arrayStride: ca.size * 4,
              stepMode: 'vertex',
              attributes: [{ shaderLocation: loc, offset: 0, format: floatFormat(ca.size) }],
            })
            vboBindings.push(ca.buf)
            layoutSigParts.push(`v${loc}:${ca.size}`)
          } else {
            zeroAttrs.push({ shaderLocation: loc, offset: 0, format: floatFormat(comps) })
          }
        }
      }
      if (instAttrs.length > 0 && b.inst) {
        vboLayouts.push({
          arrayStride: b.inst.layout.floats * 4,
          stepMode: 'instance',
          attributes: instAttrs,
        })
        vboBindings.push(b.inst.buffer)
        layoutSigParts.push(`inst:${b.inst.layout.floats}:${instAttrs.map((a) => `${a.shaderLocation}@${a.offset}:${a.format}`).join(',')}`)
      }
      if (zeroAttrs.length > 0) {
        vboLayouts.push({
          arrayStride: 0,
          stepMode: 'vertex',
          attributes: zeroAttrs,
        })
        vboBindings.push(this.zeroVbo)
        layoutSigParts.push(`z:${zeroAttrs.map((a) => `${a.shaderLocation}:${a.format}`).join(',')}`)
      }
    }

    const pipeKey = `${p.serial}|${flags}|${targetFormats.join(',')}|${depthFormat ?? 'none'}|${sampleCount}|${layoutSigParts.join('|')}`
    let pipe = this.pipelines.get(pipeKey)
    if (!pipe) {
      let blendState: any = undefined
      if (f.blend !== 0) {
        const src = f.blend === 3 ? 'one' : 'src-alpha'
        const dst = f.blend === 2 ? 'one' : 'one-minus-src-alpha'
        blendState = {
          color: { srcFactor: src, dstFactor: dst, operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: dst, operation: 'add' },
        }
      }
      const sign = f.reversedZ ? -1 : 1
      pipe = this.device.createRenderPipeline({
        layout: p.pipeLayout,
        vertex: {
          module: p.vsMod,
          entryPoint: 'main',
          buffers: vboLayouts,
        },
        fragment: {
          module: p.fsMod,
          entryPoint: 'main',
          targets: targetFormats.map((fmt) => ({ format: fmt, ...(blendState ? { blend: blendState } : {}) })),
        },
        primitive: {
          topology: 'triangle-list',
          frontFace: f.frontCCW ? 'ccw' : 'cw',
          cullMode: f.cull === 2 ? 'none' : f.cull === 1 ? 'front' : 'back',
        },
        ...(depthFormat
          ? {
              depthStencil: {
                format: depthFormat,
                depthWriteEnabled: f.depthWrite,
                depthCompare: f.noDepthTest ? 'always' : f.reversedZ ? 'greater-equal' : 'less-equal',
                depthBias: sign * f.offsetUnits,
                depthBiasSlopeScale: sign * f.offsetFactor,
              },
            }
          : {}),
        multisample: { count: sampleCount },
      })
      this.pipelines.set(pipeKey, pipe)
    }
    return { pipe, vboBindings }
  }

  private encodeDraw(
    rpass: any,
    scene: WebScene,
    b: WgpuGfxBinding,
    p: WgpuGfxProgram,
    m: WgpuGfxMesh,
    flags: number,
    pass: WgpuPassInfo | null,
    queue: number,
    shared: WgpuGfxBinding | null,
    inputs: Map<string, { view: any; sampler: any }> | null,
    targetFormats: string[],
    depthFormat: string | null,
    sampleCount: number,
    explicitUbo?: { bg: any; offset: number },
  ): void {
    const uboSlot = explicitUbo ?? (() => {
      const bytes = this.packProgramUniforms(p, b, shared)
      return this.allocUboSlot(bytes, p.entry.ubSize)
    })()
    const texBg = this.buildSamplerBindGroup(scene, p, b, pass, queue, shared, inputs)
    const { pipe, vboBindings } = this.getOrCreatePipeline(p, m, b, flags, targetFormats, depthFormat, sampleCount)

    rpass.setPipeline(pipe)
    rpass.setBindGroup(0, uboSlot.bg, [uboSlot.offset])
    rpass.setBindGroup(1, texBg)
    for (let i = 0; i < vboBindings.length; i++) rpass.setVertexBuffer(i, vboBindings[i])
    rpass.setIndexBuffer(m.ibo, 'uint32')
    const instCount = b.inst && b.inst.count > 0 ? b.inst.count : 1
    rpass.drawIndexed(m.count, instCount, 0, 0, 0)
    this.lastDraws++
  }

  private ensureBindingTransformCache(o: WebObject, b: WgpuGfxBinding, m: WgpuGfxMesh, model: ArrayLike<number>): void {
    if (b.cachedStamp === o._stamp && b.cachedMeshSerial === m.serial && b.cachedMin && b.cachedMax && b.cachedInv && b.cachedNorm) {
      return
    }
    const min = (b.cachedMin ??= [0, 0, 0])
    const max = (b.cachedMax ??= [0, 0, 0])
    worldBounds(model, m.min, m.max, min, max)
    const a00 = model[0], a01 = model[1], a02 = model[2]
    const a10 = model[4], a11 = model[5], a12 = model[6]
    const a20 = model[8], a21 = model[9], a22 = model[10]
    b.cachedDet = a00 * (a22 * a11 - a12 * a21) + a01 * (-a22 * a10 + a12 * a20) + a02 * (a21 * a10 - a11 * a20)
    const inv = (b.cachedInv ??= new Float32Array(16))
    invert(model, inv)
    const nrm = (b.cachedNorm ??= new Float32Array(9))
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) nrm[c * 3 + r] = inv[r * 4 + c]
    b.cachedStamp = o._stamp
    b.cachedMeshSerial = m.serial
  }

  private applyCachedObjectBuiltins(model: ArrayLike<number>, b: WgpuGfxBinding): void {
    this.set('pot_Model', model)
    if (b.cachedInv && b.cachedNorm) {
      this.set('pot_ModelInv', b.cachedInv)
      this.set('pot_NormalMatrix', b.cachedNorm)
    } else {
      this.objectBuiltins(model)
    }
  }

  private collect(scene: WebScene, queue: number, pass: WgpuPassInfo, depth?: boolean, skipStatic = false) {
    const out: { id: number; o: WebObject; b: WgpuGfxBinding; p: WgpuGfxProgram; m: WgpuGfxMesh; model: ArrayLike<number>; min: number[]; max: number[]; d: number; det: number }[] = []
    this.dead.length = 0
    for (const [id, b] of this.binds) {
      if (id < 0 || b.queue !== queue) continue
      if (depth !== undefined && ((b.flags & F_SCENE_DEPTH) !== 0) !== depth) continue
      const o: WebObject | undefined = scene.get(id)
      if (!o) {
        this.dead.push(id)
        continue
      }
      const p = this.programs.get(b.program)
      if (!p || !scene.activeInHierarchy(o)) continue
      if (pass.exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) continue
      if (!o.visible || o.shape === 'empty' || o.shape === 'camera' || o.shape.startsWith('skin:')) continue
      if (skipStatic && !b.inst && scene.isStaticCandidate(o)) continue
      const m = this.mesh(scene, o.shape)
      if (!m) continue
      const model = scene.worldMatrix(o)
      this.ensureBindingTransformCache(o, b, m, model)
      const min = b.cachedMin!
      const max = b.cachedMax!
      if (!(b.flags & F_NO_FRUSTUM_CULL) && !b.inst && !boundsVisibleZeroToOne(pass.viewProj, min, max)) continue
      const dx = model[12] - pass.camPos[0], dy = model[13] - pass.camPos[1], dz = model[14] - pass.camPos[2]
      out.push({ id, o, b, p, m, model, min, max, d: dx * dx + dy * dy + dz * dz, det: b.cachedDet! })
    }
    if (this.dead.length) {
      for (const id of this.dead) {
        const b = this.binds.get(id)
        if (b) this.release(id, b)
      }
      this.staticBindVersion++
    }
    return out
  }

  private computeLightSignature(lights: GfxLight[]): string {
    if (!lights.length) return '0'
    let s = `${lights.length}`
    for (let i = 0; i < lights.length; i++) {
      const L = lights[i]
      s += `|${L.pos[0].toFixed(2)},${L.pos[1].toFixed(2)},${L.pos[2].toFixed(2)},${L.lum.toFixed(2)},${L.range.toFixed(1)}`
    }
    return s
  }

  private getOrRecordStaticGfxBundle(
    scene: WebScene,
    pass: WgpuPassInfo,
    depth: boolean | undefined,
    lights: GfxLight[],
  ): StaticGfxBundle | null {
    const slotKey = `${pass.reflecting ? 'refl' : 'main'}|${depth === undefined ? 'all' : depth ? 'd1' : 'd0'}`
    const shV = pass.shadow && pass.shadowView ? this.viewIdOf(pass.shadowView) : 0
    const envV = pass.envCubeView ? this.viewIdOf(pass.envCubeView) : 0
    const plV = !pass.reflecting && pass.planarView ? this.viewIdOf(pass.planarView) : 0
    const fullKey = `${scene.staticSceneVersion}|${this.staticBindVersion}|${shV}|${envV}|${plV}|${pass.colorFormat}|${pass.sampleCount}|${pass.exclude}`

    const existing = this.staticBundles.get(slotKey)
    if (existing && existing.key === fullKey) {
      if (existing.count === 0) return existing
      const curLightSig = this.computeLightSignature(lights)
      const lightsChanged = curLightSig !== existing.lightSig
      if (lightsChanged) existing.lightSig = curLightSig

      // 1. 每个涉及的程序只编码一次帧常量模板
      for (let i = 0; i < existing.programs.length; i++) {
        const p = existing.programs[i]
        const tpl = p.frameTemplate!
        const tplF32 = new Float32Array(tpl.buffer, tpl.byteOffset, tpl.length)
        const tplI32 = new Int32Array(tpl.buffer, tpl.byteOffset, tpl.length)
        const tplU32 = tpl
        this.writeFieldList(p.frameFields, tplF32, tplI32, tplU32, 0, null, null)
      }

      // 2. 极速刷入静态槽位缓冲（仅拷贝帧常量段；材质或灯光变化时局部刷新物体段）
      const dstU32 = existing.cpuU32
      for (let rIdx = 0; rIdx < existing.records.length; rIdx++) {
        const rec = existing.records[rIdx]
        const p = rec.p
        const tpl = p.frameTemplate!
        const wOff = rec.wordOffset
        const fFields = p.frameFields
        for (let f = 0; f < fFields.length; f++) {
          const fld = fFields[f]
          const srcStart = fld.baseWord
          const len = fld.wordSpan
          for (let k = 0; k < len; k++) dstU32[wOff + srcStart + k] = tpl[srcStart + k]
        }
        if (rec.uniVer !== rec.b.uniformVersion || (lightsChanged && p.hasLightFields)) {
          const o = scene.get(rec.id)
          if (o) {
            const model = scene.worldMatrix(o)
            this.applyCachedObjectBuiltins(model, rec.b)
            if (p.hasLightFields) this.objectLights(lights, rec.min, rec.max)
            this.writeFieldList(p.objFields, existing.cpuF32, existing.cpuI32, dstU32, wOff, rec.b, null)
            rec.uniVer = rec.b.uniformVersion
          }
        }
      }

      this.device.queue.writeBuffer(existing.uboBuf, 0, existing.cpuBuf, 0, existing.totalBytes)
      this.lastUboBytes += existing.totalBytes
      return existing
    }

    if (existing) existing.uboBuf?.destroy?.()

    // 收集并按 (program, texVersion, shape) 排序录制新的静态 GPURenderBundle
    const staticItems: { id: number; o: WebObject; b: WgpuGfxBinding; p: WgpuGfxProgram; m: WgpuGfxMesh; model: ArrayLike<number> }[] = []
    for (const [id, b] of this.binds) {
      if (id < 0 || b.queue !== 0 || b.inst) continue
      if (depth !== undefined && ((b.flags & F_SCENE_DEPTH) !== 0) !== depth) continue
      const o = scene.get(id)
      if (!o || !scene.isStaticCandidate(o) || !scene.activeInHierarchy(o)) continue
      if (pass.exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) continue
      if (!o.visible || o.shape === 'empty' || o.shape === 'camera' || o.shape.startsWith('skin:')) continue
      const p = this.programs.get(b.program)
      const m = p ? this.mesh(scene, o.shape) : null
      if (!p || !m) continue
      const model = scene.worldMatrix(o)
      this.ensureBindingTransformCache(o, b, m, model)
      staticItems.push({ id, o, b, p, m, model })
    }

    if (staticItems.length === 0 || staticItems.length > 1000) {
      const emptyEntry: StaticGfxBundle = {
        key: fullKey, count: 0, totalBytes: 0, uboBuf: null, uboBg: null,
        cpuBuf: new ArrayBuffer(0), cpuF32: new Float32Array(0), cpuI32: new Int32Array(0), cpuU32: new Uint32Array(0),
        programs: [], records: [], lightSig: '', bundle: null,
      }
      this.staticBundles.set(slotKey, emptyEntry)
      return emptyEntry
    }

    staticItems.sort((a, z) => (a.p.serial - z.p.serial) || (a.b.flags - z.b.flags) || (a.m.serial - z.m.serial) || (a.id - z.id))

    let cursor = 0
    for (const it of staticItems) cursor += it.p.stride
    const totalBytes = cursor
    const allocBytes = Math.max(4096, totalBytes + 4096)
    const uboBuf = this.device.createBuffer({ size: allocBytes, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    const uboBg = this.device.createBindGroup({
      layout: this.uboBgl,
      entries: [{ binding: 0, resource: { buffer: uboBuf, offset: 0, size: 4096 } }],
    })

    const cpuBuf = new ArrayBuffer(allocBytes)
    const cpuF32 = new Float32Array(cpuBuf)
    const cpuI32 = new Int32Array(cpuBuf)
    const cpuU32 = new Uint32Array(cpuBuf)

    const rbe = this.device.createRenderBundleEncoder({
      colorFormats: [pass.colorFormat],
      depthStencilFormat: pass.depthFormat,
      sampleCount: pass.sampleCount,
    })

    const records: StaticGfxRecord[] = []
    const progSet = new Set<WgpuGfxProgram>()
    const formats = [pass.colorFormat]
    let byteOffset = 0
    let lastPipe: any = null
    let lastTexBg: any = null
    let lastVbo0: any = null
    let lastIbo: any = null

    for (let i = 0; i < staticItems.length; i++) {
      const it = staticItems[i]
      const { id, b, p, m, model } = it
      progSet.add(p)
      const wordOffset = byteOffset >> 2
      const min: [number, number, number] = [b.cachedMin![0], b.cachedMin![1], b.cachedMin![2]]
      const max: [number, number, number] = [b.cachedMax![0], b.cachedMax![1], b.cachedMax![2]]

      this.applyCachedObjectBuiltins(model, b)
      if (p.hasLightFields) this.objectLights(lights, min, max)
      this.writeFieldList(p.fields, cpuF32, cpuI32, cpuU32, wordOffset, b, null)

      let flags = (b.flags & USER_MASK) | F_REVERSED_Z
      const det = b.cachedDet!
      if ((pass.reflecting ? -det : det) < 0) flags ^= F_FRONT_CCW

      const texBg = this.buildSamplerBindGroup(scene, p, b, pass, 0, null, null)
      const { pipe, vboBindings } = this.getOrCreatePipeline(p, m, b, flags, formats, pass.depthFormat, pass.sampleCount)

      if (pipe !== lastPipe) {
        rbe.setPipeline(pipe)
        lastPipe = pipe
      }
      rbe.setBindGroup(0, uboBg, [byteOffset])
      if (texBg !== lastTexBg) {
        rbe.setBindGroup(1, texBg)
        lastTexBg = texBg
      }
      for (let v = 0; v < vboBindings.length; v++) {
        if (v === 0 && vboBindings.length === 1 && vboBindings[0] === lastVbo0) continue
        rbe.setVertexBuffer(v, vboBindings[v])
        if (v === 0) lastVbo0 = vboBindings[0]
      }
      if (m.ibo !== lastIbo) {
        rbe.setIndexBuffer(m.ibo, 'uint32')
        lastIbo = m.ibo
      }
      rbe.drawIndexed(m.count, 1, 0, 0, 0)

      records.push({ id, b, p, m, wordOffset, byteOffset, min, max, uniVer: b.uniformVersion })
      byteOffset += p.stride
    }

    this.device.queue.writeBuffer(uboBuf, 0, cpuBuf, 0, totalBytes)
    this.lastUboBytes += totalBytes

    const built: StaticGfxBundle = {
      key: fullKey,
      count: records.length,
      totalBytes,
      uboBuf,
      uboBg,
      cpuBuf,
      cpuF32,
      cpuI32,
      cpuU32,
      programs: [...progSet],
      records,
      lightSig: this.computeLightSignature(lights),
      bundle: rbe.finish(),
    }
    this.staticBundles.set(slotKey, built)
    return built
  }

  private freeStaticBundles(): void {
    for (const b of this.staticBundles.values()) b.uboBuf?.destroy?.()
    this.staticBundles.clear()
  }

  draw(passEncoder: any, scene: WebScene, queue: number, pass: WgpuPassInfo, depth?: boolean): number {
    if (!this.binds.size) return 0
    const canBundle = queue === 0
      && typeof this.device.createRenderBundleEncoder === 'function'
      && typeof passEncoder.executeBundles === 'function'

    this.frameBuiltins(scene, pass)
    const lights = frameLights(scene, this.lightBuf)
    let totalDrawn = 0

    if (canBundle) {
      const sb = this.getOrRecordStaticGfxBundle(scene, pass, depth, lights)
      if (sb && sb.count > 0 && sb.bundle) {
        passEncoder.executeBundles([sb.bundle])
        this.lastBundleHits += sb.count
        totalDrawn += sb.count
      }
    }

    const list = this.collect(scene, queue, pass, depth, canBundle)
    if (!list.length) return totalDrawn
    if (queue === 1) list.sort((a, b) => b.d - a.d)
    const formats = [pass.colorFormat]

    for (const e of list) {
      this.applyCachedObjectBuiltins(e.model, e.b)
      this.objectLights(lights, e.min, e.max)
      let flags = (e.b.flags & USER_MASK) | F_REVERSED_Z
      if ((pass.reflecting ? -e.det : e.det) < 0) flags ^= F_FRONT_CCW
      this.encodeDraw(passEncoder, scene, e.b, e.p, e.m, flags, pass, queue, null, null, formats, pass.depthFormat, pass.sampleCount)
    }
    return totalDrawn + list.length
  }

  inspect(_filterJson?: string): string {
    return JSON.stringify({
      backend: this.backendName,
      programs: this.programs.size,
      binds: this.binds.size,
      baked: this.baked.size,
      postPasses: this.chain ? this.chain.cfg.passes.length : 0,
      bundleHits: this.lastBundleHits,
      draws: this.lastDraws,
      uboUploadBytes: this.lastUboBytes,
    })
  }

  dispose(): void {
    this.releasePost()
    this.freeStaticBundles()
    for (const [id, b] of [...this.binds]) this.release(id, b)
    for (const m of this.meshes.values()) if (m) this.freeMesh(m)
    this.meshes.clear()
    if (this.quadMesh) this.freeMesh(this.quadMesh)
    this.quadMesh = null
    for (const h of this.baked.values()) h.tex.destroy?.()
    this.baked.clear()
    for (const pg of this.uboPages) pg.buf.destroy?.()
    this.uboPages = []
    this.bakeUbo?.destroy?.()
    this.zeroVbo?.destroy?.()
    this.pipelines.clear()
    this.programs.clear()
  }
}

void boundsVisible
registerWgpuGfxFactory((device, helpers) => new WebGpuGfx(device, helpers))
