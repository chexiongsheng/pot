/**
 * Web 宿主的运行时着色器（004 第 20.2 节 web-3，engine.gfx*）：语义照 PotGfx.cs 与 native/pot_gfx 的 GLES3 后端。
 * - 源码：去掉 #version，换成 #version 300 es 与精度声明（ToEs300）；编译、链接错误加 [vertex]/[fragment]/[link] 前缀，runtime 的 mapErrors 映射回文件名。
 * - 反射：getActiveUniform 得到 uniform 与采样器；采样器从纹理单元 8 起按出现顺序分配（gl.ts 占 0-7）。
 * - 值的查找：绑定的 uniform → 共享绑定（后处理链）→ 内置量（pot_*）；都没有写 0，不足补 0。
 * - 绘制：不透明队列在普通不透明之后，透明队列在普通透明之后（由远到近）；有绑定的对象不走普通路径。
 * - 顶点属性：0-4 为位置、法线、UV、顶点色、切线；5-15 按顶点着色器的 layout(location) 声明取网格自定义属性或实例缓冲（// pot:instance）。
 * 纯函数（toGles300、parseInputs、parseFlags、parseInstanceLayout、pickLights）不碰 WebGL，Node 上可测（web-gfx 测试）。
 */
import { invert, M4, multiply, srgbToLinear } from './math'
import { primitiveMesh } from './geometry'
import { computeTangents } from './mesh'
import { evalSH } from './render'
import type { WebGfxBackend } from './backend'
import type { WebObject, WebScene } from './scene'
import type { ShadowSetup } from './shadow'

/** 采样器起始纹理单元与上限（同原生 kMaxUnits） */
export const GFX_FIRST_UNIT = 8
export const GFX_MAX_SAMPLERS = 16
/** 每个对象最多的附加光（pot_Light*[16]） */
export const GFX_MAX_LIGHTS = 16

/** Bind 的 flags 位（PotGfx.Bind） */
export const F_CULL_MASK = 3
export const F_DEPTH_WRITE = 4
export const F_BLEND_SHIFT = 3
export const F_FRONT_CCW = 32
export const F_REVERSED_Z = 64
export const F_NO_DEPTH_TEST = 128
export const F_NO_FRUSTUM_CULL = 256
export const F_SCENE_DEPTH = 512
/** 调用方可设的位（其余为帧标志） */
export const USER_MASK = (3 | 4 | (3 << 3) | 128 | 0xffff0000) >>> 0

const ES300_PREFIX = '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp samplerCube;\n' +
  'precision highp sampler3D;\nprecision highp sampler2DArray;\nprecision highp sampler2DShadow;\nprecision highp samplerCubeShadow;\n#line 1\n'

/** ToEs300：去掉开头的 #version 行（第一个非空白字符起），换成 ES 3.00 头与精度声明 */
export function toGles300(src: string): string {
  const m = /^\s*#[ \t]*version\b[^\n]*(\n|$)/.exec(src)
  return ES300_PREFIX + (m ? src.slice(m[0].length) : src)
}

export interface GfxInputs {
  /** location 5-15 → 属性名 */
  names: (string | undefined)[]
  /** location 5-15 → 是否为实例属性 */
  instanced: boolean[]
}

/** ParseInputs：顶点着色器里 location 5-15 的输入（行尾 // pot:instance 表示按实例步进） */
export function parseInputs(vs: string): GfxInputs {
  const names: (string | undefined)[] = new Array(16)
  const instanced: boolean[] = new Array(16).fill(false)
  const re = /layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*in\s+\w+\s+(\w+)\s*;[ \t]*(\/\/\s*pot:instance)?/g
  for (let m; (m = re.exec(vs));) {
    const loc = Number(m[1])
    if (loc < 5 || loc > 15) continue
    names[loc] = m[2]
    instanced[loc] = !!m[3]
  }
  return { names, instanced }
}

export interface GfxFlags {
  /** 0 背面、1 正面、2 不剔除 */
  cull: number
  depthWrite: boolean
  /** 0 无、1 alpha、2 叠加、3 预乘 */
  blend: number
  frontCCW: boolean
  reversedZ: boolean
  noDepthTest: boolean
  noFrustumCull: boolean
  sceneDepth: boolean
  offsetFactor: number
  offsetUnits: number
}

export function parseFlags(flags: number): GfxFlags {
  const f = flags | 0
  return {
    cull: f & F_CULL_MASK,
    depthWrite: (f & F_DEPTH_WRITE) !== 0,
    blend: (f >> F_BLEND_SHIFT) & 3,
    frontCCW: (f & F_FRONT_CCW) !== 0,
    reversedZ: (f & F_REVERSED_Z) !== 0,
    noDepthTest: (f & F_NO_DEPTH_TEST) !== 0,
    noFrustumCull: (f & F_NO_FRUSTUM_CULL) !== 0,
    sceneDepth: (f & F_SCENE_DEPTH) !== 0,
    offsetFactor: (f << 8) >> 24,
    offsetUnits: f >> 24,
  }
}

export interface InstanceLayout {
  items: { name: string; comps: number; offset: number }[]
  /** 每个实例的 float 数 */
  floats: number
}

/** 实例布局 "名:分量;..."（1 到 11 项，分量 1-4）；出错返回错误信息 */
export function parseInstanceLayout(layout: string): InstanceLayout | string {
  const parts = layout.split(';').map((s) => s.trim()).filter((s) => s)
  if (parts.length < 1 || parts.length > 11) return `实例布局应有 1 到 11 项：${layout}`
  const items: InstanceLayout['items'] = []
  let floats = 0
  for (const p of parts) {
    const m = /^(\w+)\s*:\s*(\d+)$/.exec(p)
    const comps = m ? Number(m[2]) : 0
    if (!m || comps < 1 || comps > 4) return `实例布局项无效：${p}`
    items.push({ name: m[1], comps, offset: floats })
    floats += comps
  }
  return { items, floats }
}

export interface GfxLight {
  pos: [number, number, number]
  range: number
  /** 线性颜色 × 强度 */
  color: [number, number, number]
  /** 聚光为 −forward，点光为 (0,0,1) */
  spot: [number, number, number]
  /** 聚光 (1/(cosInner−cosOuter), −cosOuter·inv)，点光 (0,1) */
  atten: [number, number]
  lum: number
}

/** 场景附加光（主光以外的点光与聚光，亮度大于 0）。out 给定时原地复用数组与对象（每帧调用不分配） */
export function frameLights(scene: WebScene, out?: GfxLight[]): GfxLight[] {
  const main = scene.mainLight()
  const list = out ?? []
  let n = 0
  for (const o of scene.lights()) {
    const l = o.light
    if (o === main || !l || (l.type !== 'point' && l.type !== 'spot')) continue
    const color: [number, number, number] = [srgbToLinear(l.color[0]) * l.intensity, srgbToLinear(l.color[1]) * l.intensity, srgbToLinear(l.color[2]) * l.intensity]
    const lum = 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]
    if (!(lum > 0)) continue
    const w = scene.worldMatrix(o)
    let spot: [number, number, number] = [0, 0, 1]
    let atten: [number, number] = [0, 1]
    if (l.type === 'spot') {
      // 世界 forward = 世界矩阵第 3 列
      const fx = w[8], fy = w[9], fz = w[10]
      const fl = Math.hypot(fx, fy, fz) || 1
      const cosOuter = Math.cos((l.spotAngle * Math.PI) / 360)
      const cosInner = Math.cos((l.spotAngle * 0.8 * Math.PI) / 360)
      const inv = 1 / Math.max(0.001, cosInner - cosOuter)
      spot = [-fx / fl, -fy / fl, -fz / fl]
      atten = [inv, -cosOuter * inv]
    }
    let e = list[n]
    if (!e) {
      e = { pos: [0, 0, 0], range: 1, color: [0, 0, 0], spot: [0, 0, 1], atten: [0, 1], lum: 0 }
      list[n] = e
    }
    e.pos[0] = w[12]; e.pos[1] = w[13]; e.pos[2] = w[14]
    e.range = Math.max(l.range, 1e-3)
    e.color = color
    e.spot = spot
    e.atten = atten
    e.lum = lum
    n++
  }
  list.length = n
  return list
}

/** 影响包围盒的附加光：包围盒到光源的距离平方 d² < range²，按 lum/(d²+1) 取前 max 个，返回下标 */
export function pickLights(lights: GfxLight[], min: ArrayLike<number>, max: ArrayLike<number>, limit = GFX_MAX_LIGHTS): number[] {
  const out = new Int32Array(limit)
  const n = pickLightsInto(lights, min, max, out, new Float64Array(limit), limit)
  return Array.from(out.subarray(0, n))
}

/** pickLights 的无分配版本：下标写进 out、得分写进 scores（容量至少 limit），返回个数；同分保持光源顺序 */
export function pickLightsInto(lights: GfxLight[], min: ArrayLike<number>, max: ArrayLike<number>, out: Int32Array, scores: Float64Array, limit = GFX_MAX_LIGHTS): number {
  let n = 0
  if (limit <= 0) return 0
  for (let i = 0; i < lights.length; i++) {
    const L = lights[i]
    let d2 = 0
    for (let k = 0; k < 3; k++) {
      const p = L.pos[k]
      const d = p < min[k] ? min[k] - p : p > max[k] ? p - max[k] : 0
      d2 += d * d
    }
    if (d2 >= L.range * L.range) continue
    const s = L.lum / (d2 + 1)
    if (n === limit && s <= scores[limit - 1]) continue
    let j = n < limit ? n++ : limit - 1
    while (j > 0 && scores[j - 1] < s) {
      scores[j] = scores[j - 1]
      out[j] = out[j - 1]
      j--
    }
    scores[j] = s
    out[j] = i
  }
  return n
}

/** 局部包围盒经矩阵变换后的世界包围盒 */
export function worldBounds(m: ArrayLike<number>, min: ArrayLike<number>, max: ArrayLike<number>, outMin: number[], outMax: number[]): void {
  for (let r = 0; r < 3; r++) {
    let lo = m[12 + r], hi = m[12 + r]
    for (let c = 0; c < 3; c++) {
      const a = m[c * 4 + r] * min[c], b = m[c * 4 + r] * max[c]
      lo += Math.min(a, b)
      hi += Math.max(a, b)
    }
    outMin[r] = lo
    outMax[r] = hi
  }
}

/**
 * 世界包围盒是否与视锥相交（8 个角在裁剪空间里全在某一平面外则剔除）。
 * mask 选参与判断的平面（位 1/2 左右、4/8 下上、16 近、32 远）；阴影 pass 顶点着色器把近平面外的压平（pancaking），传 0x2f 忽略近平面
 */
export function boundsVisible(vp: ArrayLike<number>, min: ArrayLike<number>, max: ArrayLike<number>, mask = 0x3f): boolean {
  let out = mask
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? max[0] : min[0], y = i & 2 ? max[1] : min[1], z = i & 4 ? max[2] : min[2]
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12]
    const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13]
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14]
    const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15]
    let o = 0
    if (cx < -cw) o |= 1
    if (cx > cw) o |= 2
    if (cy < -cw) o |= 4
    if (cy > cw) o |= 8
    if (cz < -cw) o |= 16
    if (cz > cw) o |= 32
    out &= o
    if (!out) return true
  }
  return out === 0
}

/** 烘焙目标（PotGfx.Bake 的 targets 一项） */
export interface BakeTarget {
  /** rgba8 / srgb / rgba16f / rgba32f / r8 / rg8，其余按 rgba8 */
  format: string
  mip: boolean
  clamp: boolean
  /** 0 点，1 双线性，2 三线性（没有 mip 时三线性退成双线性） */
  filter: number
  aniso: number
}

/** targets："格式,mip,wrap,filter,aniso" 以分号分隔（空项忽略）；1 到 8 个，否则返回错误（不带 '!'） */
export function parseTargets(targets: string): BakeTarget[] | string {
  const specs = (targets ?? '').split(';').filter((s) => s.length > 0)
  if (specs.length === 0 || specs.length > 8) return '目标数应为 1 到 8'
  return specs.map((spec) => {
    const s = spec.split(',')
    const mip = s.length > 1 && s[1] === '1'
    const f = s.length > 3 ? s[3] : '2'
    const a = s.length > 4 ? s[4].trim() : ''
    return {
      format: s[0].trim(),
      mip,
      clamp: s.length > 2 && s[2] === '1',
      filter: f === '0' ? 0 : f === '1' || !mip ? 1 : 2,
      aniso: /^[+-]?\d+$/.test(a) ? Number(a) : 1,
    }
  })
}

/** 后处理链配置（PotGfx.Post 的 json） */
export interface PostTargetCfg { name: string; width: number; height: number; scale: number; format: string; filter: number; history: number }
export interface PostPassCfg { program: string; output: string; inputs: string[]; bind: number; blend: number }
export interface PostChainCfg { targets: PostTargetCfg[]; passes: PostPassCfg[]; shared: number; stage: number }

/** 解析并校验后处理链（错误文字同 PotGfx.Post）；返回配置与每个 pass 的输入（uniform 名、目标名） */
export function parsePost(json: string): { cfg: PostChainCfg; inputs: [string, string][][] } | string {
  let raw: any
  try {
    raw = JSON.parse(json)
  } catch (e) {
    return `后处理链 JSON 无效：${(e as Error).message}`
  }
  if (!raw || !Array.isArray(raw.passes) || raw.passes.length === 0) return '后处理链没有 pass'
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d)
  const targets: PostTargetCfg[] = (Array.isArray(raw.targets) ? raw.targets : []).map((t: any) => ({
    name: str(t?.name, ''), width: Math.trunc(num(t?.width, 0)), height: Math.trunc(num(t?.height, 0)), scale: num(t?.scale, 1),
    format: str(t?.format, 'rgba16f'), filter: Math.trunc(num(t?.filter, 1)), history: Math.trunc(num(t?.history, 0)),
  }))
  const names = new Set<string>()
  for (const t of targets) {
    if (!t.name || t.name === 'scene' || t.name === 'depth' || t.name === 'screen') return `目标名无效：${t.name}`
    names.add(t.name)
  }
  const passes: PostPassCfg[] = raw.passes.map((p: any) => ({
    program: str(p?.program, ''), output: str(p?.output, ''), inputs: Array.isArray(p?.inputs) ? p.inputs.map(String) : [],
    bind: Math.trunc(num(p?.bind, 0)), blend: Math.trunc(num(p?.blend, 0)),
  }))
  const inputs: [string, string][][] = []
  for (let i = 0; i < passes.length; i++) {
    const pc = passes[i]
    if (pc.output !== 'screen' && !names.has(pc.output)) return `pass ${i} 的输出目标不存在：${pc.output}`
    const ins: [string, string][] = []
    for (const s of pc.inputs) {
      const eq = s.indexOf('=')
      if (eq <= 0) return `pass ${i} 的输入格式应为 uniform=目标：${s}`
      const target = s.slice(eq + 1)
      if (target !== 'scene' && target !== 'depth' && !names.has(target)) return `pass ${i} 的输入目标不存在：${target}`
      ins.push([s.slice(0, eq), target])
    }
    inputs.push(ins)
  }
  return { cfg: { targets, passes, shared: Math.trunc(num(raw.shared, 0)), stage: Math.trunc(num(raw.stage, 0)) }, inputs }
}

/** 后处理目标尺寸：width/height 大于 0 用定值，否则按 scale 乘相机尺寸（四舍五入，至少 1） */
export function postTargetSize(t: PostTargetCfg, W: number, H: number): [number, number] {
  return [t.width > 0 ? t.width : Math.max(1, Math.round(W * t.scale)), t.height > 0 ? t.height : Math.max(1, Math.round(H * t.scale))]
}

// ---- WebGL 部分 ----

/** uniform 类型 → [分量数, 上传方式]；f 浮点向量、i 整数/布尔、u 无符号、m 矩阵（列×行） */
const UNIFORM_TYPES: Record<number, [number, string]> = {
  0x1406: [1, 'f'], 0x8b50: [2, 'f'], 0x8b51: [3, 'f'], 0x8b52: [4, 'f'],
  0x1404: [1, 'i'], 0x8b53: [2, 'i'], 0x8b54: [3, 'i'], 0x8b55: [4, 'i'],
  0x8b56: [1, 'i'], 0x8b57: [2, 'i'], 0x8b58: [3, 'i'], 0x8b59: [4, 'i'],
  0x1405: [1, 'u'], 0x8dc6: [2, 'u'], 0x8dc7: [3, 'u'], 0x8dc8: [4, 'u'],
  0x8b5a: [4, 'm2'], 0x8b5b: [9, 'm3'], 0x8b5c: [16, 'm4'],
  0x8b65: [6, 'm2x3'], 0x8b66: [8, 'm2x4'], 0x8b67: [6, 'm3x2'], 0x8b68: [12, 'm3x4'], 0x8b69: [8, 'm4x2'], 0x8b6a: [12, 'm4x3'],
}

/** 采样器类型 → 贴图目标名 */
const SAMPLER_TARGETS: Record<number, 'TEXTURE_2D' | 'TEXTURE_CUBE_MAP' | 'TEXTURE_3D' | 'TEXTURE_2D_ARRAY'> = {
  0x8b5e: 'TEXTURE_2D', 0x8b62: 'TEXTURE_2D', 0x8dca: 'TEXTURE_2D', 0x8dd2: 'TEXTURE_2D',
  0x8b60: 'TEXTURE_CUBE_MAP', 0x8dc5: 'TEXTURE_CUBE_MAP', 0x8dcc: 'TEXTURE_CUBE_MAP', 0x8dd4: 'TEXTURE_CUBE_MAP',
  0x8b5f: 'TEXTURE_3D', 0x8dcb: 'TEXTURE_3D', 0x8dd3: 'TEXTURE_3D',
  0x8dc1: 'TEXTURE_2D_ARRAY', 0x8dc4: 'TEXTURE_2D_ARRAY', 0x8dcf: 'TEXTURE_2D_ARRAY', 0x8dd7: 'TEXTURE_2D_ARRAY',
}

interface UniformInfo {
  name: string
  loc: WebGLUniformLocation
  comps: number
  kind: string
  size: number
  /** 上次上传的值（程序的 uniform 状态在 GL 里保留，相同则跳过上传） */
  last: Float32Array | null
  /** 数据不足时补零用的缓冲 */
  pad: Float32Array | null
  /** 整数类型的转换缓冲 */
  ints: Int32Array | Uint32Array | null
}

interface SamplerInfo {
  name: string
  target: number
  unit: number
}

interface GfxProgram {
  program: WebGLProgram
  vs: string
  fs: string
  inputs: GfxInputs
  uniforms: UniformInfo[]
  samplers: SamplerInfo[]
  /** 重建 VAO 用 */
  serial: number
}

export interface GfxBinding {
  program: string
  flags: number
  queue: number
  shadows: boolean
  uniforms: Map<string, Float32Array>
  textures: Map<string, number>
  inst: { count: number; layout: InstanceLayout; buffer: WebGLBuffer; serial: number } | null
  vao: { key: string; vao: WebGLVertexArrayObject; constants: number[] } | null
}

interface GfxMesh {
  version: number
  count: number
  min: [number, number, number]
  max: [number, number, number]
  /** 0-4 内置通道、自定义属性按 UV 通道号（8 + ch） */
  buffers: Map<number, { buf: WebGLBuffer; size: number; name?: string }>
  index: WebGLBuffer
  serial: number
}

/** 本帧全局量（gl.ts 的 frame） */
export interface GfxGlobals {
  fogColor: ArrayLike<number>
  fogDensity: number
  fogHeight: number
  fogBase: number
  fogSun: number
  sunDir: ArrayLike<number>
  sunColor: ArrayLike<number>
  time: number
}

/** 一个相机 pass 的输入（gl.ts 在 drawWorld 里给出） */
export interface GfxPass {
  view: M4
  proj: M4
  viewProj: M4
  camPos: ArrayLike<number>
  /** 相机像素尺寸（pot_ScreenSize） */
  screenW: number
  screenH: number
  /** 实际渲染尺寸（含 renderScale，pot_Resolution） */
  resW: number
  resH: number
  fov: number
  aspect: number
  near: number
  far: number
  /** 剔除的层掩码 */
  exclude: number
  /** 正在画平面反射（此时不采样 planarTex） */
  reflecting: boolean
  planarTex: WebGLTexture | null
  planarVP: M4 | null
  planarHeight: number
  shadow: ShadowSetup | null
  shadowTex: WebGLTexture | null
  envCube: WebGLTexture | null
  sh: Float32Array | null
  globals: GfxGlobals
  /** 透明队列可采样的场景深度拷贝 */
  sceneDepth: WebGLTexture | null
}

/** gl.ts 提供的资源 */
export interface GfxContext {
  /** 场景贴图 id → GPU 贴图（不存在为 null） */
  texture(scene: WebScene, id: number): WebGLTexture | null
  white: WebGLTexture
  black: WebGLTexture
}

/** 后处理读写的画面（WebPost 给出：已解析的场景颜色目标） */
export interface PostSurface {
  fbo: WebGLFramebuffer
  tex: WebGLTexture
  w: number
  h: number
}

interface PostRT extends PostSurface {
  internal: number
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
  /** 绑定已释放时用的空绑定（按 pass 各一个，VAO 缓存不互相冲掉） */
  empties: (GfxBinding | null)[]
}

const DEPTH_VS = `#version 300 es
layout(location = 0) in vec3 aPos;
uniform mat4 uMVP;
void main() { gl_Position = uMVP * vec4(aPos, 1.0); }`
const DEPTH_FS = `#version 300 es
precision mediump float;
void main() {}`

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
const ZERO64 = new Float32Array(64)
const ZERO16 = new Float32Array(16)
const DEFAULT_ATTRIBS = [[0, 0, 0, 1], [0, 1, 0, 0], [0, 0, 0, 0], [1, 1, 1, 1], [1, 0, 0, 1]]

/** 一个要画的绑定（collect 的条目，对象池复用） */
interface DrawEntry {
  b: GfxBinding
  p: GfxProgram
  m: GfxMesh
  model: ArrayLike<number>
  min: number[]
  max: number[]
  d: number
}

function sameValues(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function lin3(c: ArrayLike<number>): [number, number, number] {
  return [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])]
}

export class WebGfx implements WebGfxBackend {
  readonly backendName = 'webgl2' as const
  readonly gl: WebGL2RenderingContext
  private ctx: GfxContext
  private programs = new Map<string, GfxProgram>()
  readonly binds = new Map<number, GfxBinding>()
  private meshes = new Map<string, GfxMesh | null>()
  private builtins = new Map<string, Float32Array>()
  private serial = 0
  private lastTime = -1
  private dt = 0
  private frameCount = 0
  /** 本帧 gfx 绘制与 uniform 上传字节统计（extraStats 用） */
  lastDraws = 0
  lastUboBytes = 0
  /** 绘制用的场景（宿主 attach） */
  scene: WebScene | null = null
  /** 烘焙临时绑定的下一个 id（负数递减，同 BakeBegin） */
  private nextBake = -1
  /** 烘焙生成的贴图 id → GPU 贴图（贴图表里销毁后在下一帧释放） */
  private baked = new Map<number, WebGLTexture>()
  private quadMesh: GfxMesh | null = null
  /** 最近一次主相机 pass（烘焙取环境贴图、后处理取帧内置量） */
  private lastPass: GfxPass | null = null
  private colorFloat: boolean
  private floatLinear: boolean
  private aniso: EXT_texture_filter_anisotropic | null
  /** 当前后处理链（Post） */
  private chain: PostChainState | null = null
  /** 后处理的场景画面拷贝（scene 输入） */
  private postScene: PostRT | null = null
  /** 深度预渲染：只写深度的程序与按网格缓存的 VAO */
  private depthProg: { p: WebGLProgram; mvp: WebGLUniformLocation | null } | null = null
  private depthVaos = new Map<number, WebGLVertexArrayObject>()
  /** 上次 applyState 的 flags（NaN 表示 GL 状态未知；restore 与每轮绘制开头重置） */
  private applied = NaN
  /** draw() 期间各纹理单元已绑的贴图（只在 draw 内有效，外部可能改动单元绑定） */
  private unitTex: (WebGLTexture | null | undefined)[] = []
  private cacheUnits = false
  /** collect 复用的条目池与结果列表、已销毁绑定的 id */
  private entryPool: DrawEntry[] = []
  private listBuf: DrawEntry[] = []
  private dead: number[] = []
  /** 附加光挑选的临时缓冲 */
  private pickIdx = new Int32Array(GFX_MAX_LIGHTS)
  private pickScore = new Float64Array(GFX_MAX_LIGHTS)
  /** 本帧附加光（复用，避免每帧 new 数组与对象） */
  private lightBuf: GfxLight[] = []
  private lightN = 0
  private mvp = new Float32Array(16)
  constructor(gl: WebGL2RenderingContext, ctx: GfxContext) {
    this.gl = gl
    this.ctx = ctx
    this.colorFloat = !!gl.getExtension('EXT_color_buffer_float')
    this.floatLinear = !!gl.getExtension('OES_texture_float_linear')
    this.aniso = gl.getExtension('EXT_texture_filter_anisotropic')
  }

  attach(scene: WebScene): void {
    this.scene = scene
  }

  /** 每帧开头：Time.deltaTime 与 frameCount；释放已销毁的烘焙贴图 */
  beginFrame(time: number): void {
    this.dt = this.lastTime < 0 ? 0 : Math.max(0, time - this.lastTime)
    this.lastTime = time
    this.frameCount++
    this.lastDraws = 0
    this.lastUboBytes = 0
    if (this.baked.size) this.sweepBaked()
  }

  /** gl.ts 每帧给出主相机 pass（不论有没有绑定对象） */
  framePass(pass: GfxPass): void {
    this.lastPass = pass
  }

  // ---- 程序 ----

  program(name: string, vs: string, fs: string): string {
    const old = this.programs.get(name)
    if (old && old.vs === vs && old.fs === fs) return ''
    const gl = this.gl
    const compile = (type: number, src: string, tag: string): WebGLShader | string => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, toGles300(src))
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = (gl.getShaderInfoLog(s) || '编译失败').trim()
        gl.deleteShader(s)
        return log.split('\n').map((l) => `[${tag}] ${l}`).join('\n')
      }
      return s
    }
    const v = compile(gl.VERTEX_SHADER, vs, 'vertex')
    const f = compile(gl.FRAGMENT_SHADER, fs, 'fragment')
    if (typeof v === 'string' || typeof f === 'string') {
      if (typeof v !== 'string') gl.deleteShader(v)
      if (typeof f !== 'string') gl.deleteShader(f)
      return [v, f].filter((x) => typeof x === 'string').join('\n')
    }
    const p = gl.createProgram()!
    gl.attachShader(p, v)
    gl.attachShader(p, f)
    gl.linkProgram(p)
    gl.deleteShader(v)
    gl.deleteShader(f)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const log = (gl.getProgramInfoLog(p) || '链接失败').trim()
      gl.deleteProgram(p)
      return log.split('\n').map((l) => `[link] ${l}`).join('\n')
    }
    const uniforms: UniformInfo[] = []
    const samplers: SamplerInfo[] = []
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number
    gl.useProgram(p)
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i)
      if (!info || !info.name) continue
      const loc = gl.getUniformLocation(p, info.name)
      if (!loc) continue
      const uname = info.name.endsWith('[0]') ? info.name.slice(0, -3) : info.name
      if (uname.includes('.') || uname.includes('[')) continue
      const target = SAMPLER_TARGETS[info.type]
      if (target) {
        if (samplers.length >= GFX_MAX_SAMPLERS) continue
        const unit = GFX_FIRST_UNIT + samplers.length
        samplers.push({ name: uname, target: gl[target], unit })
        gl.uniform1i(loc, unit)
        continue
      }
      const t = UNIFORM_TYPES[info.type]
      if (t) uniforms.push({ name: uname, loc, comps: t[0], kind: t[1], size: info.size, last: null, pad: null, ints: null })
    }
    if (old) gl.deleteProgram(old.program)
    this.programs.set(name, { program: p, vs, fs, inputs: parseInputs(vs), uniforms, samplers, serial: ++this.serial })
    return ''
  }

  destroyProgram(name: string): void {
    const p = this.programs.get(name)
    if (!p) return
    this.gl.deleteProgram(p.program)
    this.programs.delete(name)
  }

  // ---- 绑定 ----

  /** 对象绑定或烘焙用的临时绑定 */
  find(id: number): GfxBinding | undefined {
    return this.binds.get(id)
  }

  bind(id: number, program: string, flags: number, queue: number, shadows: number): void {
    const old = this.binds.get(id)
    if (!program) {
      if (old) this.release(id, old)
      return
    }
    if (old) {
      old.program = program
      old.flags = flags >>> 0
      old.queue = queue
      old.shadows = shadows !== 0
      return
    }
    this.binds.set(id, {
      program, flags: flags >>> 0, queue, shadows: shadows !== 0,
      uniforms: new Map(), textures: new Map(), inst: null, vao: null,
    })
  }

  uniform(id: number, name: string, _n: number, x: number, y: number, z: number, w: number): void {
    const b = this.find(id)
    if (!b) return
    let a = b.uniforms.get(name)
    if (!a || a.length !== 4) b.uniforms.set(name, (a = new Float32Array(4)))
    a[0] = x; a[1] = y; a[2] = z; a[3] = w
  }

  uniformArray(id: number, name: string, data: ArrayBuffer | ArrayBufferView): void {
    const b = this.find(id)
    if (!b) return
    const n = (data.byteLength & ~3) >> 2
    const src = ArrayBuffer.isView(data)
      ? (data instanceof Float32Array && data.length === n
          ? data
          : (data.byteOffset & 3) === 0
            ? new Float32Array(data.buffer as ArrayBuffer, data.byteOffset, n)
            : new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + n * 4) as ArrayBuffer))
      : new Float32Array(data, 0, n)
    // 同名同长度复用缓冲（游戏常每帧更新同一组参数），只拷贝不分配
    let a = b.uniforms.get(name)
    if (!a || a.length !== n) b.uniforms.set(name, (a = new Float32Array(n)))
    a.set(src)
  }

  texture(id: number, name: string, tex: number): void {
    const b = this.find(id)
    if (!b) return
    if (tex) b.textures.set(name, tex)
    else b.textures.delete(name)
  }

  instances(id: number, count: number, layout: string, data: ArrayBuffer | ArrayBufferView): string {
    const b = this.binds.get(id)
    if (!b) return '实体没有绑定运行时着色器，先调用 shader()'
    const gl = this.gl
    if (count <= 0) {
      if (b.inst) {
        gl.deleteBuffer(b.inst.buffer)
        b.inst = null
      }
      return ''
    }
    const parsed = parseInstanceLayout(layout)
    if (typeof parsed === 'string') return parsed
    const need = parsed.floats * count
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
    if (bytes.byteLength < need * 4) return `实例数据长度不足：需要 ${need} 个 float`
    const buffer = b.inst?.buffer ?? gl.createBuffer()!
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, bytes.subarray(0, need * 4), gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    const sameLayout = b.inst && b.inst.layout.items.map((i) => `${i.name}:${i.comps}`).join(';') === parsed.items.map((i) => `${i.name}:${i.comps}`).join(';')
    b.inst = { count, layout: parsed, buffer, serial: sameLayout ? b.inst!.serial : ++this.serial }
    return ''
  }

  /** 有绑定的对象不走普通绘制 */
  bound(id: number): boolean {
    return this.binds.has(id)
  }

  /** 有绑定的对象是否投射阴影（shadows 为真且没有实例） */
  casts(id: number): boolean {
    const b = this.binds.get(id)
    return !!b && b.shadows && !b.inst
  }

  /** 有绑定且标了不做视锥剔除（F_NO_FRUSTUM_CULL：顶点着色器会移动顶点，网格包围盒不可信） */
  noCull(id: number): boolean {
    const b = this.binds.get(id)
    return !!b && (b.flags & F_NO_FRUSTUM_CULL) !== 0
  }

  private release(id: number, b: GfxBinding): void {
    const gl = this.gl
    if (b.inst) gl.deleteBuffer(b.inst.buffer)
    if (b.vao) gl.deleteVertexArray(b.vao.vao)
    this.binds.delete(id)
  }

  // ---- 烘焙 ----

  /** BakeBegin：临时绑定（负 id），之后用 uniform/uniformArray/texture 设参数，再调用 bake */
  bakeBegin(): number {
    const id = this.nextBake
    this.nextBake = this.nextBake <= -0x3fffffff ? -1 : this.nextBake - 1
    this.binds.set(id, { program: '', flags: 0, queue: 0, shadows: false, uniforms: new Map(), textures: new Map(), inst: null, vao: null })
    return id
  }

  /** 目标格式（BakeFormat）：rgba16f 需要 EXT_color_buffer_float，没有时退回 rgba8；rgba32f 没有 OES_texture_float_linear 时只能点采样 */
  targetFormat(name: string): { internal: number; filterable: boolean } {
    const gl = this.gl
    switch (name) {
      case 'srgb': return { internal: gl.SRGB8_ALPHA8, filterable: true }
      case 'rgba16f': return this.colorFloat ? { internal: gl.RGBA16F, filterable: true } : { internal: gl.RGBA8, filterable: true }
      case 'rgba32f': return this.colorFloat ? { internal: gl.RGBA32F, filterable: this.floatLinear } : { internal: gl.RGBA8, filterable: true }
      case 'r8': return { internal: gl.R8, filterable: true }
      case 'rg8': return { internal: gl.RG8, filterable: true }
      default: return { internal: gl.RGBA8, filterable: true }
    }
  }

  /** 建一张可渲染贴图（不可过滤的格式强制点采样、不建 mip） */
  private targetTexture(w: number, h: number, t: BakeTarget): { tex: WebGLTexture; mip: boolean } {
    const gl = this.gl
    const f = this.targetFormat(t.format)
    const mip = t.mip && f.filterable
    const filter = f.filterable ? t.filter : 0
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + GFX_FIRST_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, mip ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1, f.internal, w, h)
    const wrap = t.clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap)
    const mag = filter === 0 ? gl.NEAREST : gl.LINEAR
    const min = !mip ? mag : filter === 0 ? gl.NEAREST_MIPMAP_NEAREST : filter === 1 ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR_MIPMAP_LINEAR
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min)
    if (this.aniso && t.aniso > 1 && filter > 0) {
      const max = gl.getParameter(this.aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number
      gl.texParameterf(gl.TEXTURE_2D, this.aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(t.aniso, max || 1))
    }
    return { tex, mip }
  }

  /** 全屏四边形：位置即裁剪坐标，UV 0..1，v=0 在裁剪 y=-1（GL 的贴图第 0 行） */
  private quad(): GfxMesh {
    if (this.quadMesh) return this.quadMesh
    const pos = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0])
    const nrm = new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1])
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
    this.quadMesh = this.uploadMesh([[0, pos, 3], [1, nrm, 3], [2, uv, 2]], new Uint32Array([0, 1, 2, 0, 2, 3]), [-1, -1, 0], [1, 1, 0], 0)
    return this.quadMesh
  }

  /** 全屏绘制的内置量：单位模型矩阵；不受阴影、附加光、平面反射影响。返回恢复函数 */
  private fullscreenBuiltins(w: number, h: number): () => void {
    this.set('pot_Model', IDENTITY)
    this.set('pot_ModelInv', IDENTITY)
    this.set('pot_NormalMatrix', [1, 0, 0, 0, 1, 0, 0, 0, 1])
    this.vec('pot_ScreenSize', w, h, 1 / w, 1 / h)
    const saved = ['pot_ShadowParams', 'pot_LightCount', 'pot_Planar'].map((n) => {
      let a = this.builtins.get(n)
      if (!a) this.builtins.set(n, (a = new Float32Array(4)))
      const v = a[0]
      a[0] = 0
      return () => { a![0] = v }
    })
    return () => saved.forEach((f) => f())
  }

  /**
   * Bake：用程序画一个全屏四边形到新建的贴图（多目标时 MRT），登记进贴图表，返回 id 列表（逗号分隔）；出错返回 "!原因"。
   * 临时绑定随之释放。不剔除、不写深度、关深度测试，blend 为混合位。
   */
  bake(id: number, program: string, width: number, height: number, targets: string, blend: number): string {
    const b = id < 0 ? this.binds.get(id) : undefined
    if (!b) return '!无效的烘焙句柄'
    this.binds.delete(id)
    const free = () => { if (b.vao) this.gl.deleteVertexArray(b.vao.vao) }
    const scene = this.scene
    const p = this.programs.get(program ?? '')
    if (!scene) return '!没有场景'
    if (!p) return '!程序不存在：' + program
    if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192)) return `!尺寸无效：${width}x${height}`
    width = Math.trunc(width)
    height = Math.trunc(height)
    const specs = parseTargets(targets)
    if (typeof specs === 'string') return '!' + specs
    const gl = this.gl
    const maxDraw = (gl.getParameter(gl.MAX_DRAW_BUFFERS) as number) || 4
    if (specs.length > maxDraw) return `!目标数超过本机 WebGL2 的上限 ${maxDraw}`

    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    const made = specs.map((s, i) => {
      const t = this.targetTexture(width, height, s)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t.tex, 0)
      return t
    })
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.drawBuffers(specs.map((_, i) => gl.COLOR_ATTACHMENT0 + i))
    const done = () => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.deleteFramebuffer(fbo)
      free()
    }
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      done()
      for (const t of made) gl.deleteTexture(t.tex)
      return '!烘焙目标不完整（格式在本机不可渲染）'
    }
    gl.viewport(0, 0, width, height)
    for (let i = 0; i < specs.length; i++) gl.clearBufferfv(gl.COLOR, i, [0, 0, 0, 0])

    const restore = this.fullscreenBuiltins(width, height)
    this.vec('pot_Time', Math.max(0, this.lastTime), this.dt, this.frameCount, Math.max(0, this.lastTime))
    // 环境贴图取最近一帧；阴影贴图白、平面反射黑（reflecting）、场景深度白（队列 2）
    const lp = this.lastPass
    const pass: GfxPass | null = lp ? { ...lp, reflecting: true, shadow: null, shadowTex: null, sceneDepth: null } : null
    this.drawMesh(scene, b, p, this.quad(), 2 | ((blend & 3) << F_BLEND_SHIFT) | F_NO_DEPTH_TEST, pass, 2)
    restore()
    this.restore()
    gl.activeTexture(gl.TEXTURE0 + GFX_FIRST_UNIT)
    for (const t of made) {
      if (!t.mip) continue
      gl.bindTexture(gl.TEXTURE_2D, t.tex)
      gl.generateMipmap(gl.TEXTURE_2D)
    }
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE0)
    done()
    return made.map((t, i) => {
      const s = specs[i]
      const tid = scene.textures.adopt(t.tex, width, height, t.mip, s.clamp ? 1 : 0, s.filter, s.aniso)
      this.baked.set(tid, t.tex)
      return tid
    }).join(',')
  }

  /** 贴图表里已销毁（或场景清空）的烘焙贴图：释放 GPU 资源 */
  private sweepBaked(): void {
    const s = this.scene
    if (!s) return
    for (const [id, tex] of this.baked) {
      if (s.textures.get(id)?.gpu === tex) continue
      this.gl.deleteTexture(tex)
      this.baked.delete(id)
    }
  }

  // ---- 后处理链 ----

  /** Post：设置每帧后处理链（替换旧链），空串表示关闭；成功返回空串，否则为错误（文字同 PotGfx.Post） */
  post(json: string): string {
    this.releasePost()
    if (!json) return ''
    const r = parsePost(json)
    if (typeof r === 'string') return r
    const targets = new Map<string, PostTargetState>()
    for (const t of r.cfg.targets) targets.set(t.name, { cfg: t, rts: [null, null], cur: 0, fresh: true })
    this.chain = { cfg: r.cfg, inputs: r.inputs, targets, disabled: r.cfg.passes.map(() => false), empties: r.cfg.passes.map(() => null) }
    return ''
  }

  /** PostEnable：关闭输出到普通目标的 pass 时，该目标清成透明黑；history 目标保留；写 screen 的画面保持上一步 */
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

  /** 后处理链挂在哪：-1 没有链、0 URP 后处理之前、1 URP 后处理之后（Web 没有宿主内置后处理，两者都在场景目标上执行） */
  postStage(): number {
    return this.chain ? (this.chain.cfg.stage === 1 ? 1 : 0) : -1
  }

  /** 本帧要不要场景深度拷贝：后处理链读 depth，或透明队列的程序采样 pot_SceneDepth */
  wantsDepth(): boolean {
    const c = this.chain
    if (c && c.inputs.some((ins, i) => !c.disabled[i] && ins.some(([, t]) => t === 'depth'))) return true
    for (const [id, b] of this.binds) {
      if (id < 0 || b.queue !== 1) continue
      const p = this.programs.get(b.program)
      if (p && p.samplers.some((s) => s.name === 'pot_SceneDepth')) return true
    }
    return false
  }

  private postRT(rt: PostRT | null, w: number, h: number, format: string, filter: number): { rt: PostRT; created: boolean } {
    const gl = this.gl
    const f = this.targetFormat(format)
    if (rt && rt.w === w && rt.h === h && rt.internal === f.internal) return { rt, created: false }
    if (rt) this.freeRT(rt)
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + GFX_FIRST_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, f.internal, w, h)
    const mode = filter === 0 || !f.filterable ? gl.NEAREST : gl.LINEAR
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mode)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mode)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE0)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { rt: { fbo, tex, w, h, internal: f.internal }, created: true }
  }

  private freeRT(rt: PostRT): void {
    this.gl.deleteFramebuffer(rt.fbo)
    this.gl.deleteTexture(rt.tex)
  }

  /**
   * RunPost：按链逐 pass 画全屏四边形。screen 为相机画面（读写），copy 把画面拷到给定目标（scene 输入用），depth 为场景深度拷贝。
   * 调用后帧缓冲绑定已改变，状态经 restore() 恢复。
   */
  runPost(screen: PostSurface, copy: (dst: PostSurface) => void, depth: WebGLTexture | null): void {
    const c = this.chain
    const scene = this.scene
    const lp = this.lastPass
    if (!c || !scene || !lp) return
    const gl = this.gl
    const W = Math.max(1, screen.w), H = Math.max(1, screen.h)
    const usesScene = c.inputs.some((ins, i) => !c.disabled[i] && ins.some(([, t]) => t === 'scene'))
    if (usesScene) {
      this.postScene = this.postRT(this.postScene, W, H, 'rgba16f', 1).rt
      copy(this.postScene)
    }
    for (const t of c.targets.values()) {
      const [w, h] = postTargetSize(t.cfg, W, H)
      for (let i = 0; i < (t.cfg.history ? 2 : 1); i++) {
        const r = this.postRT(t.rts[i], w, h, t.cfg.format, t.cfg.filter)
        t.rts[i] = r.rt
        if (r.created) t.fresh = true
      }
      if (t.fresh) {
        for (const rt of t.rts) {
          if (!rt) continue
          gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo)
          gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0])
        }
        t.fresh = false
      }
    }

    const pass: GfxPass = { ...lp, sceneDepth: null }
    this.frameBuiltins(scene, pass)
    const restoreLights = (() => {
      let a = this.builtins.get('pot_LightCount')
      if (!a) this.builtins.set('pot_LightCount', (a = new Float32Array(4)))
      const v = a[0]
      a[0] = 0
      return () => { a![0] = v }
    })()
    this.set('pot_Model', IDENTITY)
    this.set('pot_ModelInv', IDENTITY)
    this.set('pot_NormalMatrix', [1, 0, 0, 0, 1, 0, 0, 0, 1])
    const shared = this.binds.get(c.cfg.shared) ?? null
    const quad = this.quad()
    const inputs = new Map<string, WebGLTexture>()
    for (let i = 0; i < c.cfg.passes.length; i++) {
      if (c.disabled[i]) continue
      const pc = c.cfg.passes[i]
      const p = this.programs.get(pc.program)
      if (!p) continue
      let b = this.binds.get(pc.bind)
      if (!b) b = c.empties[i] ??= { program: '', flags: 0, queue: 0, shadows: false, uniforms: new Map(), textures: new Map(), inst: null, vao: null }
      inputs.clear()
      for (const [u, tn] of c.inputs[i]) {
        let tex: WebGLTexture | null
        if (tn === 'scene') tex = this.postScene?.tex ?? null
        else if (tn === 'depth') tex = depth ?? this.ctx.white
        else {
          const t = c.targets.get(tn)!
          tex = t.rts[t.cfg.history ? t.cur : 0]?.tex ?? null
        }
        if (tex) inputs.set(u, tex)
      }
      let out: PostSurface = screen
      const ot = pc.output === 'screen' ? null : c.targets.get(pc.output)!
      if (ot) out = ot.rts[ot.cfg.history ? 1 - ot.cur : 0]!
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo)
      gl.viewport(0, 0, out.w, out.h)
      this.vec('pot_ScreenSize', out.w, out.h, 1 / out.w, 1 / out.h)
      this.drawMesh(scene, b, p, quad, 2 | ((pc.blend & 3) << F_BLEND_SHIFT) | F_NO_DEPTH_TEST, pass, 2, shared, inputs)
      if (ot && ot.cfg.history) ot.cur = 1 - ot.cur
    }
    restoreLights()
    this.restore()
  }

  /** 释放后处理链：目标、各 pass 与共享的临时绑定 */
  private releasePost(): void {
    const c = this.chain
    if (!c) return
    for (const t of c.targets.values()) for (const rt of t.rts) if (rt) this.freeRT(rt)
    for (const pc of c.cfg.passes) {
      const b = pc.bind < 0 ? this.binds.get(pc.bind) : undefined
      if (b) this.release(pc.bind, b)
    }
    const sb = c.cfg.shared < 0 ? this.binds.get(c.cfg.shared) : undefined
    if (sb) this.release(c.cfg.shared, sb)
    for (const e of c.empties) if (e?.vao) this.gl.deleteVertexArray(e.vao.vao)
    this.chain = null
    if (this.postScene) this.freeRT(this.postScene)
    this.postScene = null
  }

  // ---- 深度预渲染 ----

  /**
   * 透明队列里带 sceneDepth 的网格写进场景深度拷贝（只写深度、用网格原始顶点、不做 alpha 裁剪；对应原生的 DepthOnly 预渲染）。
   * 调用前帧缓冲为深度拷贝、视口已设好。返回画了几个。
   */
  drawDepth(scene: WebScene, pass: GfxPass): number {
    if (!this.binds.size) return 0
    const list = this.collect(scene, 1, pass, true)
    if (!list.length) return 0
    const gl = this.gl
    if (!this.depthProg) {
      const p = this.linkDepth()
      this.depthProg = { p, mvp: gl.getUniformLocation(p, 'uMVP') }
    }
    gl.useProgram(this.depthProg.p)
    this.applied = NaN
    const mvp = this.mvp
    let n = 0
    for (const e of list) {
      if (e.b.inst) continue
      multiply(pass.viewProj, e.model, mvp)
      gl.uniformMatrix4fv(this.depthProg.mvp, false, mvp)
      gl.bindVertexArray(this.depthVao(e.m))
      this.applyState((e.b.flags & (F_CULL_MASK | F_FRONT_CCW)) | F_DEPTH_WRITE)
      gl.drawElements(gl.TRIANGLES, e.m.count, gl.UNSIGNED_INT, 0)
      n++
    }
    this.restore()
    return n
  }

  private linkDepth(): WebGLProgram {
    const gl = this.gl
    const p = gl.createProgram()!
    for (const [type, src] of [[gl.VERTEX_SHADER, DEPTH_VS], [gl.FRAGMENT_SHADER, DEPTH_FS]] as const) {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      gl.attachShader(p, s)
      gl.deleteShader(s)
    }
    gl.linkProgram(p)
    return p
  }

  private depthVao(m: GfxMesh): WebGLVertexArrayObject {
    let v = this.depthVaos.get(m.serial)
    if (v) return v
    const gl = this.gl
    v = gl.createVertexArray()!
    gl.bindVertexArray(v)
    const e = m.buffers.get(0)!
    gl.bindBuffer(gl.ARRAY_BUFFER, e.buf)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.index)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    this.depthVaos.set(m.serial, v)
    return v
  }

  // ---- 网格 ----

  private mesh(scene: WebScene, shape: string): GfxMesh | null {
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
        const chans: [number, Float32Array | null, number, string?][] = [
          [0, data.positions, 3], [1, data.normals, 3], [2, data.uvs, 2], [3, data.colors, 4], [4, data.tangents, 4],
        ]
        for (const [ch, a] of data.attributes) chans.push([8 + ch, a.data, a.size, a.name])
        g = this.uploadMesh(chans, data.indices, data.min, data.max, data.version)
        this.meshes.set(shape, g)
      }
      return g
    }
    if (this.meshes.has(shape)) return this.meshes.get(shape)!
    const data = primitiveMesh(shape)
    let g: GfxMesh | null = null
    if (data) {
      const vc = data.positions.length / 3
      const min: [number, number, number] = [Infinity, Infinity, Infinity]
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
      for (let i = 0; i < vc; i++)
        for (let k = 0; k < 3; k++) {
          const v = data.positions[i * 3 + k]
          if (v < min[k]) min[k] = v
          if (v > max[k]) max[k] = v
        }
      const tangents = data.uvs ? computeTangents(data.positions, data.normals, data.uvs, data.indices, vc) : null
      g = this.uploadMesh([[0, data.positions, 3], [1, data.normals, 3], [2, data.uvs, 2], [4, tangents, 4]], data.indices, min, max, 0)
    }
    this.meshes.set(shape, g)
    return g
  }

  private uploadMesh(chans: [number, Float32Array | null, number, string?][], indices: Uint32Array, min: ArrayLike<number>, max: ArrayLike<number>, version: number): GfxMesh {
    const gl = this.gl
    gl.bindVertexArray(null)
    const buffers: GfxMesh['buffers'] = new Map()
    for (const [ch, arr, size, name] of chans) {
      if (!arr) continue
      const buf = gl.createBuffer()!
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW)
      buffers.set(ch, { buf, size, name })
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    const index = gl.createBuffer()!
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)
    return {
      version, count: indices.length, buffers, index, serial: ++this.serial,
      min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]],
    }
  }

  private freeMesh(m: GfxMesh): void {
    for (const b of m.buffers.values()) this.gl.deleteBuffer(b.buf)
    this.gl.deleteBuffer(m.index)
    const v = this.depthVaos.get(m.serial)
    if (v) {
      this.gl.deleteVertexArray(v)
      this.depthVaos.delete(m.serial)
    }
  }

  /** 绑定的 VAO（网格、程序或实例布局变化时重建）；constants 为没有数据、需要设常量的 location */
  private vao(b: GfxBinding, p: GfxProgram, m: GfxMesh): { vao: WebGLVertexArrayObject; constants: number[] } {
    const key = `${m.serial}|${p.serial}|${b.inst ? b.inst.serial : 0}`
    if (b.vao && b.vao.key === key) return b.vao
    const gl = this.gl
    if (b.vao) gl.deleteVertexArray(b.vao.vao)
    const vao = gl.createVertexArray()!
    const constants: number[] = []
    gl.bindVertexArray(vao)
    const attach = (loc: number, buf: WebGLBuffer, size: number, stride: number, offset: number, divisor: number) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset)
      gl.vertexAttribDivisor(loc, divisor)
    }
    for (let loc = 0; loc < 16; loc++) {
      if (loc < 5) {
        const e = m.buffers.get(loc)
        if (e) attach(loc, e.buf, e.size, 0, 0, 0)
        else constants.push(loc)
        continue
      }
      const name = p.inputs.names[loc]
      if (!name) continue
      if (p.inputs.instanced[loc]) {
        const item = b.inst?.layout.items.find((i) => i.name === name)
        if (b.inst && item) attach(loc, b.inst.buffer, item.comps, b.inst.layout.floats * 4, item.offset * 4, 1)
        else constants.push(loc)
        continue
      }
      let e: { buf: WebGLBuffer; size: number } | undefined
      for (const [ch, v] of m.buffers) if (ch >= 8 && v.name === name) e = v
      if (e) attach(loc, e.buf, e.size, 0, 0, 0)
      else constants.push(loc)
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.index)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    b.vao = { key, vao, constants }
    return b.vao
  }

  // ---- 内置量 ----

  private set(name: string, v: ArrayLike<number>): void {
    this.buf(name, v.length).set(v)
  }

  /** 内置量的缓冲（长度不符时重建），调用方直接写入 */
  private buf(name: string, n: number): Float32Array {
    let a = this.builtins.get(name)
    if (!a || a.length !== n) this.builtins.set(name, (a = new Float32Array(n)))
    return a
  }

  private vec(name: string, x: number, y: number, z: number, w: number): void {
    const a = this.buf(name, 4)
    a[0] = x
    a[1] = y
    a[2] = z
    a[3] = w
  }

  /** FrameBuiltins：相机、时间、太阳、环境光、雾、反射、阴影 */
  frameBuiltins(scene: WebScene, p: GfxPass): void {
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
    this.vec('pot_Env', a.reflection, p.envCube ? 1 : 0, 0, 0)
    const planarOn = !p.reflecting && !!p.planarTex
    this.vec('pot_Planar', planarOn ? 1 : 0, p.planarHeight, 0, 0)
    this.set('pot_PlanarVP', planarOn && p.planarVP ? p.planarVP : IDENTITY)
    this.set('pot_ScreenVP', p.viewProj)
    invert(p.viewProj, this.buf('pot_ScreenInvVP', 16))
    this.vec('pot_DepthParams', p.near, p.far, 0, 0)
    const fov = (p.fov * Math.PI) / 180
    this.vec('pot_Camera', fov, p.aspect, Math.tan(fov * 0.5), 0)
    const rw = Math.max(1, p.resW), rh = Math.max(1, p.resH)
    this.vec('pot_Resolution', rw, rh, 1 / rw, 1 / rh)
    const s = p.shadow
    if (s && p.shadowTex) {
      this.set('pot_ShadowMatrix', s.matrices)
      this.set('pot_ShadowSpheres', s.spheres)
      this.vec('pot_ShadowParams', 1, s.count, s.distance, 0)
    } else {
      this.set('pot_ShadowMatrix', ZERO64)
      this.set('pot_ShadowSpheres', ZERO16)
      this.vec('pot_ShadowParams', 0, 0, 0, 0)
    }
  }

  /** ObjectBuiltins：模型矩阵、逆矩阵与法线矩阵（(M⁻¹)ᵀ 左上 3×3，列主序） */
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
    // 上个对象多出的光清零（缓冲重建时本来就是 0）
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

  // ---- 绘制 ----

  /** 上传程序的 uniform：绑定 → 共享 → 内置，没有写 0，不足补 0；与该程序上次上传的值相同则跳过 */
  private uploadUniforms(p: GfxProgram, b: GfxBinding, shared: GfxBinding | null): void {
    const gl = this.gl
    for (const u of p.uniforms) {
      const src = b.uniforms.get(u.name) ?? shared?.uniforms.get(u.name) ?? this.builtins.get(u.name)
      const need = u.comps * u.size
      let d: Float32Array
      if (src && src.length >= need) d = src.length === need ? src : src.subarray(0, need)
      else {
        d = u.pad ??= new Float32Array(need)
        d.fill(0)
        if (src) d.set(src)
      }
      if (u.last) {
        if (sameValues(u.last, d)) continue
        u.last.set(d)
      } else u.last = new Float32Array(d)
      this.lastUboBytes += need * 4
      switch (u.kind) {
        case 'f':
          if (u.comps === 1) gl.uniform1fv(u.loc, d)
          else if (u.comps === 2) gl.uniform2fv(u.loc, d)
          else if (u.comps === 3) gl.uniform3fv(u.loc, d)
          else gl.uniform4fv(u.loc, d)
          break
        case 'i': {
          const iv = (u.ints ??= new Int32Array(need)) as Int32Array
          for (let k = 0; k < need; k++) iv[k] = Math.trunc(d[k])
          if (u.comps === 1) gl.uniform1iv(u.loc, iv)
          else if (u.comps === 2) gl.uniform2iv(u.loc, iv)
          else if (u.comps === 3) gl.uniform3iv(u.loc, iv)
          else gl.uniform4iv(u.loc, iv)
          break
        }
        case 'u': {
          const uv = (u.ints ??= new Uint32Array(need)) as Uint32Array
          for (let k = 0; k < need; k++) uv[k] = Math.max(0, Math.trunc(d[k]))
          if (u.comps === 1) gl.uniform1uiv(u.loc, uv)
          else if (u.comps === 2) gl.uniform2uiv(u.loc, uv)
          else if (u.comps === 3) gl.uniform3uiv(u.loc, uv)
          else gl.uniform4uiv(u.loc, uv)
          break
        }
        case 'm2': gl.uniformMatrix2fv(u.loc, false, d); break
        case 'm3': gl.uniformMatrix3fv(u.loc, false, d); break
        case 'm4': gl.uniformMatrix4fv(u.loc, false, d); break
        case 'm2x3': gl.uniformMatrix2x3fv(u.loc, false, d); break
        case 'm2x4': gl.uniformMatrix2x4fv(u.loc, false, d); break
        case 'm3x2': gl.uniformMatrix3x2fv(u.loc, false, d); break
        case 'm3x4': gl.uniformMatrix3x4fv(u.loc, false, d); break
        case 'm4x2': gl.uniformMatrix4x2fv(u.loc, false, d); break
        case 'm4x3': gl.uniformMatrix4x3fv(u.loc, false, d); break
      }
    }
  }

  /** 绑定采样器：特殊贴图（环境、阴影、平面反射、场景深度）→ inputs → 绑定 → 共享；找不到绑 null */
  private bindSamplers(scene: WebScene, p: GfxProgram, b: GfxBinding, pass: GfxPass | null, queue: number, shared: GfxBinding | null, inputs: Map<string, WebGLTexture> | null): void {
    const gl = this.gl
    const ctx = this.ctx
    for (const s of p.samplers) {
      let tex: WebGLTexture | null = null
      if (s.name === 'pot_EnvMap') tex = pass?.envCube ?? null
      else if (s.name === 'pot_ShadowMap') tex = pass?.shadow && pass.shadowTex ? pass.shadowTex : ctx.white
      else if (s.name === 'pot_PlanarMap') tex = pass && !pass.reflecting && pass.planarTex ? pass.planarTex : ctx.black
      else if (s.name === 'pot_SceneDepth') tex = queue === 1 && pass?.sceneDepth ? pass.sceneDepth : ctx.white
      else {
        const hit = inputs?.get(s.name)
        if (hit) tex = hit
        else {
          const id = b.textures.get(s.name) ?? shared?.textures.get(s.name)
          if (id) tex = ctx.texture(scene, id)
        }
      }
      if (this.cacheUnits) {
        if (tex && this.unitTex[s.unit] === tex) continue
        this.unitTex[s.unit] = tex
      }
      gl.activeTexture(gl.TEXTURE0 + s.unit)
      gl.bindTexture(s.target, tex)
    }
  }

  /** ApplyState（backend_gles3.cpp）；与上次相同的 flags 跳过 */
  private applyState(flags: number): void {
    if (flags === this.applied) return
    this.applied = flags
    const gl = this.gl
    const f = parseFlags(flags)
    if (f.cull === 2) gl.disable(gl.CULL_FACE)
    else {
      gl.enable(gl.CULL_FACE)
      gl.cullFace(f.cull === 0 ? gl.BACK : gl.FRONT)
    }
    gl.frontFace(f.frontCCW ? gl.CCW : gl.CW)
    if (f.noDepthTest) gl.disable(gl.DEPTH_TEST)
    else {
      gl.enable(gl.DEPTH_TEST)
      gl.depthFunc(f.reversedZ ? gl.GEQUAL : gl.LEQUAL)
    }
    gl.depthMask(f.depthWrite)
    if (f.offsetFactor || f.offsetUnits) {
      gl.enable(gl.POLYGON_OFFSET_FILL)
      const sign = f.reversedZ ? -1 : 1
      gl.polygonOffset(sign * f.offsetFactor, sign * f.offsetUnits)
    } else gl.disable(gl.POLYGON_OFFSET_FILL)
    if (f.blend === 0) gl.disable(gl.BLEND)
    else {
      gl.enable(gl.BLEND)
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD)
      const src = f.blend === 3 ? gl.ONE : gl.SRC_ALPHA
      const dst = f.blend === 2 ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA
      gl.blendFuncSeparate(src, dst, gl.ONE, dst)
    }
  }

  /** 画一个网格（对象绘制、烘焙与后处理共用）；返回是否画了 */
  drawMesh(scene: WebScene, b: GfxBinding, p: GfxProgram, m: GfxMesh, flags: number, pass: GfxPass | null, queue: number, shared: GfxBinding | null = null, inputs: Map<string, WebGLTexture> | null = null): void {
    const gl = this.gl
    gl.useProgram(p.program)
    this.uploadUniforms(p, b, shared)
    this.bindSamplers(scene, p, b, pass, queue, shared, inputs)
    const v = this.vao(b, p, m)
    gl.bindVertexArray(v.vao)
    for (const loc of v.constants) {
      const d = loc < 5 ? DEFAULT_ATTRIBS[loc] : DEFAULT_ATTRIBS[2]
      gl.vertexAttrib4f(loc, d[0], d[1], d[2], d[3])
    }
    this.applyState(flags)
    this.lastDraws++
    if (b.inst && b.inst.count > 0) gl.drawElementsInstanced(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0, b.inst.count)
    else gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0)
  }

  /** 过滤出本 pass 要画的绑定（depth 给出时只取 sceneDepth 标志相符的）；已销毁对象的绑定顺带释放。返回复用的列表（下次调用前有效） */
  private collect(scene: WebScene, queue: number, pass: GfxPass, depth?: boolean): DrawEntry[] {
    const list = this.listBuf
    const pool = this.entryPool
    const dead = this.dead
    let n = 0
    for (const [id, b] of this.binds) {
      if (id < 0 || b.queue !== queue) continue
      if (depth !== undefined && ((b.flags & F_SCENE_DEPTH) !== 0) !== depth) continue
      const o: WebObject | undefined = scene.get(id)
      if (!o) {
        dead.push(id)
        continue
      }
      const p = this.programs.get(b.program)
      if (!p || !scene.activeInHierarchy(o)) continue
      if (pass.exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) continue
      if (!o.visible || o.shape === 'empty' || o.shape === 'camera' || o.shape.startsWith('skin:')) continue
      const m = this.mesh(scene, o.shape)
      if (!m) continue
      const model = scene.worldMatrix(o)
      const e = pool[n] ??= { b, p, m, model, min: [0, 0, 0], max: [0, 0, 0], d: 0 }
      worldBounds(model, m.min, m.max, e.min, e.max)
      if (!(b.flags & F_NO_FRUSTUM_CULL) && !b.inst && !boundsVisible(pass.viewProj, e.min, e.max)) continue
      const dx = model[12] - pass.camPos[0], dy = model[13] - pass.camPos[1], dz = model[14] - pass.camPos[2]
      e.b = b
      e.p = p
      e.m = m
      e.model = model
      e.d = dx * dx + dy * dy + dz * dz
      list[n++] = e
    }
    list.length = n
    if (dead.length) {
      for (const id of dead) {
        const b = this.binds.get(id)
        if (b) this.release(id, b)
      }
      dead.length = 0
    }
    return list
  }

  /**
   * 画一个队列（0 不透明、1 透明）：过滤、视锥剔除、透明由远到近排序，逐对象设内置量与附加光。
   * depth 给出时只画 sceneDepth 标志相符的（不透明队列按深度拷贝前后分两次画）。
   * 调用前帧缓冲与视口已设好；画完调用 restore() 恢复 gl.ts 依赖的状态。返回画了几个。
   */
  draw(scene: WebScene, queue: number, pass: GfxPass, depth?: boolean): number {
    if (!this.binds.size) return 0
    const list = this.collect(scene, queue, pass, depth)
    if (!list.length) return 0
    if (queue === 1) list.sort((a, b) => b.d - a.d)
    this.frameBuiltins(scene, pass)
    const lights = frameLights(scene, this.lightBuf)
    this.applied = NaN
    this.cacheUnits = true
    this.unitTex.length = 0
    for (const e of list) {
      this.objectBuiltins(e.model)
      this.objectLights(lights, e.min, e.max)
      this.drawMesh(scene, e.b, e.p, e.m, e.b.flags & USER_MASK, pass, queue)
    }
    this.cacheUnits = false
    this.unitTex.length = 0
    const n = list.length
    this.restore()
    return n
  }

  /** 恢复 gl.ts 依赖的全局状态：顶点属性常量（12 为整数）、多边形偏移、深度测试、混合函数、单元 0 */
  restore(): void {
    const gl = this.gl
    this.applied = NaN
    gl.bindVertexArray(null)
    for (let loc = 5; loc < 16; loc++) if (loc !== 12 && loc !== 13) gl.vertexAttrib4f(loc, 0, 0, 0, 0)
    gl.vertexAttrib4f(0, 0, 0, 0, 1)
    gl.vertexAttrib4f(1, 0, 1, 0, 0)
    gl.vertexAttrib2f(2, 0, 0)
    gl.vertexAttrib4f(3, 1, 1, 1, 1)
    gl.vertexAttrib4f(4, 1, 0, 0, 1)
    gl.vertexAttribI4ui(12, 0, 0, 0, 0)
    gl.vertexAttrib4f(13, 1, 0, 0, 0)
    gl.disable(gl.POLYGON_OFFSET_FILL)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.frontFace(gl.CW)
    gl.activeTexture(gl.TEXTURE0)
  }

  /** 单帧着色器与绑定诊断快照（WebGfxBackend.inspect） */
  inspect(_filterJson?: string): string {
    return JSON.stringify({
      backend: this.backendName,
      programs: this.programs.size,
      binds: this.binds.size,
      baked: this.baked.size,
      postPasses: this.chain ? this.chain.cfg.passes.length : 0,
      draws: this.lastDraws,
      uboUploadBytes: this.lastUboBytes,
    })
  }

  /** 场景清空（scene.clear）时：释放所有绑定 */
  clear(): void {
    for (const [id, b] of [...this.binds]) this.release(id, b)
  }

  dispose(): void {
    this.releasePost()
    this.clear()
    const gl = this.gl
    if (this.depthProg) gl.deleteProgram(this.depthProg.p)
    this.depthProg = null
    for (const p of this.programs.values()) gl.deleteProgram(p.program)
    this.programs.clear()
    for (const m of this.meshes.values()) if (m) this.freeMesh(m)
    this.meshes.clear()
    if (this.quadMesh) this.freeMesh(this.quadMesh)
    this.quadMesh = null
    for (const tex of this.baked.values()) gl.deleteTexture(tex)
    this.baked.clear()
  }
}
