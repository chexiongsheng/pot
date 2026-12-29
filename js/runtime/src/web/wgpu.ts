/**
 * 纯 TS WebGPU 场景渲染后端（009 第 4、5 节）：
 * - 裁剪空间 [0, 1]，主相机与平面反射采用 Reversed-Z（depth32float，near -> 1，far -> 0，greater-equal）
 * - 三层 BindGroup：@group(0) 帧常量与全局贴图、@group(1) 材质贴图组、@group(2) potObjects + potBones 只读 StorageBuffer
 * - 整帧对象矩阵与材质标量单次合并上传（pass.drawIndexed 的 firstInstance 直接索引 potObjects[instance_index]）
 * - 支持程序天空盒、实时反射探针 Cubemap、级联阴影（双面防漏光 + 5x5/2x2 PCF）、平面反射、MSAA HDR 离屏、桌面半分辨率 GTAO 与设备丢失自愈
 */
import { CanvasLike, WebGfxBackend, WebRenderBackend } from './backend'
import { primitiveMesh } from './geometry'
import { GfxGlobals, worldBounds } from './gfx'
import {
  hdrColorToLinear, invert, M4, mirrorCamera, multiply, multiplyAt, perspective,
  rotateVector, rotateVectorInto, srgbToLinear, viewFromCamera, viewPlaneY,
} from './math'
import type { MeshSkinData } from './mesh'
import { scaledSize } from './post'
import { SkyConfig, SkyInputs, skySH } from './render'
import { WebObject, WebScene } from './scene'
import { computeShadows, shadowFade, ShadowSetup } from './shadow'
import type { WebTexture } from './texture'
import type { PrecompiledWgslEntry } from './worker-protocol'
import { registerWebGpuBackend } from './worker-runtime'
import { BLIT_WGSL, DEPTH_TO_FLOAT_WGSL, GTAO_APPLY_WGSL, GTAO_COMPUTE_WGSL, LIT_WGSL, MAX_WGPU_LIGHTS, SHADOW_WGSL, SKY_WGSL } from './wgpu-shaders'

/** W3C WebGPU 标准数值位掩码常量（免除 Node 单测环境对全局 GPU* 常量的依赖） */
export const W_BUF = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const

export const W_TEX = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
} as const

export const W_STAGE = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
} as const

export const OBJECT_INSTANCE_FLOATS = 48
export const OBJECT_INSTANCE_BYTES = OBJECT_INSTANCE_FLOATS * 4 // 192 B
export const FRAME_UNIFORM_FLOATS = 384
export const FRAME_UNIFORM_BYTES = FRAME_UNIFORM_FLOATS * 4 // 1536 B

const FORWARD_Z: [number, number, number] = [0, 0, 1]
const RIGHT_X: [number, number, number] = [1, 0, 0]
const UP_Y: [number, number, number] = [0, 1, 0]
const TILING_DEFAULT = [1, 1, 0, 0]
const IDENTITY_M4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])

/** WebGPU 立方体贴图 6 个面（左上原点 UV：ndc.y=+1 对应纹理顶部 v=0） */
export const CUBE_FACES_WGPU: [number[], number[], number[]][] = [
  [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
  [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
  [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
]

// ---------------- 纯数学与缓冲打包函数（Node 单测可直接调用） ----------------

/** WebGPU Reversed-Z 透视投影矩阵（竖直 fov 度，右手视空间 z<0，裁剪空间 z ∈ [0, 1]：near -> 1, far -> 0） */
export function perspectiveReversedZ(fovDeg: number, aspect: number, near: number, far: number, out: M4 = new Float32Array(16)): M4 {
  const f = 1 / Math.tan((fovDeg * Math.PI) / 360)
  const denom = far - near
  out.fill(0)
  out[0] = f / aspect
  out[5] = f
  out[10] = near / denom
  out[11] = -1
  out[14] = (far * near) / denom
  return out
}

/** WebGPU Reversed-Z 斜裁剪近平面投影：将近平面 (z_ndc = 1) 替换为视空间平面 plane（正侧可见，远平面保持 z_ndc = 0） */
export function obliqueProjectionReversedZ(proj: ArrayLike<number>, plane: ArrayLike<number>, out: M4 = new Float32Array(16)): M4 {
  const m = Float32Array.from(proj as ArrayLike<number>)
  const qx = (Math.sign(plane[0]) + m[8]) / m[0]
  const qy = (Math.sign(plane[1]) + m[9]) / m[5]
  const qw = m[14] !== 0 ? m[10] / m[14] : 0
  const dot = plane[0] * qx + plane[1] * qy - plane[2] + plane[3] * qw
  const k = Math.abs(dot) > 1e-12 ? 1 / dot : 0
  // row2 = row3 - k * plane, 其中透视投影 row3 = (0, 0, -1, 0)
  m[2] = -plane[0] * k
  m[6] = -plane[1] * k
  m[10] = -1 - plane[2] * k
  m[14] = -plane[3] * k
  out.set(m)
  return out
}

/** 翻转投影矩阵第 1 行（使 ndc.xy * 0.5 + 0.5 映射到左上角 (0, 0) 的 WebGPU 纹理 UV） */
export function flipProjectionY(proj: ArrayLike<number>, out: M4 = new Float32Array(16)): M4 {
  if (out !== proj) out.set(proj as ArrayLike<number>)
  out[1] = -proj[1]
  out[5] = -proj[5]
  out[9] = -proj[9]
  out[13] = -proj[13]
  return out
}

/** WebGPU [0, w] 裁剪空间的视锥包围盒剔除（mask 位 16 为 z < 0，位 32 为 z > w；阴影 pancaking 传 0x2f 忽略 z < 0） */
export function boundsVisibleZeroToOne(vp: ArrayLike<number>, min: ArrayLike<number>, max: ArrayLike<number>, mask = 0x3f): boolean {
  let out = mask
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? max[0] : min[0]
    const y = i & 2 ? max[1] : min[1]
    const z = i & 4 ? max[2] : min[2]
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12]
    const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13]
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14]
    const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15]
    let o = 0
    if (cx < -cw) o |= 1
    if (cx > cw) o |= 2
    if (cy < -cw) o |= 4
    if (cy > cw) o |= 8
    if (cz < 0) o |= 16
    if (cz > cw) o |= 32
    out &= o
    if (!out) return true
  }
  return out === 0
}

/**
 * 将 computeShadows 生成的 OpenGL [-1, +1] 级联矩阵转换为 WebGPU [0, 1] 裁剪矩阵与左上原点图集采样矩阵：
 * - outViewProj：供阴影 Pass 渲染（z ∈ [0, 1]）
 * - outMatrices：供着色器采样（xy 为左上原点的图集 UV，z ∈ [0, 1]）
 */
export function convertShadowSetupToWebGpu(
  setup: ShadowSetup,
  outViewProj: Float32Array = new Float32Array(64),
  outMatrices: Float32Array = new Float32Array(64),
): { viewProj: Float32Array; matrices: Float32Array } {
  for (let i = 0; i < setup.count; i++) {
    const base = i * 16
    const src = setup.viewProj
    for (let col = 0; col < 4; col++) {
      const c = base + col * 4
      const x = src[c]
      const y = src[c + 1]
      const z = src[c + 2]
      const w = src[c + 3]
      const zw = z * 0.5 + w * 0.5
      outViewProj[c] = x
      outViewProj[c + 1] = y
      outViewProj[c + 2] = zw
      outViewProj[c + 3] = w

      const vx = setup.viewports[i * 4]
      const vy = setup.viewports[i * 4 + 1]
      const ax = setup.tile / setup.atlasWidth
      const ay = setup.tile / setup.atlasHeight
      const ox = vx / setup.atlasWidth
      const oy = vy / setup.atlasHeight
      outMatrices[c] = (x * 0.5 + w * 0.5) * ax + w * ox
      // WebGPU 视口内 NDC +Y 对应纹理块顶部 vy，故取 -y * 0.5 + w * 0.5
      outMatrices[c + 1] = (-y * 0.5 + w * 0.5) * ay + w * oy
      outMatrices[c + 2] = zw
      outMatrices[c + 3] = w
    }
  }
  return { viewProj: outViewProj, matrices: outMatrices }
}

export interface ModeInfo {
  lit: boolean
  blend: 'none' | 'alpha' | 'add'
  cull: 'none' | 'front' | 'back'
  cutoff: number
  fog: number
}

const MODES: Record<string, ModeInfo> = {
  'lit-fade': { lit: true, blend: 'alpha', cull: 'back', cutoff: 0, fog: 1 },
  'lit-cutout': { lit: true, blend: 'none', cull: 'back', cutoff: 0.5, fog: 1 },
  'lit-twosided': { lit: true, blend: 'none', cull: 'none', cutoff: 0, fog: 1 },
  unlit: { lit: false, blend: 'none', cull: 'back', cutoff: 0, fog: 1 },
  'unlit-fade': { lit: false, blend: 'alpha', cull: 'back', cutoff: 0, fog: 1 },
  additive: { lit: false, blend: 'add', cull: 'back', cutoff: 0, fog: 2 },
}
const MODE_DEFAULT: ModeInfo = { lit: true, blend: 'none', cull: 'back', cutoff: 0, fog: 1 }

export function wgpuModeInfo(mode: string): ModeInfo {
  return (Object.prototype.hasOwnProperty.call(MODES, mode) ? MODES[mode] : undefined) ?? MODE_DEFAULT
}

function lin3(c: ArrayLike<number>, k = 1, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  out[0] = srgbToLinear(c[0]) * k
  out[1] = srgbToLinear(c[1]) * k
  out[2] = srgbToLinear(c[2]) * k
  return out
}

function normalMatrixCols(m: ArrayLike<number>, c0: Float32Array | number[], c1: Float32Array | number[], c2: Float32Array | number[]): number {
  const a00 = m[0], a01 = m[1], a02 = m[2]
  const a10 = m[4], a11 = m[5], a12 = m[6]
  const a20 = m[8], a21 = m[9], a22 = m[10]
  const b01 = a22 * a11 - a12 * a21
  const b11 = -a22 * a10 + a12 * a20
  const b21 = a21 * a10 - a11 * a20
  const det = a00 * b01 + a01 * b11 + a02 * b21
  const id = Math.abs(det) < 1e-20 ? 0 : 1 / det
  c0[0] = b01 * id
  c0[1] = b11 * id
  c0[2] = b21 * id
  c1[0] = (-a22 * a01 + a02 * a21) * id
  c1[1] = (a22 * a00 - a02 * a20) * id
  c1[2] = (-a21 * a00 + a01 * a20) * id
  c2[0] = (a12 * a01 - a02 * a11) * id
  c2[1] = (-a12 * a00 + a02 * a10) * id
  c2[2] = (a11 * a00 - a01 * a10) * id
  return det
}

const _u32View = new Uint32Array(2)
const _f32View = new Float32Array(_u32View.buffer)
function u32AsF32(v: number): number {
  _u32View[0] = v >>> 0
  return _f32View[0]
}

const _nc0 = [1, 0, 0]
const _nc1 = [0, 1, 0]
const _nc2 = [0, 0, 1]
const _tmpLin: [number, number, number] = [0, 0, 0]

/**
 * 将单个场景对象的变换矩阵与材质标量打包进 potObjects StorageBuffer 槽位（48 个 float = 192 字节）
 */
export function packObjectInstance(
  scene: WebScene,
  o: WebObject,
  out: Float32Array,
  floatOffset: number,
  skinned: boolean,
  boneBase: number,
): { det: number; cutoff: number; mode: ModeInfo } {
  const mi = wgpuModeInfo(o.mat.mode)
  let det = 1
  if (skinned) {
    out.set(IDENTITY_M4, floatOffset)
    out[floatOffset + 16] = 1; out[floatOffset + 17] = 0; out[floatOffset + 18] = 0; out[floatOffset + 19] = 1
    out[floatOffset + 20] = 0; out[floatOffset + 21] = 1; out[floatOffset + 22] = 0; out[floatOffset + 23] = 1
    out[floatOffset + 24] = 0; out[floatOffset + 25] = 0; out[floatOffset + 26] = 1; out[floatOffset + 27] = 1
  } else {
    const m = scene.worldMatrix(o)
    out.set(m, floatOffset)
    det = normalMatrixCols(m, _nc0, _nc1, _nc2)
    const sx = Math.hypot(m[0], m[1], m[2])
    const sy = Math.hypot(m[4], m[5], m[6])
    const sz = Math.hypot(m[8], m[9], m[10])
    out[floatOffset + 16] = _nc0[0]; out[floatOffset + 17] = _nc0[1]; out[floatOffset + 18] = _nc0[2]; out[floatOffset + 19] = sx
    out[floatOffset + 20] = _nc1[0]; out[floatOffset + 21] = _nc1[1]; out[floatOffset + 22] = _nc1[2]; out[floatOffset + 23] = sy
    out[floatOffset + 24] = _nc2[0]; out[floatOffset + 25] = _nc2[1]; out[floatOffset + 26] = _nc2[2]; out[floatOffset + 27] = sz
  }

  const floats: Record<string, number> = o.ext.floats ?? {}
  const cutoff = floats._Cutoff ?? mi.cutoff
  const col = lin3(o.color, 1, _tmpLin)
  out[floatOffset + 28] = col[0]
  out[floatOffset + 29] = col[1]
  out[floatOffset + 30] = col[2]
  out[floatOffset + 31] = mi.blend === 'none' && cutoff <= 0 ? 1 : o.color[3]

  const em = hdrColorToLinear(o.mat.emission[0], o.mat.emission[1], o.mat.emission[2])
  out[floatOffset + 32] = em[0]
  out[floatOffset + 33] = em[1]
  out[floatOffset + 34] = em[2]
  out[floatOffset + 35] = o.mat.metallic

  const tiling: number[] = o.ext.vectors?._Tiling ?? TILING_DEFAULT
  out[floatOffset + 36] = tiling[0]
  out[floatOffset + 37] = tiling[1]
  out[floatOffset + 38] = tiling[2]
  out[floatOffset + 39] = tiling[3]

  out[floatOffset + 40] = o.mat.smoothness
  out[floatOffset + 41] = cutoff
  out[floatOffset + 42] = floats._BumpScale ?? 1
  out[floatOffset + 43] = floats._Occlusion ?? 1

  const fogMode = Math.max(0, Math.min(2, mi.lit ? mi.fog : Math.round(floats._FogMode ?? mi.fog)))
  const uvModeRaw = floats._UVMode ?? 0
  const uvMode = uvModeRaw < 0.5 ? 0 : uvModeRaw < 1.5 ? 1 : 2
  let flags = 0
  if (mi.lit) flags |= 1
  flags |= (fogMode & 3) << 1
  flags |= (uvMode & 3) << 3
  if ((floats._VColor ?? 0) > 0.5) flags |= 32
  if ((floats._HasBump ?? 0) > 0.5) flags |= 64
  if ((floats._HasMask ?? 0) > 0.5) flags |= 128
  if ((floats._Rest ?? 0) > 0.5) flags |= 256
  if (det < 0) flags |= 512
  if (skinned) flags |= 1024

  out[floatOffset + 44] = floats._Wet ?? 1
  out[floatOffset + 45] = floats._Planar ?? 0
  out[floatOffset + 46] = u32AsF32(flags)
  out[floatOffset + 47] = u32AsF32(boneBase)
  return { det, cutoff, mode: mi }
}

/** 将网格顶点属性交错打包为每顶点 16 个 float（64 字节：pos3 + norm3 + uv2 + col4 + tan4） */
export function interleaveMeshVertices(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array | null,
  colors: Float32Array | null,
  tangents: Float32Array | null,
): Float32Array {
  const vcount = Math.floor(positions.length / 3)
  const out = new Float32Array(vcount * 16)
  for (let i = 0; i < vcount; i++) {
    const o = i * 16
    const p = i * 3
    out[o] = positions[p]
    out[o + 1] = positions[p + 1]
    out[o + 2] = positions[p + 2]
    out[o + 3] = normals[p] ?? 0
    out[o + 4] = normals[p + 1] ?? 1
    out[o + 5] = normals[p + 2] ?? 0
    if (uvs) {
      out[o + 6] = uvs[i * 2]
      out[o + 7] = uvs[i * 2 + 1]
    }
    if (colors) {
      const c = i * 4
      out[o + 8] = colors[c]
      out[o + 9] = colors[c + 1]
      out[o + 10] = colors[c + 2]
      out[o + 11] = colors[c + 3]
    } else {
      out[o + 8] = 1; out[o + 9] = 1; out[o + 10] = 1; out[o + 11] = 1
    }
    if (tangents) {
      const t = i * 4
      out[o + 12] = tangents[t]
      out[o + 13] = tangents[t + 1]
      out[o + 14] = tangents[t + 2]
      out[o + 15] = tangents[t + 3]
    } else {
      out[o + 12] = 1; out[o + 13] = 0; out[o + 14] = 0; out[o + 15] = 1
    }
  }
  return out
}

// ---------------- WebGPU GFX 驱动扩展接口 ----------------

export interface WgpuPassInfo {
  view: M4
  proj: M4
  viewProj: M4
  /** 左上原点 UV 对应的非翻转 Z [-1,+1] 视投影（供 <pot/post> 与 <pot/depth> 重建世界坐标） */
  screenVP: M4
  camPos: [number, number, number]
  screenW: number
  screenH: number
  resW: number
  resH: number
  fov: number
  aspect: number
  near: number
  far: number
  exclude: number
  reflecting: boolean
  planarView: any | null
  planarVP: M4 | null
  planarHeight: number
  shadow: ShadowSetup | null
  shadowMatrices: Float32Array | null
  shadowView: any | null
  envCubeView: any | null
  sh: Float32Array | null
  globals: GfxGlobals
  sceneDepthView: any | null
  colorFormat: string
  depthFormat: string
  sampleCount: number
}

export interface WgpuPostSurface {
  tex: any
  view: any
  w: number
  h: number
  format: string
}

export interface WgpuGfxDriver extends WebGfxBackend {
  beginFrame(time: number, encoder: any): void
  framePass(pass: WgpuPassInfo): void
  bound(id: number): boolean
  casts(id: number): boolean
  noCull(id: number): boolean
  wantsDepth(): boolean
  postStage(): number
  draw(passEncoder: any, scene: WebScene, queue: number, pass: WgpuPassInfo, depth?: boolean): number
  drawDepth(passEncoder: any, scene: WebScene, pass: WgpuPassInfo): number
  runPost(encoder: any, screen: WgpuPostSurface, copy: (srcView: any, dstView: any, dstFormat: string) => void, depthView: any | null): void
  onDeviceReplaced?(device: any): void
  lastDraws: number
  lastBundleHits?: number
  lastUboBytes: number
  dispose(): void
}

export type WgpuGfxFactory = (
  device: any,
  helpers: {
    getTexture(scene: WebScene, id: number): { tex: any; view: any; sampler: any } | null
    generateMipmaps(encoder: any, tex: any, format: string, width: number, height: number, mipLevelCount: number, layers?: number): void
    white: { view: any; sampler: any }
    black: { view: any; sampler: any }
    whiteCube: { view: any; sampler: any }
    dummyDepth: { view: any }
    shaders?: Record<string, PrecompiledWgslEntry>
  },
) => WgpuGfxDriver

let registeredWgpuGfxFactory: WgpuGfxFactory | null = null

export function registerWgpuGfxFactory(factory: WgpuGfxFactory | null): void {
  registeredWgpuGfxFactory = factory
}

/** M9.3 占位空驱动（M9.4 加载 wgpu-gfx.ts 后自动替换为完整实现） */
class NullWgpuGfx implements WgpuGfxDriver {
  readonly backendName = 'webgpu' as const
  private readonly binds = new Set<number>()
  lastDraws = 0
  lastUboBytes = 0
  attach(): void {}
  program(): string { return 'WebGPU 着色器后端尚未加载预编译模块' }
  destroyProgram(): void {}
  bind(id: number, program: string): void {
    if (program) this.binds.add(id)
    else this.binds.delete(id)
  }
  uniform(): void {}
  uniformArray(): void {}
  texture(): void {}
  instances(): string { return '' }
  bakeBegin(): number { return -1 }
  bake(): string { return '!WebGPU 着色器后端尚未加载预编译模块' }
  post(): string { return '' }
  postEnable(): string { return '' }
  inspect(): string { return JSON.stringify({ backend: 'webgpu', binds: this.binds.size }) }
  beginFrame(): void { this.lastDraws = 0; this.lastUboBytes = 0 }
  framePass(): void {}
  bound(id: number): boolean { return this.binds.has(id) }
  casts(): boolean { return false }
  noCull(): boolean { return false }
  wantsDepth(): boolean { return false }
  postStage(): number { return -1 }
  draw(): number { return 0 }
  drawDepth(): number { return 0 }
  runPost(): void {}
  dispose(): void { this.binds.clear() }
}

// ---------------- GPU 资源结构 ----------------

interface WgpuMesh {
  vbo: any
  skinVbo: any | null
  ibo: any
  count: number
  version: number
  min: [number, number, number]
  max: [number, number, number]
}

interface WgpuTexEntry {
  src: WebTexture
  tex: any
  view: any
  sampler: any
}

function mipCountOf(w: number, h: number): number {
  return Math.floor(Math.log2(Math.max(1, w, h))) + 1
}

function axisInto(m: ArrayLike<number>, i: number, k: number, out: number[]): number[] {
  const x = m[i], y = m[i + 1], z = m[i + 2]
  const l = Math.sqrt(x * x + y * y + z * z) || 1
  out[0] = (x / l) * k
  out[1] = (y / l) * k
  out[2] = (z / l) * k
  return out
}

// ---------------- WebGpuRenderer 核心实现 ----------------

export class WebGpuRenderer implements WebRenderBackend {
  readonly kind = 'webgpu' as const
  device: any
  readonly canvas: CanvasLike
  readonly canvasFormat: string
  readonly gfx: WgpuGfxDriver

  private ctx: any
  private shaders?: Record<string, PrecompiledWgslEntry>
  private disposed = false
  private recovering = false

  // 着色器模块与布局
  private litModule: any
  private shadowModule: any
  private skyModule: any
  private blitModule: any
  private depthBlitModule: any
  private gtaoComputeModule: any
  private gtaoApplyModule: any

  private frameBgl: any
  private matBgl: any
  private objBgl: any
  private shadowPassBgl: any
  private shadowMatBgl: any
  private skyBgl: any
  private blitBgl: any
  private depthBlitBgl: any
  private gtaoComputeBgl: any
  private gtaoApplyBgl: any

  private litLayout: any
  private shadowLayout: any
  private pipelines = new Map<string, any>()
  private mipPipelines = new Map<string, any>()

  // 常驻缓冲與缺省贴图
  private frameUboMain: any
  private frameUboPlanar: any
  private skyUbo: any
  private skyCubeUbos: any[] = []
  private shadowCascadeUbos: any[] = []
  private aoUbo: any

  private objectBuf: any
  private objectCap = 256
  private objectCpu = new Float32Array(256 * OBJECT_INSTANCE_FLOATS)

  private boneBuf: any
  private boneCap = 64
  private boneCpu = new Float32Array(64 * 16)

  private linearClampSampler: any
  private nearestClampSampler: any
  private shadowCmpSampler: any
  private samplerCache = new Map<string, any>()

  private whiteTex!: { tex: any; view: any; sampler: any }
  private blackTex!: { tex: any; view: any; sampler: any }
  private flatBumpTex!: { tex: any; view: any; sampler: any }
  private dummyDepth!: { tex: any; view: any }
  private dummyCube!: { tex: any; view: any }

  private prims = new Map<string, WgpuMesh | null>()
  private custom = new Map<string, WgpuMesh>()
  private texs = new Map<number, WgpuTexEntry>()
  private matBindGroups = new Map<string, any>()
  private shadowMatBindGroups = new Map<number, any>()
  private objBindGroup: any = null

  // 离屏帧目标（HDR / MSAA / 深度 / 深度快照 / 平面反射 / 阴影 / 环境探针 / GTAO）
  private sceneTarget: {
    w: number; h: number; samples: number; format: string
    colorTex: any; colorView: any
    msTex: any | null; msView: any | null
    depthTex: any; depthView: any
  } | null = null
  private depthCopy: { w: number; h: number; tex: any; view: any; floatTex: any; floatView: any } | null = null
  private planarTarget: { w: number; h: number; mips: number; tex: any; view: any; mip0View: any; depthTex: any; depthView: any } | null = null
  private shadowTarget: { w: number; h: number; tex: any; view: any } | null = null
  private envCube: { size: number; mips: number; tex: any; view: any } | null = null
  private aoTarget: { w: number; h: number; tex: any; view: any } | null = null
  private envSeen = -1

  // 帧级复用数组与矩阵
  private view: M4 = new Float32Array(16)
  private proj: M4 = new Float32Array(16)
  private viewProj: M4 = new Float32Array(16)
  private glProj: M4 = new Float32Array(16)
  private screenVP: M4 = new Float32Array(16)
  private planarVP: M4 = new Float32Array(16)
  private planarSampleVP: M4 = new Float32Array(16)
  private shadowWgpuVP = new Float32Array(64)
  private shadowWgpuMat = new Float32Array(64)
  private frameCpu = new Float32Array(FRAME_UNIFORM_FLOATS)
  private skyCpu = new Float32Array(48)
  private tmpMat: M4 = new Float32Array(16)

  private shadow: ShadowSetup | null = null
  private shadowSoft = false
  private sh: Float32Array | null = null
  private planarFrame = 0
  private planarSeen = -1
  private fadeDist = NaN
  private fadeS = 0
  private fadeB = 0

  private frameGlobals = {
    fogColor: [0, 0, 0] as [number, number, number],
    fogDensity: 0, fogHeight: 0, fogBase: 0, fogSun: 0,
    sunDir: [0, 1, 0] as [number, number, number],
    sunColor: [0, 0, 0] as [number, number, number],
    time: 0,
  }

  private objs: WebObject[] = []
  private objMin: number[][] = []
  private objMax: number[][] = []
  private objCull = new Uint8Array(64)
  private objSlot = new Int32Array(64)
  private objDet = new Float32Array(64)
  private objSkinned = new Uint8Array(64)
  private objIsStatic = new Uint8Array(64)
  private lightList: WebObject[] = []
  private casterIdx: number[] = []
  private padMin = [0, 0, 0]
  private padMax = [0, 0, 0]
  private queueOpaque: number[] = []
  private queueDynamicOpaque: number[] = []
  private queueTrans: number[] = []
  private queueDist: number[] = []
  private queueOrder: number[] = []

  // GPURenderBundle 静态槽池与预录制缓存（009 第 4.3 节）
  private staticSeenSceneVer = -1
  private staticTopologyGen = 0
  private staticSlots = new Map<number, { slot: number; matVer: number; det: number; min: [number, number, number]; max: [number, number, number]; cull: number }>()
  private staticOrderedIds: number[] = []
  private staticOpaqueBundle: { key: string; bundle: any; count: number } | null = null
  private staticPlanarBundle: { key: string; bundle: any; count: number } | null = null
  private frameBgCache = new Map<string, any>()
  private viewIds = new WeakMap<object, number>()
  private nextViewId = 1
  private skyFwd = [0, 0, 0]
  private skyRight = [0, 0, 0]
  private skyUp = [0, 0, 0]
  private shFwd: [number, number, number] = [0, 0, 1]
  private shRight: [number, number, number] = [1, 0, 0]
  private shUp: [number, number, number] = [0, 1, 0]
  private aoOverride: boolean | null = null

  lastViewProj: M4 = new Float32Array(16)
  lastWidth = 1
  lastHeight = 1
  private statDraws = 0
  private statBundleHits = 0
  private statUboBytes = 0

  constructor(device: any, canvas: CanvasLike, canvasFormat?: string, shaders?: Record<string, PrecompiledWgslEntry>, search = '') {
    this.device = device
    this.canvas = canvas
    const g = globalThis as any
    this.canvasFormat = canvasFormat || g.navigator?.gpu?.getPreferredCanvasFormat?.() || 'bgra8unorm'
    this.shaders = shaders
    try {
      const q = new URLSearchParams(search || g.location?.search || '')
      const aoParam = q.get('potWebAo')
      if (aoParam !== null && aoParam !== '') {
        this.aoOverride = !(aoParam === '0' || aoParam.toLowerCase() === 'false')
      }
    } catch {}

    this.ctx = canvas.getContext('webgpu')
    this.initGpuState()

    this.gfx = registeredWgpuGfxFactory
      ? registeredWgpuGfxFactory(this.device, {
          getTexture: (scene, id) => {
            const t = scene.textures.get(id)
            return t ? this.gpuTexture(t) : null
          },
          generateMipmaps: (enc, tex, fmt, w, h, mips, layers) => this.generateMipmaps(enc, tex, fmt, w, h, mips, layers),
          white: this.whiteTex,
          black: this.blackTex,
          whiteCube: { view: this.dummyCube.view, sampler: this.linearClampSampler },
          dummyDepth: this.dummyDepth,
          shaders: this.shaders,
        })
      : new NullWgpuGfx()

    this.watchDeviceLost(device)
  }

  private watchDeviceLost(dev: any): void {
    dev.lost?.then?.((info: any) => {
      if (this.disposed || info?.reason === 'destroyed' || this.recovering) return
      this.recoverDevice()
    })
  }

  private async recoverDevice(): Promise<void> {
    const g = globalThis as any
    if (!g.navigator?.gpu) return
    this.recovering = true
    try {
      const adapter = await g.navigator.gpu.requestAdapter()
      if (!adapter || this.disposed) return
      const newDev = await adapter.requestDevice()
      if (!newDev || this.disposed) return
      this.device = newDev
      this.prims.clear()
      this.custom.clear()
      this.texs.clear()
      this.pipelines.clear()
      this.mipPipelines.clear()
      this.samplerCache.clear()
      this.matBindGroups.clear()
      this.shadowMatBindGroups.clear()
      this.sceneTarget = null
      this.depthCopy = null
      this.planarTarget = null
      this.shadowTarget = null
      this.envCube = null
      this.aoTarget = null
      this.envSeen = -1
      this.initGpuState()
      this.gfx.onDeviceReplaced?.(newDev)
      this.watchDeviceLost(newDev)
    } catch (e) {
      console.warn('[pot] WebGPU 设备恢复失败：', e)
    } finally {
      this.recovering = false
    }
  }

  private initGpuState(): void {
    const dev = this.device
    this.ctx?.configure?.({
      device: dev,
      format: this.canvasFormat,
      alphaMode: 'opaque',
    })

    this.litModule = dev.createShaderModule({ label: 'pot-lit', code: LIT_WGSL })
    this.shadowModule = dev.createShaderModule({ label: 'pot-shadow', code: SHADOW_WGSL })
    this.skyModule = dev.createShaderModule({ label: 'pot-sky', code: SKY_WGSL })
    this.blitModule = dev.createShaderModule({ label: 'pot-blit', code: BLIT_WGSL })
    this.depthBlitModule = dev.createShaderModule({ label: 'pot-depth-blit', code: DEPTH_TO_FLOAT_WGSL })
    this.gtaoComputeModule = dev.createShaderModule({ label: 'pot-gtao-cs', code: GTAO_COMPUTE_WGSL })
    this.gtaoApplyModule = dev.createShaderModule({ label: 'pot-gtao-apply', code: GTAO_APPLY_WGSL })

    this.frameBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: W_STAGE.FRAGMENT, sampler: { type: 'comparison' } },
        { binding: 3, visibility: W_STAGE.FRAGMENT, texture: { viewDimension: 'cube', sampleType: 'float' } },
        { binding: 4, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 5, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    })
    this.matBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 4, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })
    this.objBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: W_STAGE.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    })
    this.litLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.frameBgl, this.matBgl, this.objBgl] })

    this.shadowPassBgl = dev.createBindGroupLayout({
      entries: [{ binding: 0, visibility: W_STAGE.VERTEX, buffer: { type: 'uniform' } }],
    })
    this.shadowMatBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })
    this.shadowLayout = dev.createPipelineLayout({ bindGroupLayouts: [this.shadowPassBgl, this.shadowMatBgl, this.objBgl] })

    this.skyBgl = dev.createBindGroupLayout({
      entries: [{ binding: 0, visibility: W_STAGE.VERTEX | W_STAGE.FRAGMENT, buffer: { type: 'uniform' } }],
    })
    this.blitBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })
    this.depthBlitBgl = dev.createBindGroupLayout({
      entries: [{ binding: 0, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'depth' } }],
    })
    this.gtaoComputeBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: W_STAGE.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: W_STAGE.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
      ],
    })
    this.gtaoApplyBgl = dev.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: W_STAGE.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: W_STAGE.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })

    this.frameUboMain = dev.createBuffer({ size: FRAME_UNIFORM_BYTES, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    this.frameUboPlanar = dev.createBuffer({ size: FRAME_UNIFORM_BYTES, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    this.skyUbo = dev.createBuffer({ size: 256, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })
    this.skyCubeUbos = Array.from({ length: 6 }, () => dev.createBuffer({ size: 256, usage: W_BUF.UNIFORM | W_BUF.COPY_DST }))
    this.shadowCascadeUbos = Array.from({ length: 4 }, () => dev.createBuffer({ size: 256, usage: W_BUF.UNIFORM | W_BUF.COPY_DST }))
    this.aoUbo = dev.createBuffer({ size: 64, usage: W_BUF.UNIFORM | W_BUF.COPY_DST })

    this.objectBuf = dev.createBuffer({ size: this.objectCap * OBJECT_INSTANCE_BYTES, usage: W_BUF.STORAGE | W_BUF.COPY_DST })
    this.boneBuf = dev.createBuffer({ size: this.boneCap * 64, usage: W_BUF.STORAGE | W_BUF.COPY_DST })
    this.rebuildObjBindGroup()

    this.linearClampSampler = dev.createSampler({
      magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge',
    })
    this.nearestClampSampler = dev.createSampler({
      magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    })
    this.shadowCmpSampler = dev.createSampler({
      compare: 'less-equal', magFilter: 'linear', minFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    })

    this.whiteTex = this.makeSolidTexture(255, 255, 255, 255)
    this.blackTex = this.makeSolidTexture(0, 0, 0, 255)
    this.flatBumpTex = this.makeSolidTexture(128, 128, 255, 255)

    const dTex = dev.createTexture({
      size: [1, 1], format: 'depth32float',
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
    })
    const dView = dTex.createView()
    const initEnc = dev.createCommandEncoder()
    initEnc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: { view: dView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    }).end()
    dev.queue.submit([initEnc.finish()])
    this.dummyDepth = { tex: dTex, view: dView }

    const cTex = dev.createTexture({
      size: [1, 1, 6], format: 'rgba8unorm',
      usage: W_TEX.TEXTURE_BINDING | W_TEX.COPY_DST,
    })
    const zeroFace = new Uint8Array([0, 0, 0, 255])
    for (let face = 0; face < 6; face++) {
      dev.queue.writeTexture({ texture: cTex, origin: [0, 0, face] }, zeroFace, { bytesPerRow: 256 }, [1, 1, 1])
    }
    this.dummyCube = { tex: cTex, view: cTex.createView({ dimension: 'cube' }) }
  }

  private rebuildObjBindGroup(): void {
    this.objBindGroup = this.device.createBindGroup({
      layout: this.objBgl,
      entries: [
        { binding: 0, resource: { buffer: this.objectBuf } },
        { binding: 1, resource: { buffer: this.boneBuf } },
      ],
    })
    this.staticOpaqueBundle = null
    this.staticPlanarBundle = null
  }

  private makeSolidTexture(r: number, g: number, b: number, a: number): { tex: any; view: any; sampler: any } {
    const dev = this.device
    const tex = dev.createTexture({
      size: [1, 1], format: 'rgba8unorm',
      usage: W_TEX.TEXTURE_BINDING | W_TEX.COPY_DST,
    })
    dev.queue.writeTexture({ texture: tex }, new Uint8Array([r, g, b, a]), { bytesPerRow: 4 }, [1, 1])
    return { tex, view: tex.createView(), sampler: this.nearestClampSampler }
  }

  private getSampler(wrap: number, filter: number, mipmaps: boolean, aniso: number): any {
    const key = `${wrap}|${filter}|${mipmaps ? 1 : 0}|${aniso}`
    let s = this.samplerCache.get(key)
    if (s) return s
    const addr = wrap === 1 ? 'clamp-to-edge' : 'repeat'
    const mag = filter === 0 ? 'nearest' : 'linear'
    const mip = !mipmaps || filter <= 1 ? 'nearest' : 'linear'
    const maxAnisotropy = mipmaps && filter >= 2 && mag === 'linear' ? Math.max(1, Math.min(16, aniso || 1)) : 1
    s = this.device.createSampler({
      addressModeU: addr, addressModeV: addr,
      magFilter: mag, minFilter: mag, mipmapFilter: mip,
      maxAnisotropy,
    })
    this.samplerCache.set(key, s)
    return s
  }

  private gpuTexture(t: WebTexture): WgpuTexEntry {
    if (t.gpu) {
      const gpuObj = t.gpu as any
      if (gpuObj.view && gpuObj.sampler) return gpuObj as WgpuTexEntry
    }
    const hit = this.texs.get(t.id)
    if (hit && hit.src === t) return hit
    if (hit) hit.tex.destroy?.()

    const dev = this.device
    const format = t.linear ? 'rgba8unorm' : 'rgba8unorm-srgb'
    const mips = t.mipmaps ? mipCountOf(t.width, t.height) : 1
    const usage = W_TEX.TEXTURE_BINDING | W_TEX.COPY_DST | (mips > 1 ? W_TEX.RENDER_ATTACHMENT : 0)
    const tex = dev.createTexture({
      size: [t.width, t.height],
      mipLevelCount: mips,
      format,
      usage,
    })
    dev.queue.writeTexture(
      { texture: tex },
      t.data,
      { bytesPerRow: t.width * 4, rowsPerImage: t.height },
      [t.width, t.height],
    )
    if (mips > 1) {
      // 使用独立临时编码器生成一次性 mipmap，避免在主编码器的 RenderPass 打开期间嵌套 beginRenderPass
      const mipEnc = dev.createCommandEncoder({ label: 'pot-tex-mip' })
      this.generateMipmaps(mipEnc, tex, format, t.width, t.height, mips, 1)
      dev.queue.submit([mipEnc.finish()])
    }
    const entry: WgpuTexEntry = {
      src: t,
      tex,
      view: tex.createView(),
      sampler: this.getSampler(t.wrap, t.filter, mips > 1, t.aniso),
    }
    this.texs.set(t.id, entry)
    return entry
  }

  private sweepTextures(scene: WebScene): void {
    let removed = false
    for (const [id, e] of this.texs) {
      if (scene.textures.get(id) !== e.src) {
        e.tex.destroy?.()
        this.texs.delete(id)
        this.shadowMatBindGroups.delete(id)
        removed = true
      }
    }
    if (removed) this.matBindGroups.clear()
  }

  generateMipmaps(encoder: any, tex: any, format: string, width: number, height: number, mipLevelCount: number, layers = 1): void {
    if (mipLevelCount <= 1) return
    let pipe = this.mipPipelines.get(format)
    if (!pipe) {
      pipe = this.device.createRenderPipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.blitBgl] }),
        vertex: { module: this.blitModule, entryPoint: 'vsBlit' },
        fragment: { module: this.blitModule, entryPoint: 'fsRaw', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      })
      this.mipPipelines.set(format, pipe)
    }
    for (let layer = 0; layer < layers; layer++) {
      for (let mip = 1; mip < mipLevelCount; mip++) {
        const srcView = tex.createView({ dimension: '2d', baseMipLevel: mip - 1, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 })
        const dstView = tex.createView({ dimension: '2d', baseMipLevel: mip, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 })
        const bg = this.device.createBindGroup({
          layout: this.blitBgl,
          entries: [
            { binding: 0, resource: srcView },
            { binding: 1, resource: this.linearClampSampler },
          ],
        })
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, bg)
        pass.draw(3)
        pass.end()
      }
    }
  }

  private mesh(scene: WebScene, shape: string): WgpuMesh | null {
    if (shape.startsWith('mesh:') || shape.startsWith('skin:')) {
      const name = shape.slice(5)
      const data = scene.meshes.get(name)
      let g = this.custom.get(name)
      if (g && (!data || g.version !== data.version)) {
        this.freeMesh(g)
        this.custom.delete(name)
        g = undefined
      }
      if (!data || data.vertexCount === 0 || data.indices.length === 0) return null
      if (!g) {
        g = this.uploadMesh(data.positions, data.normals, data.uvs, data.colors, data.tangents, data.indices, data.skin, data.version)
        this.custom.set(name, g)
      }
      return g
    }
    if (this.prims.has(shape)) return this.prims.get(shape)!
    const data = primitiveMesh(shape)
    const m = data ? this.uploadMesh(data.positions, data.normals, data.uvs, null, null, data.indices, null, 0) : null
    this.prims.set(shape, m)
    return m
  }

  private uploadMesh(
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array | null,
    colors: Float32Array | null,
    tangents: Float32Array | null,
    indices: Uint32Array,
    skin: MeshSkinData | null,
    version: number,
  ): WgpuMesh {
    const dev = this.device
    const interleaved = interleaveMeshVertices(positions, normals, uvs, colors, tangents)
    const vbo = dev.createBuffer({ size: Math.max(64, interleaved.byteLength), usage: W_BUF.VERTEX | W_BUF.COPY_DST })
    dev.queue.writeBuffer(vbo, 0, interleaved)

    let skinVbo: any | null = null
    if (skin) {
      const vc = Math.floor(positions.length / 3)
      const buf = new ArrayBuffer(vc * 32)
      const u32 = new Uint32Array(buf)
      const f32 = new Float32Array(buf)
      for (let i = 0; i < vc; i++) {
        const b = i * 4
        const o = i * 8
        u32[o] = skin.bones[b]
        u32[o + 1] = skin.bones[b + 1]
        u32[o + 2] = skin.bones[b + 2]
        u32[o + 3] = skin.bones[b + 3]
        f32[o + 4] = skin.weights[b]
        f32[o + 5] = skin.weights[b + 1]
        f32[o + 6] = skin.weights[b + 2]
        f32[o + 7] = skin.weights[b + 3]
      }
      skinVbo = dev.createBuffer({ size: Math.max(32, buf.byteLength), usage: W_BUF.VERTEX | W_BUF.COPY_DST })
      dev.queue.writeBuffer(skinVbo, 0, buf)
    }

    const iboSize = (indices.byteLength + 3) & ~3
    const ibo = dev.createBuffer({ size: Math.max(4, iboSize), usage: W_BUF.INDEX | W_BUF.COPY_DST })
    dev.queue.writeBuffer(ibo, 0, indices)

    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = positions[i + k]
        if (v < min[k]) min[k] = v
        if (v > max[k]) max[k] = v
      }
    }
    if (!(min[0] <= max[0])) {
      min.fill(0)
      max.fill(0)
    }
    return { vbo, skinVbo, ibo, count: indices.length, version, min, max }
  }

  private freeMesh(m: WgpuMesh): void {
    m.vbo.destroy?.()
    m.skinVbo?.destroy?.()
    m.ibo.destroy?.()
  }

  private vertexBuffersDesc(skinned: boolean): any[] {
    const base = {
      arrayStride: 64,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
      ],
    }
    if (!skinned) return [base]
    return [
      base,
      {
        arrayStride: 32,
        stepMode: 'vertex',
        attributes: [
          { shaderLocation: 5, offset: 0, format: 'uint32x4' },
          { shaderLocation: 6, offset: 16, format: 'float32x4' },
        ],
      },
    ]
  }

  private getLitPipeline(format: string, samples: number, blend: 'none' | 'alpha' | 'add', cull: 'none' | 'front' | 'back', ccw: boolean, depthWrite: boolean, skinned: boolean): any {
    const key = `lit|${format}|${samples}|${blend}|${cull}|${ccw ? 1 : 0}|${depthWrite ? 1 : 0}|${skinned ? 1 : 0}`
    let p = this.pipelines.get(key)
    if (p) return p
    let blendState: any = undefined
    if (blend === 'alpha') {
      blendState = {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      }
    } else if (blend === 'add') {
      blendState = {
        color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      }
    }
    p = this.device.createRenderPipeline({
      layout: this.litLayout,
      vertex: {
        module: this.litModule,
        entryPoint: skinned ? 'vsMainSkinned' : 'vsMain',
        buffers: this.vertexBuffersDesc(skinned),
      },
      fragment: {
        module: this.litModule,
        entryPoint: 'fsMain',
        targets: [{ format, ...(blendState ? { blend: blendState } : {}) }],
      },
      primitive: {
        topology: 'triangle-list',
        frontFace: ccw ? 'ccw' : 'cw',
        cullMode: cull,
      },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: depthWrite,
        // Reversed-Z：近 1 远 0，使用 greater-equal
        depthCompare: 'greater-equal',
      },
      multisample: { count: samples },
    })
    this.pipelines.set(key, p)
    return p
  }

  private getShadowPipeline(skinned: boolean): any {
    const key = `sh|${skinned ? 1 : 0}`
    let p = this.pipelines.get(key)
    if (p) return p
    p = this.device.createRenderPipeline({
      layout: this.shadowLayout,
      vertex: {
        module: this.shadowModule,
        entryPoint: skinned ? 'vsShadowSkinned' : 'vsShadow',
        buffers: this.vertexBuffersDesc(skinned),
      },
      fragment: {
        module: this.shadowModule,
        entryPoint: 'fsShadow',
        targets: [],
      },
      primitive: {
        topology: 'triangle-list',
        frontFace: 'cw',
        // 009 第 4.1 节：主光阴影 Pass 强制双面写深度，彻底消除单面薄墙漏光
        cullMode: 'none',
      },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'less-equal',
      },
    })
    this.pipelines.set(key, p)
    return p
  }

  private getSkyPipeline(format: string, samples: number, withDepth: boolean): any {
    const key = `sky|${format}|${samples}|${withDepth ? 1 : 0}`
    let p = this.pipelines.get(key)
    if (p) return p
    p = this.device.createRenderPipeline({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.skyBgl] }),
      vertex: { module: this.skyModule, entryPoint: 'vsSky' },
      fragment: { module: this.skyModule, entryPoint: 'fsSky', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
      ...(withDepth
        ? {
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: false,
              depthCompare: 'greater-equal',
            },
          }
        : {}),
      multisample: { count: samples },
    })
    this.pipelines.set(key, p)
    return p
  }

  private getBlitPipeline(format: string, srgb: boolean): any {
    const key = `blit|${format}|${srgb ? 1 : 0}`
    let p = this.pipelines.get(key)
    if (p) return p
    p = this.device.createRenderPipeline({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.blitBgl] }),
      vertex: { module: this.blitModule, entryPoint: 'vsBlit' },
      fragment: { module: this.blitModule, entryPoint: srgb ? 'fsSrgb' : 'fsRaw', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    })
    this.pipelines.set(key, p)
    return p
  }

  private getMaterialBindGroup(scene: WebScene, o: WebObject, encoder: any): any {
    const slots: Record<string, number> | undefined = o.ext.textures
    const mId = slots?.map && scene.textures.get(slots.map) ? slots.map : 0
    const bId = slots?.normal && scene.textures.get(slots.normal) ? slots.normal : 0
    const kId = slots?.mask && scene.textures.get(slots.mask) ? slots.mask : 0
    const key = `${mId}|${bId}|${kId}`
    let bg = this.matBindGroups.get(key)
    if (bg) return bg
    const main = mId ? this.gpuTexture(scene.textures.get(mId)!) : this.whiteTex
    const bump = bId ? this.gpuTexture(scene.textures.get(bId)!) : this.flatBumpTex
    const mask = kId ? this.gpuTexture(scene.textures.get(kId)!) : this.whiteTex
    bg = this.device.createBindGroup({
      layout: this.matBgl,
      entries: [
        { binding: 0, resource: main.view },
        { binding: 1, resource: main.sampler },
        { binding: 2, resource: bump.view },
        { binding: 3, resource: bump.sampler },
        { binding: 4, resource: mask.view },
        { binding: 5, resource: mask.sampler },
      ],
    })
    this.matBindGroups.set(key, bg)
    return bg
  }

  private getShadowMatBindGroup(scene: WebScene, o: WebObject, _encoder?: any): any {
    const slots: Record<string, number> | undefined = o.ext.textures
    const mId = slots?.map && scene.textures.get(slots.map) ? slots.map : 0
    let bg = this.shadowMatBindGroups.get(mId)
    if (bg) return bg
    const main = mId ? this.gpuTexture(scene.textures.get(mId)!) : this.whiteTex
    bg = this.device.createBindGroup({
      layout: this.shadowMatBgl,
      entries: [
        { binding: 0, resource: main.view },
        { binding: 1, resource: main.sampler },
      ],
    })
    this.shadowMatBindGroups.set(mId, bg)
    return bg
  }

  render(scene: WebScene, width: number, height: number, timeSec = 0): void {
    if (this.disposed || this.recovering || !this.ctx) return
    width = Math.max(1, width | 0)
    height = Math.max(1, height | 0)
    this.statDraws = 0
    this.statBundleHits = 0
    this.statUboBytes = 0

    const dev = this.device
    const encoder = dev.createCommandEncoder({ label: 'pot-frame' })
    this.updateFrameGlobals(scene, timeSec)
    this.gfx.beginFrame(timeSec, encoder)
    if (this.texs.size) this.sweepTextures(scene)
    this.captureEnvironment(encoder, scene)
    this.prepareAndUploadObjects(scene)

    const env = scene.env
    const camWorld = scene.worldMatrix(scene.camera)
    const aspect = width / height

    // 1. 阴影级联 Pass
    this.renderShadows(encoder, scene, camWorld, aspect)

    // 2. 平面反射 Pass（可选）
    const rc = scene.render
    const planar = rc.planar
    const pscale = rc.planarScale
    if (planar.enabled && pscale > 0) {
      const pw = Math.max(64, Math.trunc(width * pscale))
      const ph = Math.max(64, Math.trunc(height * pscale))
      const every = rc.planarEvery
      const fresh = !this.planarTarget || this.planarTarget.w !== pw || this.planarTarget.h !== ph || this.planarSeen !== rc.planarVersion
      if (fresh) this.planarFrame = 0
      this.planarSeen = rc.planarVersion
      if (every > 1 && this.planarFrame++ % every !== 0) rc.planarSkipped++
      else {
        rc.planarRendered++
        const pt = this.ensurePlanarTarget(pw, ph)
        const mw = mirrorCamera(camWorld, planar.height)
        viewFromCamera(mw, this.view)
        perspectiveReversedZ(env.fov, aspect, env.near, env.far, this.proj)
        obliqueProjectionReversedZ(this.proj, viewPlaneY(this.view, planar.height + 0.02), this.proj)
        multiply(this.proj, this.view, this.viewProj)
        this.planarVP.set(this.viewProj)
        // 供 <pot/lit> 与降刷新投影采样的左上原点 UV 矩阵（翻转 Y 行）
        flipProjectionY(this.proj, this.tmpMat)
        multiply(this.tmpMat, this.view, this.planarSampleVP)

        this.drawWorldPass(encoder, scene, mw, aspect, planar.exclude, false, pw, ph, rc.planarShadows, {
          colorView: pt.mip0View,
          resolveView: null,
          depthTex: pt.depthTex,
          depthView: pt.depthView,
          format: 'rgba16float',
          samples: 1,
          frameUbo: this.frameUboPlanar,
          reflecting: true,
        })
        if (pt.mips > 1) this.generateMipmaps(encoder, pt.tex, 'rgba16float', pw, ph, pt.mips, 1)
      }
    } else if (this.planarTarget) {
      this.freePlanarTarget()
    }

    // 3. 主离屏 HDR 前向 Pass
    const q = rc.effectiveQuality()
    const [rw, rh] = scaledSize(width, height, q)
    const needSingleSampleDepth = this.gfx.wantsDepth()
      || (this.aoOverride !== null ? this.aoOverride : (rc.aoExplicit && rc.post.ao > 0 && !rc.caps.enabled))
    const samples = needSingleSampleDepth ? 1 : (q.msaa >= 4 ? 4 : 1)
    const st = this.ensureSceneTarget(rw, rh, samples, q.hdr ? 'rgba16float' : 'rgba8unorm')

    viewFromCamera(camWorld, this.view)
    perspectiveReversedZ(env.fov, aspect, env.near, env.far, this.proj)
    multiply(this.proj, this.view, this.viewProj)

    // 供后处理深度重建的 screenVP：OpenGL [-1,+1] 深度 + 左上原点 Y 翻转
    perspective(env.fov, aspect, env.near, env.far, this.glProj)
    flipProjectionY(this.glProj, this.glProj)
    multiply(this.glProj, this.view, this.screenVP)

    this.lastViewProj.set(this.viewProj)
    this.lastWidth = width
    this.lastHeight = height

    const sceneDepthView = this.drawWorldPass(encoder, scene, camWorld, aspect, 0, !!this.planarTarget, rw, rh, true, {
      colorView: st.msView ?? st.colorView,
      resolveView: st.msView ? st.colorView : null,
      depthTex: st.depthTex,
      depthView: st.depthView,
      format: st.format,
      samples: st.samples,
      frameUbo: this.frameUboMain,
      reflecting: false,
      screenW: width,
      screenH: height,
    })

    // 4. 后处理链与最终上屏 Blit Pass
    let swapTex: any = null
    try {
      swapTex = this.ctx.getCurrentTexture()
    } catch {
      swapTex = null
    }
    if (swapTex) {
      if (this.gfx.postStage() >= 0) {
        const surface: WgpuPostSurface = { tex: st.colorTex, view: st.colorView, w: rw, h: rh, format: st.format }
        this.gfx.runPost(
          encoder,
          surface,
          (srcView, dstView, dstFmt) => this.blitView(encoder, srcView, dstView, dstFmt, false),
          sceneDepthView,
        )
      }
      this.blitView(encoder, st.colorView, swapTex.createView(), this.canvasFormat, true)
    }

    dev.queue.submit([encoder.finish()])
  }

  private blitView(encoder: any, srcView: any, dstView: any, dstFormat: string, toSrgb: boolean): void {
    const pipe = this.getBlitPipeline(dstFormat, toSrgb)
    const bg = this.device.createBindGroup({
      layout: this.blitBgl,
      entries: [
        { binding: 0, resource: srcView },
        { binding: 1, resource: this.linearClampSampler },
      ],
    })
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    })
    pass.setPipeline(pipe)
    pass.setBindGroup(0, bg)
    pass.draw(3)
    pass.end()
    this.statDraws++
  }

  private viewIdOf(v: any): number {
    if (!v || typeof v !== 'object') return 0
    let id = this.viewIds.get(v)
    if (!id) {
      id = this.nextViewId++
      this.viewIds.set(v, id)
    }
    return id
  }

  private getCachedFrameBg(ubo: any, shView: any, envView: any, planarView: any, aoView: any): { bg: any; key: string } {
    const key = `${this.viewIdOf(ubo)}|${this.viewIdOf(shView)}|${this.viewIdOf(envView)}|${this.viewIdOf(planarView)}|${this.viewIdOf(aoView)}`
    let bg = this.frameBgCache.get(key)
    if (!bg) {
      if (this.frameBgCache.size > 32) this.frameBgCache.clear()
      bg = this.device.createBindGroup({
        layout: this.frameBgl,
        entries: [
          { binding: 0, resource: { buffer: ubo } },
          { binding: 1, resource: shView },
          { binding: 2, resource: this.shadowCmpSampler },
          { binding: 3, resource: envView },
          { binding: 4, resource: this.linearClampSampler },
          { binding: 5, resource: planarView },
          { binding: 6, resource: aoView },
        ],
      })
      this.frameBgCache.set(key, bg)
    }
    return { bg, key }
  }

  private prepareAndUploadObjects(scene: WebScene): void {
    const objs = scene.renderables(this.objs)
    const n = objs.length
    scene.advanceStaticTracking(objs)

    if (this.objCull.length < n) {
      const cap = Math.max(64, n * 2)
      this.objCull = new Uint8Array(cap)
      this.objSlot = new Int32Array(cap)
      this.objDet = new Float32Array(cap)
      this.objSkinned = new Uint8Array(cap)
      this.objIsStatic = new Uint8Array(cap)
    }
    if (n > this.objectCap) {
      while (this.objectCap < n) this.objectCap *= 2
      const nextCpu = new Float32Array(this.objectCap * OBJECT_INSTANCE_FLOATS)
      nextCpu.set(this.objectCpu.subarray(0, Math.min(this.objectCpu.length, nextCpu.length)))
      this.objectCpu = nextCpu
      this.objectBuf.destroy?.()
      this.objectBuf = this.device.createBuffer({
        size: this.objectCap * OBJECT_INSTANCE_BYTES,
        usage: W_BUF.STORAGE | W_BUF.COPY_DST,
      })
      this.rebuildObjBindGroup()
      this.staticSeenSceneVer = -1
    }

    // 检查静态集合拓扑是否变化：未变时静态槽位固定在 [0 .. staticCount)，仅局部更新属性变化的槽位
    const topologyChanged = this.staticSeenSceneVer !== scene.staticSceneVersion
    if (topologyChanged) {
      this.staticSeenSceneVer = scene.staticSceneVersion
      this.staticTopologyGen++
      this.staticSlots.clear()
      this.staticOrderedIds.length = 0
      this.staticOpaqueBundle = null
      this.staticPlanarBundle = null

      // 收集全部内置静态不透明对象并按 (mode/cull, textures, shape) 排序，最大化 GPURenderBundle 管线与材质合批连续性
      const candidates: { o: WebObject; sortKey: string }[] = []
      for (let i = 0; i < n; i++) {
        const o = objs[i]
        if (this.gfx.bound(o.id)) continue
        const mi = wgpuModeInfo(o.mat.mode)
        if (mi.blend !== 'none' || !scene.isStaticCandidate(o)) continue
        if (!this.mesh(scene, o.shape)) continue
        const t = o.ext.textures
        const sortKey = `${o.mat.mode}|${o.mat.cull ?? mi.cull}|${t?.map ?? 0}:${t?.normal ?? 0}:${t?.mask ?? 0}|${o.shape}`
        candidates.push({ o, sortKey })
      }
      candidates.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.o.id - b.o.id))

      for (let s = 0; s < candidates.length; s++) {
        const o = candidates[s].o
        const m = this.mesh(scene, o.shape)!
        const mn: [number, number, number] = [0, 0, 0]
        const mx: [number, number, number] = [0, 0, 0]
        worldBounds(scene.worldMatrix(o), m.min, m.max, mn, mx)
        const packed = packObjectInstance(scene, o, this.objectCpu, s * OBJECT_INSTANCE_FLOATS, false, 0)
        this.staticSlots.set(o.id, { slot: s, matVer: o._matVer, det: packed.det, min: mn, max: mx, cull: 1 })
        this.staticOrderedIds.push(o.id)
      }
      if (candidates.length > 0) {
        const staticBytes = candidates.length * OBJECT_INSTANCE_BYTES
        this.device.queue.writeBuffer(this.objectBuf, 0, this.objectCpu.buffer, 0, staticBytes)
        this.statUboBytes += staticBytes
      }
    }

    const staticCount = this.staticOrderedIds.length
    let dynSlot = staticCount
    let boneCursor = 0

    for (let i = 0; i < n; i++) {
      const o = objs[i]
      const sRec = this.staticSlots.get(o.id)
      if (sRec !== undefined) {
        this.objIsStatic[i] = 1
        this.objSlot[i] = sRec.slot
        this.objCull[i] = sRec.cull
        this.objSkinned[i] = 0
        const mn = (this.objMin[i] ??= [0, 0, 0])
        const mx = (this.objMax[i] ??= [0, 0, 0])
        mn[0] = sRec.min[0]; mn[1] = sRec.min[1]; mn[2] = sRec.min[2]
        mx[0] = sRec.max[0]; mx[1] = sRec.max[1]; mx[2] = sRec.max[2]
        if (!topologyChanged && sRec.matVer !== o._matVer) {
          const packed = packObjectInstance(scene, o, this.objectCpu, sRec.slot * OBJECT_INSTANCE_FLOATS, false, 0)
          sRec.matVer = o._matVer
          sRec.det = packed.det
          const byteOff = sRec.slot * OBJECT_INSTANCE_BYTES
          this.device.queue.writeBuffer(this.objectBuf, byteOff, this.objectCpu.buffer, byteOff, OBJECT_INSTANCE_BYTES)
          this.statUboBytes += OBJECT_INSTANCE_BYTES
        }
        this.objDet[i] = sRec.det
        continue
      }

      this.objIsStatic[i] = 0
      const gfxBound = this.gfx.bound(o.id)
      let cull = 0
      if (!o.shape.startsWith('skin:') && !(gfxBound && (!this.gfx.casts(o.id) || this.gfx.noCull(o.id)))) {
        const m = this.mesh(scene, o.shape)
        if (m) {
          const mn = (this.objMin[i] ??= [0, 0, 0])
          const mx = (this.objMax[i] ??= [0, 0, 0])
          worldBounds(scene.worldMatrix(o), m.min, m.max, mn, mx)
          cull = 1
        }
      }
      this.objCull[i] = cull
      const slot = dynSlot++
      this.objSlot[i] = slot

      let skinned = false
      let boneBase = 0
      const boneIds: number[] | undefined = o.ext.bones
      if (boneIds && o.shape.startsWith('skin:')) {
        const skin = scene.meshes.get(o.shape.slice(5))?.skin
        if (skin) {
          const bCount = skin.bindPoses.length / 16
          if (boneCursor + bCount > this.boneCap) {
            while (this.boneCap < boneCursor + bCount) this.boneCap *= 2
            const nextCpu = new Float32Array(this.boneCap * 16)
            nextCpu.set(this.boneCpu.subarray(0, boneCursor * 16))
            this.boneCpu = nextCpu
            this.boneBuf.destroy?.()
            this.boneBuf = this.device.createBuffer({
              size: this.boneCap * 64,
              usage: W_BUF.STORAGE | W_BUF.COPY_DST,
            })
            this.rebuildObjBindGroup()
          }
          boneBase = boneCursor
          for (let bIdx = 0; bIdx < bCount; bIdx++) {
            const bObj = scene.get(boneIds[bIdx])
            if (bObj) multiplyAt(scene.worldMatrix(bObj), skin.bindPoses, bIdx * 16, this.tmpMat)
            else this.tmpMat.set(skin.bindPoses.subarray(bIdx * 16, bIdx * 16 + 16))
            this.boneCpu.set(this.tmpMat, (boneBase + bIdx) * 16)
          }
          boneCursor += bCount
          skinned = true
        }
      }
      this.objSkinned[i] = skinned ? 1 : 0
      const packed = packObjectInstance(scene, o, this.objectCpu, slot * OBJECT_INSTANCE_FLOATS, skinned, boneBase)
      this.objDet[i] = packed.det
    }

    const dynCount = dynSlot - staticCount
    if (dynCount > 0) {
      const byteOff = staticCount * OBJECT_INSTANCE_BYTES
      const byteLen = dynCount * OBJECT_INSTANCE_BYTES
      this.device.queue.writeBuffer(this.objectBuf, byteOff, this.objectCpu.buffer, byteOff, byteLen)
      this.statUboBytes += byteLen
    }
    if (boneCursor > 0) {
      const boneBytes = boneCursor * 64
      this.device.queue.writeBuffer(this.boneBuf, 0, this.boneCpu.buffer, 0, boneBytes)
      this.statUboBytes += boneBytes
    }
  }

  private renderShadows(encoder: any, scene: WebScene, camWorld: ArrayLike<number>, aspect: number): void {
    this.shadow = null
    const q = scene.render.effectiveQuality()
    const main = scene.mainLight()
    const l = main?.light
    if (!main || !l || l.type !== 'directional' || l.shadows <= 0 || q.shadowDistance <= 0) {
      if (this.shadowTarget) this.freeShadowTarget()
      return
    }
    const rot = scene.worldRotation(main)
    const fwd = rotateVectorInto(rot, FORWARD_Z, this.shFwd)
    const env = scene.env
    const setup = computeShadows({
      camWorld, fov: env.fov, aspect, near: env.near, far: env.far,
      right: rotateVectorInto(rot, RIGHT_X, this.shRight),
      up: rotateVectorInto(rot, UP_Y, this.shUp),
      forward: fwd,
      shadowDistance: q.shadowDistance, cascades: q.cascades, resolution: q.shadowResolution,
      soft: l.shadows >= 2,
    })
    if (!setup) return

    convertShadowSetupToWebGpu(setup, this.shadowWgpuVP, this.shadowWgpuMat)
    const st = this.ensureShadowTarget(setup.atlasWidth, setup.atlasHeight)

    const casters = this.casterIdx
    casters.length = 0
    const objs = this.objs
    for (let i = 0; i < objs.length; i++) {
      const o = objs[i]
      const cast = this.gfx.bound(o.id) ? this.gfx.casts(o.id) && !o.shape.startsWith('skin:') : o.mat.castShadows
      if (cast) casters.push(i)
    }

    const pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: st.view,
        depthClearValue: 1.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    })
    pass.setBindGroup(2, this.objBindGroup)

    const shBuf = new Float32Array(24)
    const pmin = this.padMin, pmax = this.padMax
    const pipeStatic = this.getShadowPipeline(false)
    let pipeSkinned: any = null

    for (let c = 0; c < setup.count; c++) {
      const vp = this.shadowWgpuVP.subarray(c * 16, c * 16 + 16)
      shBuf.set(vp, 0)
      shBuf[16] = -fwd[0]; shBuf[17] = -fwd[1]; shBuf[18] = -fwd[2]; shBuf[19] = setup.bias[c * 2]
      shBuf[20] = setup.bias[c * 2 + 1]
      this.device.queue.writeBuffer(this.shadowCascadeUbos[c], 0, shBuf)
      this.statUboBytes += shBuf.byteLength

      const passBg = this.device.createBindGroup({
        layout: this.shadowPassBgl,
        entries: [{ binding: 0, resource: { buffer: this.shadowCascadeUbos[c] } }],
      })
      pass.setBindGroup(0, passBg)

      const v = setup.viewports
      const vx = v[c * 4], vy = v[c * 4 + 1], vw = v[c * 4 + 2], vh = v[c * 4 + 3]
      pass.setViewport(vx, vy, vw, vh, 0, 1)
      pass.setScissorRect(vx, vy, vw, vh)

      const pad = Math.abs(setup.bias[c * 2]) + Math.abs(setup.bias[c * 2 + 1])
      let lastPipe: any = null
      let lastMatBg: any = null

      for (let k = 0; k < casters.length; k++) {
        const idx = casters[k]
        if (this.objCull[idx]) {
          const mn = this.objMin[idx], mx = this.objMax[idx]
          pmin[0] = mn[0] - pad; pmin[1] = mn[1] - pad; pmin[2] = mn[2] - pad
          pmax[0] = mx[0] + pad; pmax[1] = mx[1] + pad; pmax[2] = mx[2] + pad
          if (!boundsVisibleZeroToOne(vp, pmin, pmax, 0x2f)) continue
        }
        const o = objs[idx]
        const m = this.mesh(scene, o.shape)
        if (!m) continue
        const sk = this.objSkinned[idx] === 1
        const pipe = sk ? (pipeSkinned ??= this.getShadowPipeline(true)) : pipeStatic
        if (pipe !== lastPipe) {
          pass.setPipeline(pipe)
          lastPipe = pipe
        }
        const matBg = this.getShadowMatBindGroup(scene, o, encoder)
        if (matBg !== lastMatBg) {
          pass.setBindGroup(1, matBg)
          lastMatBg = matBg
        }
        pass.setVertexBuffer(0, m.vbo)
        if (sk && m.skinVbo) pass.setVertexBuffer(1, m.skinVbo)
        pass.setIndexBuffer(m.ibo, 'uint32')
        pass.drawIndexed(m.count, 1, 0, 0, this.objSlot[idx])
        this.statDraws++
      }
    }
    pass.end()
    this.shadow = setup
    this.shadowSoft = l.shadows >= 2
  }

  private drawWorldPass(
    encoder: any,
    scene: WebScene,
    camWorld: ArrayLike<number>,
    aspect: number,
    exclude: number,
    planarOn: boolean,
    w: number,
    h: number,
    shadowsOn: boolean,
    target: {
      colorView: any
      resolveView: any | null
      depthTex: any
      depthView: any
      format: string
      samples: number
      frameUbo: any
      reflecting: boolean
      screenW?: number
      screenH?: number
    },
  ): any | null {
    const env = scene.env
    const bg = lin3(env.background)
    const camPos: [number, number, number] = [camWorld[12], camWorld[13], camWorld[14]]
    const sh = shadowsOn ? this.shadow : null
    const wantAo = !target.reflecting
      && target.samples === 1
      && (this.aoOverride !== null ? this.aoOverride : (scene.render.aoExplicit && scene.render.post.ao > 0 && !scene.render.caps.enabled))

    this.uploadFrameUniforms(scene, target.frameUbo, camPos, w, h, planarOn, sh, false)
    const { bg: frameBg, key: frameBgKey } = this.getCachedFrameBg(
      target.frameUbo,
      sh && this.shadowTarget ? this.shadowTarget.view : this.dummyDepth.view,
      this.envCube ? this.envCube.view : this.dummyCube.view,
      planarOn && this.planarTarget ? this.planarTarget.view : this.blackTex.view,
      this.whiteTex.view,
    )

    const canBundle = typeof this.device.createRenderBundleEncoder === 'function'
      && typeof (encoder as any) === 'object'
      && this.staticOrderedIds.length > 0
      && this.staticOrderedIds.length <= 1000

    // 分离不透明与透明队列（启用 GPURenderBundle 时跳过静态不透明对象的逐帧 JS 遍历与剔除）
    const opaque = this.queueOpaque
    const dynOpaque = this.queueDynamicOpaque
    const trans = this.queueTrans
    const dist = this.queueDist
    opaque.length = 0
    dynOpaque.length = 0
    trans.length = 0
    dist.length = 0
    const objs = this.objs
    for (let i = 0; i < objs.length; i++) {
      if (canBundle && this.objIsStatic[i]) continue
      const o = objs[i]
      if (this.gfx.bound(o.id)) continue
      if (exclude && (exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) !== 0) continue
      if (this.objCull[i] && !boundsVisibleZeroToOne(this.viewProj, this.objMin[i], this.objMax[i])) continue
      const mi = wgpuModeInfo(o.mat.mode)
      if (mi.blend === 'none') {
        opaque.push(i)
        dynOpaque.push(i)
      } else {
        const wm = scene.worldMatrix(o)
        const dx = wm[12] - camPos[0], dy = wm[13] - camPos[1], dz = wm[14] - camPos[2]
        dist.push(dx * dx + dy * dy + dz * dz)
        trans.push(i)
      }
    }
    const order = this.queueOrder
    order.length = trans.length
    for (let i = 0; i < order.length; i++) order[i] = i
    order.sort((a, b) => dist[b] - dist[a])

    const gfxPass: WgpuPassInfo = {
      view: this.view,
      proj: this.proj,
      viewProj: this.viewProj,
      screenVP: target.reflecting ? this.planarSampleVP : this.screenVP,
      camPos,
      screenW: target.screenW ?? w,
      screenH: target.screenH ?? h,
      resW: w,
      resH: h,
      fov: env.fov,
      aspect,
      near: env.near,
      far: env.far,
      exclude,
      reflecting: target.reflecting,
      planarView: planarOn && this.planarTarget ? this.planarTarget.view : null,
      planarVP: planarOn ? this.planarSampleVP : null,
      planarHeight: scene.render.planar.height,
      shadow: sh,
      shadowMatrices: sh ? this.shadowWgpuMat : null,
      shadowView: sh && this.shadowTarget ? this.shadowTarget.view : null,
      envCubeView: this.envCube ? this.envCube.view : null,
      sh: this.sh,
      globals: this.frameGlobals,
      sceneDepthView: null,
      colorFormat: target.format,
      depthFormat: 'depth32float',
      sampleCount: target.samples,
    }
    if (!target.reflecting) this.gfx.framePass(gfxPass)

    const wantsDepthCopy = !target.reflecting && target.samples === 1 && this.gfx.wantsDepth()
    const needsSplitPass = wantsDepthCopy || wantAo

    // 开启主不透明 Pass（Reversed-Z 清除值为 0.0）
    const pass1 = encoder.beginRenderPass({
      colorAttachments: [{
        view: target.colorView,
        ...(target.resolveView && !needsSplitPass ? { resolveTarget: target.resolveView } : {}),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: bg[0], g: bg[1], b: bg[2], a: 1 },
      }],
      depthStencilAttachment: {
        view: target.depthView,
        depthClearValue: 0.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    })

    const sky = scene.render.sky
    if (sky) {
      const ty = Math.tan((env.fov * Math.PI) / 360)
      const tx = ty * aspect
      this.writeSkyUniforms(
        this.skyUbo,
        sky,
        axisInto(camWorld, 8, 1, this.skyFwd),
        axisInto(camWorld, 0, tx, this.skyRight),
        axisInto(camWorld, 4, ty, this.skyUp),
      )
      const skyPipe = this.getSkyPipeline(target.format, target.samples, true)
      const skyBg = this.device.createBindGroup({ layout: this.skyBgl, entries: [{ binding: 0, resource: { buffer: this.skyUbo } }] })
      pass1.setPipeline(skyPipe)
      pass1.setBindGroup(0, skyBg)
      pass1.draw(3)
      this.statDraws++
    }

    if (canBundle && typeof pass1.executeBundles === 'function') {
      const bCache = this.getOrRecordStaticBundle(scene, frameBg, frameBgKey, target.format, target.samples, exclude, target.reflecting)
      if (bCache && bCache.count > 0) {
        pass1.executeBundles([bCache.bundle])
        this.statBundleHits += bCache.count
      }
      this.encodeObjectList(pass1, encoder, scene, dynOpaque, frameBg, target.format, target.samples, false, true, target.reflecting)
    } else {
      this.encodeObjectList(pass1, encoder, scene, opaque, frameBg, target.format, target.samples, false, true, target.reflecting)
    }

    let depthSnapshotView: any | null = null
    if (needsSplitPass) {
      if (wantsDepthCopy) this.gfx.draw(pass1, scene, 0, gfxPass, true)
      else this.gfx.draw(pass1, scene, 0, gfxPass)
      pass1.end()

      // 可选桌面端半分辨率 GTAO Compute + 双边滤波调制
      if (wantAo) {
        this.runGtao(encoder, scene, target.depthView, target.colorView, target.format, w, h, aspect)
      }

      // 场景深度拷贝 + 透明深度预渲染 + 浮点贴图快照
      if (wantsDepthCopy) {
        const dc = this.ensureDepthCopy(w, h)
        encoder.copyTextureToTexture({ texture: target.depthTex }, { texture: dc.tex }, [w, h, 1])
        const dPass = encoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: { view: dc.view, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        this.gfx.drawDepth(dPass, scene, gfxPass)
        dPass.end()
        this.blitDepthToFloat(encoder, dc.view, dc.floatView)
        depthSnapshotView = dc.floatView
        gfxPass.sceneDepthView = dc.floatView
      }

      // 续接透明队列 Pass（保留已画好的不透明颜色与深度）
      const pass2 = encoder.beginRenderPass({
        colorAttachments: [{
          view: target.colorView,
          ...(target.resolveView ? { resolveTarget: target.resolveView } : {}),
          loadOp: 'load',
          storeOp: 'store',
        }],
        depthStencilAttachment: {
          view: target.depthView,
          depthLoadOp: 'load',
          depthStoreOp: 'store',
        },
      })
      if (wantsDepthCopy) this.gfx.draw(pass2, scene, 0, gfxPass, false)
      this.encodeOrderedTransparent(pass2, encoder, scene, trans, order, frameBg, target.format, target.samples)
      this.gfx.draw(pass2, scene, 1, gfxPass)
      pass2.end()
    } else {
      this.gfx.draw(pass1, scene, 0, gfxPass)
      this.encodeOrderedTransparent(pass1, encoder, scene, trans, order, frameBg, target.format, target.samples)
      this.gfx.draw(pass1, scene, 1, gfxPass)
      pass1.end()
    }
    return depthSnapshotView
  }

  private getOrRecordStaticBundle(
    scene: WebScene,
    frameBg: any,
    frameBgKey: string,
    format: string,
    samples: number,
    exclude: number,
    reflecting: boolean,
  ): { key: string; bundle: any; count: number } | null {
    const bundleKey = `${this.staticTopologyGen}|${frameBgKey}|${format}|${samples}|${exclude}|${reflecting ? 1 : 0}`
    const cached = reflecting ? this.staticPlanarBundle : this.staticOpaqueBundle
    if (cached && cached.key === bundleKey) return cached

    const rbe = this.device.createRenderBundleEncoder({
      colorFormats: [format],
      depthStencilFormat: 'depth32float',
      sampleCount: samples,
    })
    rbe.setBindGroup(0, frameBg)
    rbe.setBindGroup(2, this.objBindGroup)

    let lastPipe: any = null
    let lastMatBg: any = null
    let count = 0
    for (let i = 0; i < this.staticOrderedIds.length; i++) {
      const id = this.staticOrderedIds[i]
      const o = scene.get(id)
      const sRec = this.staticSlots.get(id)
      if (!o || !sRec) continue
      if (exclude && (exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) !== 0) continue
      const m = this.mesh(scene, o.shape)
      if (!m) continue
      const mi = wgpuModeInfo(o.mat.mode)
      const ccw = (reflecting ? -sRec.det : sRec.det) < 0
      const cull = o.mat.cull ?? mi.cull
      const pipe = this.getLitPipeline(format, samples, 'none', cull, ccw, true, false)
      if (pipe !== lastPipe) {
        rbe.setPipeline(pipe)
        lastPipe = pipe
      }
      const matBg = this.getMaterialBindGroup(scene, o, null)
      if (matBg !== lastMatBg) {
        rbe.setBindGroup(1, matBg)
        lastMatBg = matBg
      }
      rbe.setVertexBuffer(0, m.vbo)
      rbe.setIndexBuffer(m.ibo, 'uint32')
      rbe.drawIndexed(m.count, 1, 0, 0, sRec.slot)
      count++
    }
    const entry = { key: bundleKey, bundle: rbe.finish(), count }
    if (reflecting) this.staticPlanarBundle = entry
    else this.staticOpaqueBundle = entry
    return entry
  }

  private encodeObjectList(
    pass: any,
    encoder: any,
    scene: WebScene,
    indices: number[],
    frameBg: any,
    format: string,
    samples: number,
    transparent: boolean,
    depthWrite: boolean,
    reflecting = false,
  ): void {
    if (!indices.length) return
    pass.setBindGroup(0, frameBg)
    pass.setBindGroup(2, this.objBindGroup)
    let lastPipe: any = null
    let lastMatBg: any = null
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k]
      const o = this.objs[idx]
      const m = this.mesh(scene, o.shape)
      if (!m) continue
      const mi = wgpuModeInfo(o.mat.mode)
      const sk = this.objSkinned[idx] === 1
      const det = reflecting ? -this.objDet[idx] : this.objDet[idx]
      const ccw = det < 0
      const cull = o.mat.cull ?? mi.cull
      const pipe = this.getLitPipeline(format, samples, transparent ? mi.blend : 'none', cull, ccw, depthWrite, sk)
      if (pipe !== lastPipe) {
        pass.setPipeline(pipe)
        lastPipe = pipe
      }
      const matBg = this.getMaterialBindGroup(scene, o, encoder)
      if (matBg !== lastMatBg) {
        pass.setBindGroup(1, matBg)
        lastMatBg = matBg
      }
      pass.setVertexBuffer(0, m.vbo)
      if (sk && m.skinVbo) pass.setVertexBuffer(1, m.skinVbo)
      pass.setIndexBuffer(m.ibo, 'uint32')
      pass.drawIndexed(m.count, 1, 0, 0, this.objSlot[idx])
      this.statDraws++
    }
  }

  private encodeOrderedTransparent(
    pass: any,
    encoder: any,
    scene: WebScene,
    trans: number[],
    order: number[],
    frameBg: any,
    format: string,
    samples: number,
  ): void {
    if (!order.length) return
    const sorted = order.map((k) => trans[k])
    this.encodeObjectList(pass, encoder, scene, sorted, frameBg, format, samples, true, false)
  }

  private runGtao(encoder: any, scene: WebScene, depthView: any, hdrColorView: any, colorFormat: string, w: number, h: number, aspect: number): void {
    const aw = Math.max(1, w >> 1)
    const ah = Math.max(1, h >> 1)
    const at = this.ensureAoTarget(aw, ah)
    const env = scene.env
    const p = scene.render.post
    const tanHalf = Math.tan((env.fov * Math.PI) / 360)
    const aoData = new Float32Array([aw, ah, env.near, env.far, tanHalf * aspect, tanHalf, p.aoRadius, p.ao])
    this.device.queue.writeBuffer(this.aoUbo, 0, aoData)

    let csPipe = this.pipelines.get('gtao-cs')
    if (!csPipe) {
      csPipe = this.device.createComputePipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.gtaoComputeBgl] }),
        compute: { module: this.gtaoComputeModule, entryPoint: 'csGtao' },
      })
      this.pipelines.set('gtao-cs', csPipe)
    }
    const csBg = this.device.createBindGroup({
      layout: this.gtaoComputeBgl,
      entries: [
        { binding: 0, resource: { buffer: this.aoUbo } },
        { binding: 1, resource: depthView },
        { binding: 2, resource: at.view },
      ],
    })
    const cpass = encoder.beginComputePass()
    cpass.setPipeline(csPipe)
    cpass.setBindGroup(0, csBg)
    cpass.dispatchWorkgroups(Math.ceil(aw / 8), Math.ceil(ah / 8), 1)
    cpass.end()

    const applyKey = `gtao-apply|${colorFormat}`
    let applyPipe = this.pipelines.get(applyKey)
    if (!applyPipe) {
      applyPipe = this.device.createRenderPipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.gtaoApplyBgl] }),
        vertex: { module: this.gtaoApplyModule, entryPoint: 'vsAoApply' },
        fragment: {
          module: this.gtaoApplyModule,
          entryPoint: 'fsAoApply',
          targets: [{
            format: colorFormat,
            blend: {
              color: { srcFactor: 'dst', dstFactor: 'zero', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
        primitive: { topology: 'triangle-list' },
      })
      this.pipelines.set(applyKey, applyPipe)
    }
    const applyBg = this.device.createBindGroup({
      layout: this.gtaoApplyBgl,
      entries: [
        { binding: 0, resource: at.view },
        { binding: 1, resource: depthView },
        { binding: 2, resource: this.linearClampSampler },
      ],
    })
    const rpass = encoder.beginRenderPass({
      colorAttachments: [{ view: hdrColorView, loadOp: 'load', storeOp: 'store' }],
    })
    rpass.setPipeline(applyPipe)
    rpass.setBindGroup(0, applyBg)
    rpass.draw(3)
    rpass.end()
    this.statDraws++
  }

  private updateFrameGlobals(scene: WebScene, time: number): void {
    const f = this.frameGlobals
    const env = scene.env
    f.fogColor = lin3(env.fog.color)
    f.fogDensity = env.fog.density
    f.fogHeight = scene.render.fog.height
    f.fogBase = scene.render.fog.base
    f.fogSun = scene.render.fog.sun
    f.time = time
    const main = scene.mainLight()
    if (main?.light && main.light.type === 'directional') {
      const d = rotateVector(scene.worldRotation(main), [0, 0, 1])
      f.sunDir = [-d[0], -d[1], -d[2]]
      f.sunColor = lin3(main.light.color, main.light.intensity)
    } else {
      f.sunDir = [0, 1, 0]
      f.sunColor = [0, 0, 0]
    }
  }

  private captureEnvironment(encoder: any, scene: WebScene): void {
    const r = scene.render
    if (r.envVersion === this.envSeen) return
    this.envSeen = r.envVersion
    const sky = r.sky
    const f = this.frameGlobals
    if (sky && r.skyAmbient) {
      const inp: SkyInputs = {
        sky, sunDir: f.sunDir, fogColor: f.fogColor, fogDensity: f.fogDensity, fogSun: f.fogSun, sunColor: f.sunColor, time: f.time,
      }
      this.sh = skySH(inp)
    } else {
      this.sh = null
    }

    if (!sky || !r.probe) {
      if (this.envCube) {
        this.envCube.tex.destroy?.()
        this.envCube = null
      }
      return
    }
    const size = r.probe.size
    const mips = mipCountOf(size, size)
    if (!this.envCube || this.envCube.size !== size) {
      this.envCube?.tex.destroy?.()
      const tex = this.device.createTexture({
        size: [size, size, 6],
        mipLevelCount: mips,
        format: 'rgba16float',
        usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
      })
      this.envCube = { size, mips, tex, view: tex.createView({ dimension: 'cube' }) }
    }
    const pipe = this.getSkyPipeline('rgba16float', 1, false)
    for (let face = 0; face < 6; face++) {
      const [fwd, right, up] = CUBE_FACES_WGPU[face]
      this.writeSkyUniforms(this.skyCubeUbos[face], sky, fwd, right, up)
      const faceView = this.envCube.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: face, arrayLayerCount: 1 })
      const bg = this.device.createBindGroup({ layout: this.skyBgl, entries: [{ binding: 0, resource: { buffer: this.skyCubeUbos[face] } }] })
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: faceView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.draw(3)
      pass.end()
    }
    if (mips > 1) this.generateMipmaps(encoder, this.envCube.tex, 'rgba16float', size, size, mips, 6)
  }

  private writeSkyUniforms(ubo: any, sky: SkyConfig, fwd: number[], right: number[], up: number[]): void {
    const b = this.skyCpu
    const f = this.frameGlobals
    const zen = lin3(sky.zenith)
    const hor = lin3(sky.horizon)
    const away = lin3(sky.horizonAway)
    const gnd = lin3(sky.ground)
    const cld = lin3(sky.cloudColor)
    b[0] = fwd[0]; b[1] = fwd[1]; b[2] = fwd[2]; b[3] = f.time
    b[4] = right[0]; b[5] = right[1]; b[6] = right[2]; b[7] = sky.sunSize
    b[8] = up[0]; b[9] = up[1]; b[10] = up[2]; b[11] = sky.sunGlow
    b[12] = zen[0]; b[13] = zen[1]; b[14] = zen[2]; b[15] = sky.clouds
    b[16] = hor[0]; b[17] = hor[1]; b[18] = hor[2]; b[19] = sky.cloudSpeed
    b[20] = away[0]; b[21] = away[1]; b[22] = away[2]; b[23] = sky.horizonFog
    b[24] = gnd[0]; b[25] = gnd[1]; b[26] = gnd[2]; b[27] = sky.exposure
    b[28] = cld[0]; b[29] = cld[1]; b[30] = cld[2]; b[31] = 1
    b[32] = sky.sun[0]; b[33] = sky.sun[1]; b[34] = sky.sun[2]; b[35] = 1
    b[36] = f.fogColor[0]; b[37] = f.fogColor[1]; b[38] = f.fogColor[2]; b[39] = f.fogDensity
    b[40] = f.sunDir[0]; b[41] = f.sunDir[1]; b[42] = f.sunDir[2]; b[43] = f.fogSun
    b[44] = f.sunColor[0]; b[45] = f.sunColor[1]; b[46] = f.sunColor[2]; b[47] = 0
    this.device.queue.writeBuffer(ubo, 0, b)
    this.statUboBytes += b.byteLength
  }

  private uploadFrameUniforms(
    scene: WebScene,
    ubo: any,
    camPos: [number, number, number],
    screenW: number,
    screenH: number,
    planarOn: boolean,
    sh: ShadowSetup | null,
    aoOn: boolean,
  ): void {
    const u = this.frameCpu
    u.fill(0)
    u.set(this.view, 0)
    u.set(this.proj, 16)
    u.set(this.viewProj, 32)
    u.set(this.planarSampleVP, 48)

    if (sh) {
      u.set(this.shadowWgpuMat, 64)
      u.set(sh.spheres, 128)
      if (sh.distance !== this.fadeDist) {
        const fd = shadowFade(sh.distance)
        this.fadeDist = sh.distance
        this.fadeS = fd[0]
        this.fadeB = fd[1]
      }
      u[144] = 1
      u[145] = sh.count
      u[146] = this.fadeS
      u[147] = this.fadeB
    }

    const fg = this.frameGlobals
    const rc = scene.render
    const env = scene.env
    const a = env.ambient

    u[148] = camPos[0]; u[149] = camPos[1]; u[150] = camPos[2]; u[151] = fg.time
    let pFlags = 0
    if (planarOn) pFlags |= 1
    if (planarOn && rc.planarEvery > 1) pFlags |= 2
    if (this.shadowSoft) pFlags |= 4
    if (aoOn) pFlags |= 8
    u[152] = screenW; u[153] = screenH; u[154] = rc.planar.height; u[155] = u32AsF32(pFlags)

    u[156] = fg.fogColor[0]; u[157] = fg.fogColor[1]; u[158] = fg.fogColor[2]; u[159] = fg.fogDensity
    const useSh = a.mode === 'sky' && !!this.sh
    u[160] = fg.fogHeight; u[161] = fg.fogBase; u[162] = fg.fogSun; u[163] = useSh ? 1 : 0
    u[164] = fg.sunDir[0]; u[165] = fg.sunDir[1]; u[166] = fg.sunDir[2]; u[167] = this.envCube ? 1 : 0
    u[168] = fg.sunColor[0]; u[169] = fg.sunColor[1]; u[170] = fg.sunColor[2]; u[171] = a.reflection

    const main = scene.mainLight()
    if (main?.light) {
      const mf = rotateVector(scene.worldRotation(main), [0, 0, 1])
      const mc = lin3(main.light.color, main.light.intensity)
      u[172] = -mf[0]; u[173] = -mf[1]; u[174] = -mf[2]
      u[176] = mc[0]; u[177] = mc[1]; u[178] = mc[2]
    } else {
      u[172] = 0; u[173] = 1; u[174] = 0
    }
    u[179] = rc.wetness

    const asky = a.mode === 'trilight' ? lin3(a.sky) : lin3(a.color)
    const aeq = a.mode === 'trilight' ? lin3(a.equator) : asky
    const agnd = a.mode === 'trilight' ? lin3(a.ground) : asky
    u[180] = asky[0]; u[181] = asky[1]; u[182] = asky[2]; u[183] = rc.puddles
    u[184] = aeq[0]; u[185] = aeq[1]; u[186] = aeq[2]; u[187] = rc.rain
    u[188] = agnd[0]; u[189] = agnd[1]; u[190] = agnd[2]; u[191] = rc.post.ao

    if (useSh && this.sh) {
      for (let i = 0; i < 9; i++) {
        u[192 + i * 4] = this.sh[i * 3]
        u[192 + i * 4 + 1] = this.sh[i * 3 + 1]
        u[192 + i * 4 + 2] = this.sh[i * 3 + 2]
      }
    }

    let nLights = 0
    for (const o of scene.lights(this.lightList)) {
      if (o === main || !o.light || nLights >= MAX_WGPU_LIGHTS) continue
      const l = o.light
      const wm = scene.worldMatrix(o)
      const lf = rotateVector(scene.worldRotation(o), [0, 0, 1])
      const type = l.type === 'directional' ? 0 : l.type === 'point' ? 1 : 2
      const pOff = 228 + nLights * 4
      const cOff = 260 + nLights * 4
      const dOff = 292 + nLights * 4
      const sOff = 324 + nLights * 4
      u[pOff] = wm[12]; u[pOff + 1] = wm[13]; u[pOff + 2] = wm[14]; u[pOff + 3] = type
      const lc = lin3(l.color, l.intensity)
      u[cOff] = lc[0]; u[cOff + 1] = lc[1]; u[cOff + 2] = lc[2]
      const invR2 = 1 / Math.max(1e-4, l.range * l.range)
      const sgn = type === 0 ? -1 : 1
      u[dOff] = lf[0] * sgn; u[dOff + 1] = lf[1] * sgn; u[dOff + 2] = lf[2] * sgn; u[dOff + 3] = invR2
      if (type === 2) {
        const half = (l.spotAngle * Math.PI) / 360
        const cosOuter = Math.cos(half)
        const cosInner = Math.cos(Math.atan(Math.tan(half) * (46 / 64)))
        const k = 1 / Math.max(0.001, cosInner - cosOuter)
        u[sOff] = k
        u[sOff + 1] = -cosOuter * k
      }
      nLights++
    }
    u[175] = nLights

    this.device.queue.writeBuffer(ubo, 0, u)
    this.statUboBytes += u.byteLength
  }

  private ensureSceneTarget(w: number, h: number, samples: number, format: string) {
    const s = this.sceneTarget
    if (s && s.w === w && s.h === h && s.samples === samples && s.format === format) return s
    this.freeSceneTarget()
    const dev = this.device
    const colorTex = dev.createTexture({
      size: [w, h], format,
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING | W_TEX.COPY_SRC | W_TEX.COPY_DST,
    })
    let msTex: any | null = null
    if (samples > 1) {
      msTex = dev.createTexture({ size: [w, h], sampleCount: samples, format, usage: W_TEX.RENDER_ATTACHMENT })
    }
    const depthTex = dev.createTexture({
      size: [w, h], sampleCount: samples, format: 'depth32float',
      usage: W_TEX.RENDER_ATTACHMENT | (samples === 1 ? W_TEX.TEXTURE_BINDING | W_TEX.COPY_SRC : 0),
    })
    this.sceneTarget = {
      w, h, samples, format,
      colorTex, colorView: colorTex.createView(),
      msTex, msView: msTex ? msTex.createView() : null,
      depthTex, depthView: depthTex.createView(),
    }
    return this.sceneTarget
  }

  private freeSceneTarget(): void {
    if (!this.sceneTarget) return
    this.sceneTarget.colorTex.destroy?.()
    this.sceneTarget.msTex?.destroy?.()
    this.sceneTarget.depthTex.destroy?.()
    this.sceneTarget = null
  }

  private blitDepthToFloat(encoder: any, srcDepthView: any, dstFloatView: any): void {
    let pipe = this.pipelines.get('depth-to-float')
    if (!pipe) {
      pipe = this.device.createRenderPipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.depthBlitBgl] }),
        vertex: { module: this.depthBlitModule, entryPoint: 'vsDepthBlit' },
        fragment: { module: this.depthBlitModule, entryPoint: 'fsDepthBlit', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      })
      this.pipelines.set('depth-to-float', pipe)
    }
    const bg = this.device.createBindGroup({
      layout: this.depthBlitBgl,
      entries: [{ binding: 0, resource: srcDepthView }],
    })
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: dstFloatView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    })
    pass.setPipeline(pipe)
    pass.setBindGroup(0, bg)
    pass.draw(3)
    pass.end()
  }

  private ensureDepthCopy(w: number, h: number) {
    if (this.depthCopy && this.depthCopy.w === w && this.depthCopy.h === h) return this.depthCopy
    this.depthCopy?.tex.destroy?.()
    this.depthCopy?.floatTex.destroy?.()
    const tex = this.device.createTexture({
      size: [w, h], format: 'depth32float',
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING | W_TEX.COPY_DST,
    })
    const floatTex = this.device.createTexture({
      size: [w, h], format: 'rgba16float',
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
    })
    this.depthCopy = { w, h, tex, view: tex.createView(), floatTex, floatView: floatTex.createView() }
    return this.depthCopy
  }

  private ensurePlanarTarget(w: number, h: number) {
    if (this.planarTarget && this.planarTarget.w === w && this.planarTarget.h === h) return this.planarTarget
    this.freePlanarTarget()
    const dev = this.device
    const mips = mipCountOf(w, h)
    const tex = dev.createTexture({
      size: [w, h], mipLevelCount: mips, format: 'rgba16float',
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
    })
    const depthTex = dev.createTexture({
      size: [w, h], format: 'depth32float',
      usage: W_TEX.RENDER_ATTACHMENT,
    })
    this.planarTarget = {
      w, h, mips, tex,
      view: tex.createView(),
      mip0View: tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }),
      depthTex, depthView: depthTex.createView(),
    }
    return this.planarTarget
  }

  private freePlanarTarget(): void {
    if (!this.planarTarget) return
    this.planarTarget.tex.destroy?.()
    this.planarTarget.depthTex.destroy?.()
    this.planarTarget = null
  }

  private ensureShadowTarget(w: number, h: number) {
    if (this.shadowTarget && this.shadowTarget.w === w && this.shadowTarget.h === h) return this.shadowTarget
    this.freeShadowTarget()
    const tex = this.device.createTexture({
      size: [w, h], format: 'depth32float',
      usage: W_TEX.RENDER_ATTACHMENT | W_TEX.TEXTURE_BINDING,
    })
    this.shadowTarget = { w, h, tex, view: tex.createView() }
    return this.shadowTarget
  }

  private freeShadowTarget(): void {
    if (!this.shadowTarget) return
    this.shadowTarget.tex.destroy?.()
    this.shadowTarget = null
    this.shadow = null
  }

  private ensureAoTarget(w: number, h: number) {
    if (this.aoTarget && this.aoTarget.w === w && this.aoTarget.h === h) return this.aoTarget
    this.aoTarget?.tex.destroy?.()
    const tex = this.device.createTexture({
      size: [w, h], format: 'rgba8unorm',
      usage: W_TEX.STORAGE_BINDING | W_TEX.TEXTURE_BINDING,
    })
    this.aoTarget = { w, h, tex, view: tex.createView() }
    return this.aoTarget
  }

  extraStats(): Record<string, number | string | boolean> {
    return {
      bundleHits: this.statBundleHits + (this.gfx.lastBundleHits ?? 0),
      dynamicDraws: this.statDraws + this.gfx.lastDraws,
      uboUploadBytes: this.statUboBytes + this.gfx.lastUboBytes,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.gfx.dispose()
    for (const m of this.prims.values()) if (m) this.freeMesh(m)
    for (const m of this.custom.values()) this.freeMesh(m)
    this.prims.clear()
    this.custom.clear()
    for (const e of this.texs.values()) e.tex.destroy?.()
    this.texs.clear()
    this.freeSceneTarget()
    this.freePlanarTarget()
    this.freeShadowTarget()
    this.depthCopy?.tex.destroy?.()
    this.depthCopy?.floatTex.destroy?.()
    this.aoTarget?.tex.destroy?.()
    this.envCube?.tex.destroy?.()
    this.whiteTex?.tex.destroy?.()
    this.blackTex?.tex.destroy?.()
    this.flatBumpTex?.tex.destroy?.()
    this.dummyDepth?.tex.destroy?.()
    this.dummyCube?.tex.destroy?.()
    this.objectBuf?.destroy?.()
    this.boneBuf?.destroy?.()
    this.frameUboMain?.destroy?.()
    this.frameUboPlanar?.destroy?.()
    this.skyUbo?.destroy?.()
    this.aoUbo?.destroy?.()
    for (const b of this.skyCubeUbos) b.destroy?.()
    for (const b of this.shadowCascadeUbos) b.destroy?.()
  }
}

/** 判断游戏文件表是否可能包含自定义着色器（无预编译 WGSL 表时在 auto 模式下回退 WebGL2） */
export function gameNeedsCustomShaders(files?: Record<string, string>): boolean {
  if (!files) return false
  for (const k of Object.keys(files)) {
    if (/\.(frag|vert|glsl)$/.test(k)) return true
  }
  return false
}

/** 异步请求 WebGPU 适配器与设备并创建 WebGpuRenderer（带 1500ms 超时保护） */
export async function createWebGpuBackend(options: {
  canvas: CanvasLike
  shaders?: Record<string, PrecompiledWgslEntry>
  files?: Record<string, string>
  timeoutMs?: number
}): Promise<WebRenderBackend | null> {
  const g = globalThis as any
  const gpu = g.navigator?.gpu
  if (!gpu || typeof gpu.requestAdapter !== 'function') return null

  const shaders = options.shaders ?? g.__potShaders
  if (!shaders && gameNeedsCustomShaders(options.files)) {
    // 游戏含自定义 GLSL 文件但未生成 __potShaders：平滑回退 WebGL2
    return null
  }

  const timeoutMs = options.timeoutMs ?? 1500
  let timer: any = 0
  const devicePromise = (async () => {
    const adapter = await gpu.requestAdapter()
    if (!adapter) return null
    return await adapter.requestDevice()
  })()
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  const device = await Promise.race([devicePromise, timeoutPromise]).finally(() => clearTimeout(timer))
  if (!device) return null

  const format = typeof gpu.getPreferredCanvasFormat === 'function' ? gpu.getPreferredCanvasFormat() : 'bgra8unorm'
  return new WebGpuRenderer(device, options.canvas, format, shaders, String(g.location?.search ?? ''))
}

// 模块加载时自动注册到 worker-runtime 的后端选择器
registerWebGpuBackend(createWebGpuBackend)
