/**
 * 主光级联阴影（004 第 20.3 节 web-3），照 URP 14 MainLightShadowCasterPass 与 PotPipeline 的管线设置：
 * 级联数、阴影距离、分辨率取 quality（缺省 4 级、140 米、4096），4 级分割 0.04、0.13、0.38，
 * 深度偏移与法线偏移都是 0.6 个纹素（软阴影再乘 2.5），淡出边界 0.15。
 *
 * 约定与 pot_gfx 的 `<pot/shadow>` 一致：
 * - matrices：世界 → 阴影图集 [0,1]（xy 为图集 UV，z 为深度，非 reversed Z，z ≤ 贴图值为亮）。
 * - spheres：级联包围球（xyz 中心，w 半径），按顺序取第一个包含像素的级联。
 *
 * 与 Unity 的差异：包围球取视锥切片的最小外接球（中心在视轴上），近平面向光源方向固定退后 back 米（不按投射体包围盒）；
 * 不支持附加光（点光、聚光）阴影。
 */
/** PotPipeline 的 URP 资产：2 级 0.25（URP 缺省），3 级 0.1、0.3（URP 缺省），4 级 0.04、0.13、0.38 */
export const CASCADE_SPLITS: Record<number, number[]> = { 1: [], 2: [0.25], 3: [0.1, 0.3], 4: [0.04, 0.13, 0.38] }
export const SHADOW_DEPTH_BIAS = 0.6
export const SHADOW_NORMAL_BIAS = 0.6
export const SHADOW_SOFT_KERNEL = 2.5
export const SHADOW_BORDER = 0.15

/** 各级联的远端距离（米）；最后一级等于 distance */
export function cascadeFars(count: number, distance: number): number[] {
  const n = Math.max(1, Math.min(4, count | 0))
  return [...CASCADE_SPLITS[n].map((s) => s * distance), distance]
}

/**
 * 视锥切片 [near, far] 的最小外接球在视轴上的位置与半径；k2 = tan²(半垂直视角)·(1 + aspect²)
 * 两端角点到中心等距：z = (n + f)(1 + k²)/2，超过 f 时外接球由远端截面决定。
 */
export function sliceSphere(near: number, far: number, k2: number): { z: number; r: number } {
  let z = ((near + far) * (1 + k2)) / 2
  if (z >= far) return { z: far, r: far * Math.sqrt(k2) }
  const r = Math.sqrt((far - z) * (far - z) + far * far * k2)
  return { z, r }
}

/** 阴影图集布局（ShadowUtils.GetMaxTileResolutionInAtlas）：1 级整张；2 级左右两块（高度减半）；3、4 级 2×2 */
export function shadowAtlas(count: number, resolution: number): { width: number; height: number; tile: number } {
  const res = Math.max(256, resolution | 0)
  if (count <= 1) return { width: res, height: res, tile: res }
  if (count === 2) return { width: res, height: res >> 1, tile: res >> 1 }
  return { width: res, height: res, tile: res >> 1 }
}

export interface ShadowSetup {
  count: number
  atlasWidth: number
  atlasHeight: number
  tile: number
  /** 最大阴影距离（min(shadowDistance, 相机远平面)） */
  distance: number
  /** 每级 16 个 float：世界 → 裁剪空间（画阴影图用） */
  viewProj: Float32Array
  /** 每级 16 个 float：世界 → 图集 UV 与 [0,1] 深度（采样用，pot_ShadowMatrix） */
  matrices: Float32Array
  /** 每级 xyz 中心、w 半径（pot_ShadowSpheres） */
  spheres: Float32Array
  /** 每级 x 深度偏移、y 法线偏移（米，负数 = 背离光源 / 沿法线向内，URP ApplyShadowBias） */
  bias: Float32Array
  /** 每级视口 x、y、w、h（像素） */
  viewports: Int32Array
}

export interface ShadowInput {
  /** 相机世界矩阵（列主序，第 3 列是前方） */
  camWorld: ArrayLike<number>
  fov: number
  aspect: number
  near: number
  far: number
  /** 光源的右、上、前（单位向量，前 = 光线传播方向） */
  right: ArrayLike<number>
  up: ArrayLike<number>
  forward: ArrayLike<number>
  shadowDistance: number
  cascades: number
  resolution: number
  soft: boolean
  /** 近平面向光源退后的距离（米），让视野外的投射体也进阴影图 */
  back?: number
}

export function computeShadows(s: ShadowInput): ShadowSetup | null {
  const distance = Math.min(s.shadowDistance, s.far)
  if (!(distance > s.near)) return null
  const count = Math.max(1, Math.min(4, s.cascades | 0))
  const atlas = shadowAtlas(count, s.resolution)
  const fars = cascadeFars(count, distance)
  const t = Math.tan((s.fov * Math.PI) / 360)
  const k2 = t * t * (1 + s.aspect * s.aspect)
  const cw = s.camWorld
  const fl = Math.hypot(cw[8], cw[9], cw[10]) || 1
  const cf = [cw[8] / fl, cw[9] / fl, cw[10] / fl]
  const R = s.right, U = s.up, F = s.forward
  const back = s.back ?? 300
  const out: ShadowSetup = {
    count,
    atlasWidth: atlas.width,
    atlasHeight: atlas.height,
    tile: atlas.tile,
    distance,
    viewProj: new Float32Array(64),
    matrices: new Float32Array(64),
    spheres: new Float32Array(16),
    bias: new Float32Array(8),
    viewports: new Int32Array(16),
  }
  let prev = s.near
  for (let i = 0; i < count; i++) {
    const { z, r } = sliceSphere(prev, fars[i], k2)
    prev = fars[i]
    const c = [cw[12] + cf[0] * z, cw[13] + cf[1] * z, cw[14] + cf[2] * z]
    out.spheres.set([c[0], c[1], c[2], r], i * 4)
    // 光源空间中心按纹素对齐，避免相机移动时阴影边缘闪烁
    const texel = (2 * r) / atlas.tile
    const cx = Math.round((c[0] * R[0] + c[1] * R[1] + c[2] * R[2]) / texel) * texel
    const cy = Math.round((c[0] * U[0] + c[1] * U[1] + c[2] * U[2]) / texel) * texel
    const cz = c[0] * F[0] + c[1] * F[1] + c[2] * F[2]
    const zmin = cz - r - back, zmax = cz + r
    const sz = 2 / (zmax - zmin)
    const m = out.viewProj.subarray(i * 16, i * 16 + 16)
    m[0] = R[0] / r; m[4] = R[1] / r; m[8] = R[2] / r; m[12] = -cx / r
    m[1] = U[0] / r; m[5] = U[1] / r; m[9] = U[2] / r; m[13] = -cy / r
    m[2] = F[0] * sz; m[6] = F[1] * sz; m[10] = F[2] * sz; m[14] = -zmin * sz - 1
    m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1
    // 图集块
    const col = count === 1 ? 0 : i % 2
    const row = count === 1 ? 0 : i >> 1
    const vx = col * atlas.tile, vy = row * atlas.tile
    out.viewports.set([vx, vy, atlas.tile, atlas.tile], i * 4)
    const ax = atlas.tile / atlas.width, ay = atlas.tile / atlas.height
    const ox = vx / atlas.width, oy = vy / atlas.height
    const a = out.matrices.subarray(i * 16, i * 16 + 16)
    for (let k = 0; k < 4; k++) {
      a[k * 4] = (m[k * 4] * 0.5 + m[k * 4 + 3] * 0.5) * ax + m[k * 4 + 3] * ox
      a[k * 4 + 1] = (m[k * 4 + 1] * 0.5 + m[k * 4 + 3] * 0.5) * ay + m[k * 4 + 3] * oy
      a[k * 4 + 2] = m[k * 4 + 2] * 0.5 + m[k * 4 + 3] * 0.5
      a[k * 4 + 3] = m[k * 4 + 3]
    }
    const kern = s.soft ? SHADOW_SOFT_KERNEL : 1
    out.bias.set([-SHADOW_DEPTH_BIAS * texel * kern, -SHADOW_NORMAL_BIAS * texel * kern], i * 2)
  }
  return out
}

/** URP GetShadowFadeScaleAndBias：按距离平方在最后 border 段线性淡出；返回 (scale, bias)，fade = saturate(d²·scale + bias) */
export function shadowFade(distance: number, border = SHADOW_BORDER): [number, number] {
  const d2 = distance * distance
  const b = Math.max(1e-4, border)
  const near2 = (1 - b) * (1 - b) * d2
  const scale = 1 / Math.max(1e-6, d2 - near2)
  return [scale, -near2 * scale]
}
